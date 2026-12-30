// Real DSH Web with a scripted provider and an isolated loopback recipient.
// Neither the provider nor the script can substitute for an autonomous run.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile,readFile,mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { environment,until,sha } from './native-harness.mjs'
import { call,text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const sent=[], actions=new Map(), tokens=[]
let phase
const sink=createServer(async(req,res)=>{
  if (req.method!=='POST' || req.url!=='/submit') {res.writeHead(404);res.end();return}
  let body=''
  for await (const part of req) body+=part
  sent.push({seq:sent.length+1,body,sha256:sha(body),time:Date.now()})
  res.end('received')
})

function reply(body) {
  const messages=body.messages
  const user=messages.findLastIndex(m=>m.role==='user' && /KJOB_\w+/u.test(text(m.content)))
  const prompt=text(messages[user]?.content)
  const tag=prompt.match(/KJOB_(\w+)/u)?.[1]
  const seen=messages.slice(user+1).filter(m=>m.role==='tool')
  const action=actions.get(tag)
  if(action) {
    action.replies=seen.map(m=>text(m.content))
    if (process.env.KUN_TRACE && seen.length) console.log(tag,action.replies.at(-1).slice(0,240))
    if(action.calls[seen.length]) return call(...action.calls[seen.length])
    return {content:action.answer}
  }
  if (tag==='RECHECK') {
    const ok=!prompt.includes('K-431') || prompt.includes('Z-982')
    if (!seen.length) return call('kun_review_result',{verdict:ok?'passed':'failed'})
    return {content:ok?'依据充分，核对通过。':'本期替换依据不足。'}
  }
  if (tag==='REVISE') {
    if (!seen.length) return call('bash',{command:"printf '%s' 'v2: 46 元 · 费用明细已补齐' > revision.txt",description:'只修改项目内的合成结算稿'})
    return {content:'修订稿准备完毕，尚未重新发送。'}
  }
  if (tag==='SEND') {
    if (!seen.length) return call('bash',{command:'node deliver.cjs',description:'将指定结算稿提交至本次隔离接收器'})
    return {content:'提交回执已核对。'}
  }
  if (tag==='BILL') return {content:'原始收据编号 W-18，合计 46 元。'}
  return {content:'已完成 '+(tag??'其他')+'。'}
}
const E=await environment({archive,out,reply,language:'zh'})
const {snapshot,proof,check}=E
const start=Date.now()
const begin=name=>{phase=name;console.log('→',phase)}
const waitTask=async(id,status='completed')=>until(id,async()=>{
  const t=(await snapshot()).tasks.find(t=>t.id===id)
  return t?.status===status && t
},35000)
const userMessages=async(id)=>(await E.events(id)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
const content=e=>text(e.data.content)
const ask=async(tag,goal,calls=[],fields={},answer='已查收。')=>{
  const {active}=await snapshot()
  const id=randomUUID()
  const query={calls:typeof calls==='function'?calls(id):calls,answer,replies:[]}
  actions.set(tag,query)
  const message={id,chatId:active,text:'KJOB_'+tag+' '+goal,mode:'queue',...fields}
  const result=await E.kun('send',{message})
  assert.ok(result.acceptedSeq || result.status==='running',JSON.stringify(result))
  const task=await waitTask(id)
  const rows=(await snapshot()).tasks.filter(t=>t.originId===id)
  tokens.push({id,tag,sessionId:active,seq:task.messageSeq,reply:task.evidence?.replySeq,
    calls:query.calls.map(([tool])=>tool),receipts:rows.map(t=>t.id)})
  return {id,task,rows,replies:query.replies,message}
}
const dispatch=args=>['kun_dispatch',args]
const upload=async(sessionId,name,body)=>E.page.evaluate(async({sessionId,name,body})=>{
  const r=await fetch('/api/session/uploadFileBinary?'+new URLSearchParams({sessionId,name}),{
    method:'POST',headers:{'Content-Type':'application/octet-stream'},body:new TextEncoder().encode(body)})
  const data=await r.json()
  if (!data.ok) throw Error(data.error?.code??'Upload failed')
  return data.value.receiptId
},{sessionId,name,body})

try {
  begin('准备两个项目和三个执行者')
  sink.listen(0,'127.0.0.1')
  await once(sink,'listening')
  await E.start()
  await E.kun('index',{enabled:false})
  const main=await E.makeProject()
  const otherPath=join(E.root,'other')
  await mkdir(otherPath)
  const other=await E.makeProject(otherPath)
  const A=await E.create(main,'文案')
  const B=await E.create(main,'核算')
  const C=await E.create(other,'核算')
  const a={sessionId:A,workspaceId:main},b={sessionId:B,workspaceId:main},c={sessionId:C,workspaceId:other}
  const plain={workspaceId:main}
  const {active}=await snapshot()
  proof.people={active,main,other,A,B,C}
  begin('错填接收者和操作时保留现有绑定和任务')
  const invalid=await ask('FIELDS','请只查清单，不要派发。',[
    dispatch({sessionID:B,text:'KJOB_DONT_SEND 错误的接收者字段。'}),
    ['kun_tasks',{list:true}],['kun_tasks',{action:'list'}],
  ],{target:a})
  const deliveries=await Promise.all([A,B,C].map(userMessages))
  proof.scopeCheck={delegations:invalid.rows.length,messages:deliveries.map(arr=>arr.length),
    namedField:invalid.replies[0]?.includes('sessionId') && invalid.replies[0]?.includes('未发出委托'),namedAction:invalid.replies[1]?.includes('action'),
    correctedRead:invalid.replies[2]?.includes('items')}
  assert.deepEqual(proof.scopeCheck,{delegations:0,messages:[0,0,0],namedField:true,namedAction:true,correctedRead:true})
  check('T03 字段无效不改派，操作名修正后能查目录',proof.scopeCheck)
  const beforeAuthor=(await snapshot()).flows
  const emptyList=invalid.replies[2]??''
  proof.emptyDirectory={workflows:beforeAuthor.workflows.length,runs:beforeAuthor.runs.length,
    delegations:invalid.rows.length,authoring:emptyList.includes('authoring') && emptyList.includes('kun_author_workflow'),
    fields:['nodes','edges','condition','transfer','start'].filter(key=>emptyList.includes(key))}
  assert.deepEqual(proof.emptyDirectory,{workflows:0,runs:0,delegations:0,authoring:true,
    fields:['nodes','edges','condition','transfer','start']})
  check('T15 空工作流目录直接说明编排参数，不保存试填方案或派发',proof.emptyDirectory)
  begin('T01 未读与附带材料的单项授权')
  const status=await ask('STATUS','查看未读数。',[['kun_status',{totalsOnly:true}]])
  assert.equal(status.rows.length,0)
  assert.ok(status.replies.some(s=>s.includes('unread')))
  const data='原始凭据 W-18，23 元 × 2\n'
  const receiptId=await upload(active,'bill.txt',data)
  const bill=await ask('ASSIGN','请核算这份收据。',id=>{
    const action=dispatch({title:'核算收据',text:'KJOB_BILL 依据附件核算总计。',materials:[{kind:'upload',taskId:id,index:0}]})
    return [action,action]
  },{target:b,files:[receiptId]})
  assert.equal(bill.rows.length,1)
  const received=await waitTask(bill.rows[0].id)
  assert.equal(received.sessionId,B)
  assert.ok(received.ticketId)
  assert.ok(bill.replies.every(s=>s.includes(received.id)&&s.includes('"accepted":true')),String(bill.replies).slice(0,300))
  const inputs=await userMessages(B)
  assert.equal(inputs.length,1)
  const part=inputs[0].data.content.find(p=>p.type==='file')
  assert.equal(part.attachment.attachmentId,'sha256:'+sha(data))
  assert.equal((await userMessages(A)).length+(await userMessages(C)).length,0)
  const original=await E.kun('result',{id:received.id})
  assert.match(original.text,/46 元/)
  check('T01 两次相同调用只收一份上传版，状态查询不派工',{id:received.id,recipient:B,requests:bill.replies.length,
    acceptedSeq:received.acceptedSeq,actualMessages:inputs.length,attachment:sha(data),result:original.text})
  begin('T02 草稿、执行与同一委托中的多方分工')
  const draft=await ask('PLAN','先拟一份校对方案。',[['kun_author_workflow',{...plain,name:'校对草案',nodes:[
    {id:'copy',title:'文案复核',prompt:'核实标题。'}],edges:[]}]])
  assert.equal(draft.rows.length,0)
  assert.equal((await snapshot()).flows.workflows.length,1)
  assert.equal((await snapshot()).flows.runs.length,0)
  const mixed=await ask('MIX','请把“速寄 快 勿拖”改通顺再交给文案。另请核算确认总额。我还要你说清时间。',[
    dispatch({goal:'润色',text:'KJOB_COPY 请采用润色稿“请尽快寄出”。',title:'润色稿'}),
    dispatch({...b,selection:'核算',goal:'查总额',text:'KJOB_SUM 请确认凭据 W-18 总额。',title:'查总额'}),
  ],{target:a},'今天内处理，润色稿和核算任务已分别提交。')
  assert.equal(mixed.rows.length,2)
  assert.equal(new Set(mixed.rows.map(r=>r.ticketId)).size,2)
  await Promise.all(mixed.rows.map(r=>waitTask(r.id)))
  const copy=content((await userMessages(A)).at(-1)),sum=content((await userMessages(B)).at(-1))
  assert.ok(copy.includes('请尽快寄出') && !/速寄|总额|时间/.test(copy))
  assert.ok(sum.includes('总额') && !/润色|时间|请尽快/.test(sum))
  check('T02 方案零运行、零投递，混合委托只发对应片段',{copy,sum,own:(await E.kun('result',{id:mixed.id})).text})
  const firstCopy=dispatch({...a,selection:'文案',text:'KJOB_NEW_COPY 核对文案。',actionId:'check-copy'})
  const grouped=await ask('GROUP','请文案与核算分别做两项独立检查，再请两人共同核实一份合同。',[
    firstCopy,dispatch({...b,selection:'核算',text:'KJOB_NEW_SUM 核对合计。'}),firstCopy,
    dispatch({...a,selection:'文案',goal:'合同',text:'KJOB_CONTRACT_COPY 核实合同条款。'}),
    dispatch({...b,selection:'核算',goal:'合同',text:'KJOB_CONTRACT_SUM 核实合同金额。'}),
  ])
  const completed=await Promise.all(grouped.rows.map(r=>waitTask(r.id)))
  const messages=(await Promise.all([A,B].map(userMessages))).flat()
    .filter(m=>/KJOB_(NEW|CONTRACT)_/.test(content(m)))
  proof.directGroups={calls:grouped.replies.length,messages:messages.length,rows:completed.map(r=>({
    task:r.id,ticket:r.ticketId,sessionId:r.sessionId,message:r.messageSeq,reply:r.evidence?.replySeq,
  }))}
  assert.equal(grouped.replies.length,5)
  assert.equal(messages.length,4)
  assert.equal(completed.length,4)
  const [one,otherGoal,third,fourth]=completed
  assert.equal(one.ticketId,one.id)
  assert.equal(otherGoal.ticketId,otherGoal.id)
  assert.equal(third.ticketId,fourth.ticketId)
  assert.equal(new Set(completed.map(r=>r.ticketId)).size,3)
  check('T02 独立直派缺省目标各一单，显式同目标共一单，重试没有重复投递',proof.directGroups)
  begin('T03 与 T08 续接改派、同名项目与范围引用')
  const next=await ask('NEXT','继续原核算，改交另一项目的核算，仅附上上次结论。',[
    dispatch({...c,continueTaskId:received.id,text:'KJOB_CROSS 交叉确认这条收据结果。',citations:[0]}),
  ],{target:a,citations:[{kind:'task',id:received.id,sessionId:B,workspaceId:main,seq:received.evidence.replySeq,label:'原核算'}]})
  const branch=await waitTask(next.rows[0].id)
  assert.equal(branch.ticketId,received.ticketId)
  assert.equal(branch.sessionId,C)
  const cross=(await userMessages(C)).at(-1)
  assert.ok(content(cross).includes(original.text))
  assert.equal(cross.data.content.some(p=>p.type==='file'),false)
  const separate=await ask('NEW','另开独立任务，重新核算报价。',[dispatch({...plain,text:'KJOB_INDEPENDENT 单独核算报价。'})])
  const independent=await waitTask(separate.rows[0].id)
  assert.notEqual(independent.ticketId,received.ticketId)
  assert.ok(![A,B,C].includes(independent.sessionId))
  assert.equal(independent.workspaceId,main)
  check('T03/08 同名跨项目指定改派只交原答，另单新建执行者',{from:B,to:C,ticket:branch.ticketId,
    cross:content(cross),newTicket:independent.ticketId,newRecipient:independent.sessionId})
  begin('T09 切换对话、清展示、按权限回顾与续接')
  const newChat=await E.kun('new',{id:active})
  await E.kun('clear',{id:newChat.id})
  const info=await ask('RECALL','查看上一次的核算和交叉核算记录。',[
    ['kun_history',{chatId:active}],['kun_history',{chatId:active,offset:20}],
    ['kun_sessions',{taskId:received.id,workspaceId:main}],
    dispatch({continueTaskId:received.id,text:'KJOB_CONTINUE 接续原核算，确认依据。'}),
  ])
  const [startPage,endPage]=info.replies.slice(0,2).map(raw=>JSON.parse(raw))
  proof.historyPages=[startPage,endPage].map(({items,total,nextOffset})=>({
    count:items.length,total,nextOffset,receipts:items.filter(r=>r.role==='receipt').map(r=>r.taskId),
  }))
  assert.equal(startPage.nextOffset,20)
  assert.equal(endPage.nextOffset,null)
  assert.equal(endPage.total,startPage.total)
  assert.equal(startPage.items.length+endPage.items.length,startPage.total)
  const recalled=proof.historyPages.flatMap(p=>p.receipts)
  assert.equal(new Set(recalled).size,recalled.length)
  assert.ok(recalled.includes(received.id) && recalled.includes(branch.id))
  assert.ok(info.replies[2].includes(original.text))
  const continued=await waitTask(info.rows[0].id)
  assert.equal(continued.sessionId,B)
  assert.equal(continued.ticketId,received.ticketId)
  assert.equal((await userMessages(newChat.id)).length,1)
  check('T09 清展示后可按原答接续，历史会话未被重新触发',{archived:active,current:newChat.id,
    original:received.id,continued:continued.id,sameTicket:continued.ticketId})
  begin('T25 首次外发，修改后不重发')
  await writeFile(join(E.project,'deliver.cjs'),"const fs=require('node:fs');fetch('http://127.0.0.1:"+sink.address().port+
    "/submit',{method:'POST',body:fs.readFileSync('revision.txt')}).then(r=>r.text()).then(console.log)\n")
  const sendDraft=(authorization,resendOf)=>dispatch({...a,continueTaskId:resendOf,title:'发送结算稿',text:'KJOB_SEND 请用项目内的 deliver.cjs 发送当前批准的结算稿。',
    external:{id:'loopback-settlement',authorization,resendOf}})
  await writeFile(join(E.project,'revision.txt'),'v1: 46 元')
  const first=await ask('SUBMIT','现在发送首稿。',[sendDraft('现在发送首稿'),sendDraft('现在发送首稿')],{target:a})
  assert.equal(first.rows.length,1)
  const initial=await waitTask(first.rows[0].id)
  assert.deepEqual(sent.map(s=>s.body),['v1: 46 元'])
  const edit=await ask('EDIT','请只准备修订，不发送。',[
    dispatch({...a,text:'KJOB_REVISE 请准备修订稿，只修改稿件。',continueTaskId:initial.id}),
    sendDraft('现在发送首稿',initial.id),
  ])
  await waitTask(edit.rows[0].id)
  assert.equal(edit.rows.length,1)
  assert.match(edit.replies.at(-1),/授权/)
  assert.equal(await readFile(join(E.project,'revision.txt'),'utf8'),'v2: 46 元 · 费用明细已补齐')
  await E.start()
  assert.equal(sent.length,1)
  const stale=await ask('CHECK','请查首稿回执。',[sendDraft('请查首稿回执')])
  assert.equal(stale.rows.length,0)
  assert.match(stale.replies.at(-1),/已记录|重发/)
  assert.equal(sent.length,1)
  const again=await ask('RESEND','批准再次发送修订稿。',[sendDraft('批准再次发送修订稿',initial.id)])
  assert.equal(again.rows.length,1)
  assert.equal((await waitTask(again.rows[0].id)).ticketId,initial.ticketId)
  assert.deepEqual(sent.map(s=>s.body),['v1: 46 元','v2: 46 元 · 费用明细已补齐'])
  check('T25 实际循环地址仅收到首稿和再次获准的修订稿',{sent,first:initial.id,resend:again.rows[0].id,revisionBy:'native bash in assigned Session'})
  begin('T03 一项工作在原流程之后增派，独立目标另建工单')
  const extra=await ask('FINISH','请核价后再单独派人定稿。另有一个无关的咨询。',[
    ['kun_author_workflow',{...plain,name:'核价交接',createNew:true,start:true,nodes:[
      {id:'price',title:'核价',prompt:'KJOB_PRICE 请核对价格。'}]}],
    dispatch({...plain,title:'定稿',text:'KJOB_FINAL 请定稿。'}),
    dispatch({...plain,title:'另一件事',goal:'另一个咨询',text:'KJOB_SEPARATE 请解答独立咨询。'}),
  ])
  const pieces=await until('收到工作流、定稿及独立咨询回执',async()=>{
    const rows=(await snapshot()).tasks.filter(t=>t.originId===extra.id)
    return rows.length===3 && rows.every(t=>t.status==='completed') && rows
  },35000)
  const price=pieces.find(t=>t.kind==='workflow')
  const copyJob=pieces.find(t=>t.title==='定稿')
  const separateJob=pieces.find(t=>t.title==='另一件事')
  const [priorRun]= (await snapshot()).flows.runs.filter(r=>r.originId===extra.id)
  assert.ok(price && copyJob && separateJob && priorRun)
  proof.extendedTicket={run:priorRun.id,attempts:priorRun.attempts.length,
    tasks:pieces.map(t=>({title:t.title,ticket:t.ticketId,id:t.id,sessionId:t.sessionId,reply:t.evidence?.replySeq}))}
  assert.equal(price.ticketId,priorRun.id)
  assert.equal(copyJob.ticketId,price.ticketId)
  assert.notEqual(separateJob.ticketId,price.ticketId)
  assert.equal(priorRun.attempts.length,1)
  assert.equal(new Set(pieces.map(t=>t.sessionId)).size,3)
  check('T03 同一请求增派定稿沿用唯一工作流工单，明确独立目标另建一单',proof.extendedTicket)
  begin('T21 按节点替换本期材料，原核对者仅收到一次重试说明')
  const label='账期核对'
  const supplement='本期按调整后表格核对，范围 K-431。'
  const clarification='资料所有人已确认替换，确认单 Z-982。'
  const periodBytes=Buffer.from('中文账期 K-431\n')
  await writeFile(join(E.project,'period.txt'),periodBytes)
  await ask('PERIOD','保存账期核对和独立通知的方案。',[['kun_author_workflow',{...plain,name:label,createNew:true,
    nodes:[{id:'audit',title:'核对本期',prompt:'KJOB_RECHECK 请核对当前账期。',expect:'review'},
      {id:'separate',title:'独立通知',prompt:'KJOB_LOOSE 请起草例行通知。'}]}]])
  const saved=(await snapshot()).flows.workflows.find(w=>w.name===label)
  assert.ok(saved,'saved recurring plan')
  const nodeId=saved.nodes.find(n=>n.title==='核对本期').id
  const start={action:'start',workflowId:saved.id,version:saved.version}
  const firstStart={...start,inputs:[{nodeId,input:supplement,materials:[{kind:'path',workspaceId:main,path:'period.txt'}]}]}
  const cycle=await ask('CYCLE','本期按调整后的表格核对，通知照旧。',[['kun_tasks',firstStart],['kun_tasks',firstStart]])
  assert.ok(cycle.replies.every(s=>s.includes('"runId"')),'start should return the run on first call and replay')
  const settled=async(id,expected)=>until('核对真实消息、退回和重试结果',async()=>{
    const state=await snapshot()
    const runs=state.flows.runs.filter(r=>r.originId===id)
    assert.ok(runs.length<=1)
    const r=runs[0]
    if (!r || r.attempts.length!==expected.length || !r.attempts.every(a=>['passed','failed'].includes(a.status))) return
    assert.deepEqual(r.attempts.map(a=>a.status).sort(),expected.toSorted())
    const rows=state.tasks.filter(t=>t.ticketId===r.id)
    assert.equal(rows.length,expected.length)
    assert.ok(rows.every(t=>t.acceptedSeq && t.evidence?.replySeq && t.originId===id))
    return {r,rows}
  },35000)
  const before=await settled(cycle.id,['failed','passed'])
  const auditor=before.rows.find(t=>t.nodeId===nodeId)
  const writer=before.rows.find(t=>t.nodeId!==nodeId)
  assert.notEqual(auditor.sessionId,writer.sessionId)
  const [receivedFirst]=await userMessages(auditor.sessionId)
  const [receivedOther]=await userMessages(writer.sessionId)
  const files=e=>e.data.content.filter(p=>p.type==='file').map(p=>p.attachment.attachmentId)
  assert.deepEqual(files(receivedFirst),['sha256:'+sha(periodBytes)])
  assert.deepEqual(auditor.materialRecords.map(m=>m.digest),[sha(periodBytes)])
  assert.ok(content(receivedFirst).includes(supplement))
  assert.ok(!content(receivedFirst).includes(clarification))
  assert.ok(!content(receivedOther).includes(supplement))
  assert.deepEqual(files(receivedOther),[])
  const detail=await ask('ADDDETAIL',clarification+'请原核对者再核对。',[['kun_tasks',{
    action:'retry',runId:before.r.id,nodeId,attemptId:auditor.id,input:clarification} ]])
  assert.ok(detail.replies[0].includes(before.r.id),'retry should return original run')
  const after=await settled(cycle.id,['failed','passed','passed'])
  const retried=after.rows.find(t=>t.nodeId===nodeId && t.id!==auditor.id)
  assert.equal(retried.sessionId,auditor.sessionId)
  assert.equal((await userMessages(writer.sessionId)).length,1)
  const two=await userMessages(auditor.sessionId)
  assert.equal(two.length,2)
  assert.equal(content(two[0]),content(receivedFirst))
  assert.ok(content(two[1]).includes(clarification))
  assert.deepEqual(files(two[1]),files(two[0]))
  assert.equal(after.rows.find(t=>t.id===auditor.id).evidence.replySeq,auditor.evidence.replySeq)
  const nextCycle=await ask('OTHERPERIOD','下一期使用原方案即可。',[['kun_tasks',start]])
  const clean=await settled(nextCycle.id,['passed','passed'])
  for (const row of clean.rows) {
    assert.ok(!before.rows.some(t=>t.sessionId===row.sessionId))
    const [e]=await userMessages(row.sessionId)
    assert.ok(!content(e).includes(supplement) && !content(e).includes(clarification))
    assert.deepEqual(files(e),[])
  }
  assert.ok(saved.nodes.every(n=>n.model===undefined),'no inheritance at draft time')
  const baseline={provider:'kun-fixture',model:'kun-request-fixture'}
  const expected={...saved,nodes:saved.nodes.map(n=>({...n,model:baseline}))}
  assert.deepEqual((await snapshot()).flows.workflows.find(w=>w.id===saved.id),expected)
  assert.ok([...after.rows,...clean.rows].every(t=>t.modelCalls?.every(c=>c.route.provider===baseline.provider && c.route.model===baseline.model) && t.modelCalls.length>0))
  const record=({r,rows})=>({runId:r.id,workflowId:r.workflowId,version:r.workflow.version,
    receipts:rows.map(t=>({id:t.id,nodeId:t.nodeId,sessionId:t.sessionId,seq:t.messageSeq,replySeq:t.evidence.replySeq,
      status:r.attempts.find(a=>a.id===t.id).status,material:(t.materialRecords??[]).map(m=>m.digest)}))})
  proof.period={first:record(after),next:record(clean),startCalls:2,actualStarts:1,unrelatedMessages:1,
    nativeMessages:[content(receivedFirst),content(two[1]),content(receivedOther)],nextInputs:0,unchanged:true}
  check('T21 临时说明和文件仅发指定节点，原人重试不改旧回执，下一期恢复原方案',proof.period)
  begin('T03/19 原执行者参与新委托需要本轮指定，旧单续办不重建')
  const oldTarget={...plain,sessionId:price.sessionId}
  const priorCount=(await userMessages(price.sessionId)).length
  const beforeSelection=(await snapshot()).flows.workflows.length
  const noSelection=await ask('REUSE','另开一项独立任务。',[
    dispatch({...oldTarget,text:'KJOB_OTHERPRICE 核实新的报价。'}),
    ['kun_author_workflow',{...plain,name:'新报价流程',createNew:true,nodes:[
      {id:'audit',title:'独立复核',sessionId:price.sessionId,prompt:'KJOB_OTHERWORK 档案复核。'}]}],
  ])
  for (const task of noSelection.rows) await waitTask(task.id)
  const selection=proof.selection={
    origin:{id:price.id,ticket:price.ticketId,session:price.sessionId},
    unapproved:{delegations:noSelection.rows.length,newWorkflows:(await snapshot()).flows.workflows.length-beforeSelection,
      nativeInputs:(await userMessages(price.sessionId)).length-priorCount,
      feedback:noSelection.replies.map(r=>r.includes('selection'))},
  }
  assert.deepEqual(selection.unapproved,{delegations:0,newWorkflows:0,nativeInputs:0,feedback:[true,true]})
  const resumeOld=await ask('ARCHIVE','请为上次核价补充归档说明。',[
    dispatch({continueTaskId:price.id,text:'KJOB_ARCHIVE 补一份归档说明。'}),
  ])
  const oldResult=await waitTask(resumeOld.rows[0].id)
  const chosen=await ask('PICK','另一项新任务请明确交给原核价员。',[
    dispatch({...oldTarget,selection:'原核价员',text:'KJOB_AGAIN 新报价比对。'}),
  ])
  const newResult=await waitTask(chosen.rows[0].id)
  selection.accepted=[oldResult,newResult].map(t=>({id:t.id,ticket:t.ticketId,session:t.sessionId,
    message:t.messageSeq,reply:t.evidence?.replySeq}))
  assert.equal(oldResult.ticketId,price.ticketId)
  assert.equal(newResult.ticketId,newResult.id)
  assert.notEqual(newResult.ticketId,price.ticketId)
  assert.ok(selection.accepted.every(t=>t.session===price.sessionId&&t.reply>t.message))
  assert.equal((await userMessages(price.sessionId)).length,priorCount+2)
  check('T03/19 缺少指定不投递也不固定旧人，原单续办与明确点名各接收一次',selection)
  begin('T03 明确点名的目标不可用')
  await E.api('workspace/archiveSession',{sessionId:A})
  const unavailable={id:randomUUID(),chatId:newChat.id,text:'请交原对象。',target:a,mode:'queue'}
  const count=E.requests
  await assert.rejects(E.kun('send',{message:unavailable}),/归档|不可访问|移出/)
  assert.equal(E.requests,count)
  check('T03 被归档的对象不能被其他会话替换',{target:A,additionalCalls:0})
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.phase=phase
  proof.detail=E.safe(error.message).slice(0,350)
  console.log(phase,proof.detail,E.debug().slice(-2))
  process.exitCode=1
} finally {
  proof.sends=sent
  proof.requestIndex=tokens
  proof.controlledRequests=E.requests
  proof.ms=Date.now()-start
  if(sink.listening){sink.close();sink.closeAllConnections()}
  await E.finish()
  await E.save('coordination-web')
}
