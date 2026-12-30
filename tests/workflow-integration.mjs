// Installed DSH Web Host, synthetic provider only. All commands run in the disposable project.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { environment, until, sha } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out,mode]=process.argv.slice(2)
const startedAt=Date.now()
const calls=[]
const command='sh verify.sh'
const repair="printf '12' > price.txt"
let workspaceId
const observed=[]
function reply(body) {
  const messages=body.messages??[]
  const index=messages.findLastIndex(m=>m.role==='user' && /WF_[A-Z]+/.test(text(m.content)))
  const prompt=text(messages[index]?.content)
  const step=prompt.match(/WF_([A-Z]+)/)?.[1]
  const done=messages.slice(index+1).some(m=>m.role==='tool')
  calls.push({step:step??'other',afterTool:done})
  const tools=(body.tools??[]).map(t=>t.function.name)
  if (process.env.KUN_WORKFLOW_DEBUG) console.log(step,done,tools.filter(t=>t==='bash'||t.startsWith('kun_')),done?E.safe(text(messages.at(-1).content)).slice(-350):'')
  if(!done) observed.push({step,prompt})
  const run=command=>tools.includes('bash')?call('bash',{command,description:'核对隔离项目价格'})
    :call('run_code',{code:'inspect(await tools.bash('+JSON.stringify({command,description:'核对隔离项目价格'})+'))',description:'核对隔离项目价格'})
  if(step==='PLAN' && !done) return call('kun_author_workflow',{
    workspaceId,name:'逐项核对价格',start:false,nodes:[
      {id:'test',title:'检查价格',prompt:'WF_TEST 按约定命令检查价格。',expect:'test',testCommand:command,testFiles:['price.txt'],
        rework:{repairNodeId:'fix',repairTransfer:['reply'],retryTransfer:['reply']}},
      {id:'fix',title:'修复价格',prompt:'WF_FIX 依照实测结果将价格改为 12。',writeFiles:['price.txt']},
      {id:'report',title:'交付结果',prompt:'WF_REPORT 核对本次结果。',delivery:true},
    ],edges:[{from:'test',to:'report',condition:'success',transfer:['reply']}],
  })
  if(step==='DESIGN' && !done) return call('kun_author_workflow',{
    workspaceId,name:'审查用语',start:true,createNew:true,nodes:[
      {id:'review',title:'核对名称',prompt:'WF_REVIEW 初稿称为旧名，应改成新名。核对稿件名称。',expect:'review',
        rework:{repairNodeId:'rewrite',repairTransfer:['reply'],retryTransfer:['reply']}},
      {id:'rewrite',title:'修正稿件',prompt:'WF_REWRITE 按审查意见修正文字，直接返回修改稿。'},
    ],edges:[],
  })
  if(step==='REVIEW') {
    const revised=prompt.includes('修正稿：新名')
    return done?{content:revised?'名称核对通过。':'初稿仍有旧名，请改成新名。'}:
      call('kun_review_result',{verdict:revised?'passed':'failed'})
  }
  if(step==='REWRITE') return {content:'修正稿：新名。'}
  if(step==='TEST') return done?{content:'已核实本轮价格，原始退出码见工具记录。'}:run(command)
  if(step==='FIX') return done?{content:'价格已修正为 12。'}:run(repair)
  return {content:step==='PLAN'?'方案已拟好，等待启动。':'本轮工作已结束。'}
}

const E=await environment({archive,out,reply,language:'zh'})
const {snapshot,check,proof}=E
function receipt(t) {
  return {name:t.title,taskId:t.id,ticketId:t.ticketId,sessionId:t.sessionId,acceptedSeq:t.acceptedSeq,
    messageSeq:t.messageSeq,turn:t.turn,replySeq:t.evidence?.replySeq,endSeq:t.evidence?.endSeq,
    status:t.status,review:t.evidence?.review,exits:t.evidence?.exits.map(({seq,command,callId,code})=>({seq,command,callId,code}))}
}
const act=operation=>E.kun('workflow',{operation})
const state=async id=>(await snapshot()).flows.runs.find(r=>r.id===id)
const launch=async (graph,extra={})=>(await act({type:'start',workflowId:graph.id,base:JSON.stringify(graph),...extra})).runs[0].id
const wait=async(id,label,predicate)=>until(label,async()=>{
  const run=await state(id)
  const blocked=run.attempts.find(a=>['blocked','finished'].includes(a.status))
  if(blocked) throw Error('待核对 · '+blocked.result?.summary)
  if(predicate(run)) return run
},40000)
try {
  await E.start()
  await E.kun('index',{enabled:false})
  workspaceId=await E.makeProject()
  const file=join(E.project,'price.txt')
  await writeFile(file,'11')
  await writeFile(join(E.project,'verify.sh'),'actual=$(cat price.txt)\nif [ "$actual" != "12" ]; then echo "expected 12, got $actual" >&2; exit 4; fi\necho "price verified"\n')
  const {active}=await snapshot()
  await E.kun('send',{message:{id:randomUUID(),chatId:active,text:'WF_PLAN 请只拟定价格检查、失败修复和交付方案，暂不运行。',mode:'queue'}})
  await E.settled(active)
  const snap=await snapshot()
  let graph=snap.flows.workflows[0]
  assert.equal(graph?.nodes.length,3)
  assert.equal(snap.flows.runs.length,0)
  assert.equal(snap.tasks.filter(t=>t.kind==='workflow').length,0)
  assert.equal(graph.nodes[0].rework.maxRounds,3)
  check('对话工具仅建草稿，零投递',{nodes:3,runs:0,repairLimit:3})
  const id=await launch(graph)
  const run=await wait(id,'修后同命令复验',r=>r.attempts.length===4 && r.attempts.at(-1).status==='passed')
  const all=(await snapshot()).tasks
  const tasks=run.attempts.map(a=>all.find(t=>t.id===a.id))
  const [first,fix,retry,report]=tasks
  assert.deepEqual(run.attempts.map(a=>a.status),['failed','passed','passed','passed'])
  assert.ok(tasks.every(t=>t.ticketId===id && t.acceptedSeq!=null))
  assert.equal(first.sessionId,retry.sessionId)
  assert.notEqual(first.id,retry.id)
  assert.equal(new Set(tasks.map(t=>t.sessionId)).size,3)
  const checks=[first,retry].map(t=>t.evidence.exits.find(e=>e.command===command))
  assert.deepEqual(checks.map(e=>e.code),[4,0])
  assert.deepEqual(checks.map(e=>e.testFiles.find(f=>f.path==='price.txt').digest),[sha('11'),sha('12')])
  assert.equal(fix.evidence.exits.find(e=>e.command===repair)?.code,0)
  assert.equal(await readFile(file,'utf8'),'12')
  assert.ok(observed.find(o=>o.step==='FIX').prompt.includes('expected 12, got 11'))
  assert.ok(observed.filter(o=>o.step==='TEST')[1].prompt.includes('价格已修正为 12'))
  assert.ok(observed.find(o=>o.step==='REPORT').prompt.includes('已核实本轮价格'))
  proof.verification={initial:'11',corrected:'12',file:'price.txt',failedAssertion:'expected 12, got 11',
    draftRequest:receipt(snap.tasks.find(t=>t.kind==='chat')),attempts:tasks.map(receipt)}
  check('同一运行中失败、修复、原会话复验和交付各一次',{command,repair,checks:checks.map(e=>({callId:e.callId,exit:e.code,version:e.testFiles[0].digest})),order:tasks.map(t=>t.title)})
  const draft=graph
  graph=(await snapshot()).flows.workflows.find(g=>g.id===draft.id)
  assert.ok(draft.nodes.every(n=>!n.model))
  assert.deepEqual(graph,{...draft,nodes:draft.nodes.map(n=>({...n,model:{provider:'kun-fixture',model:'kun-request-fixture'}}))})
  const workflowId=graph.id
  const [testNode,fixNode,reportNode]=graph.nodes
  const control=(runId,type,options={})=>act({type,workflowId,runId,...options})
  const edit=async (before,nodes,edges)=>(await act({type:'edit',workflowId,base:JSON.stringify(before),
    workflow:{...before,nodes,edges}})).workflows.find(g=>g.id===workflowId)
  await control(id,'retry',{nodeId:report.nodeId,attemptId:report.id})
  const repeated=await wait(id,'交付节点重做',r=>r.attempts.length===5 && r.attempts.at(-1).status==='passed')
  assert.equal(repeated.attempts.at(-1).sessionId,report.sessionId)
  assert.equal(repeated.attempts.at(-1).number,2)
  check('同一 Ticket 内仅重做交付，保留原会话和旧尝试',{attempts:5})

  await assert.rejects(edit(draft,draft.nodes,draft.edges),/工作流已更新/)
  const unchanged={...fixNode,prompt:'WF_SKIP 不修改价格，报告尚未解决。'}
  await writeFile(file,'11')
  const v2=await edit(graph,[testNode,unchanged,reportNode],graph.edges)
  const second=await launch(v2,{inputs:{[testNode.id]:'本轮临时条件'}})
  const stalled=await wait(second,'文件未改，结束自动修复',r=>r.attempts.at(-1)?.result?.noProgress)
  assert.notEqual(second,id)
  assert.notEqual(stalled.attempts[0].sessionId,first.sessionId)
  assert.equal(stalled.attempts.length,3)
  assert.equal(stalled.workflow.version,2)
  assert.equal((await state(id)).workflow.version,1)
  check('手动再跑创建新 Ticket 和会话，无进展提前结束',{versions:[1,2],attempts:3,repairs:1})
  await control(second,'stop')
  const limited={...testNode,rework:{...testNode.rework,maxRounds:1}}
  const v3=await edit(v2,[limited,unchanged,reportNode],graph.edges)
  const third=await launch(v3)
  const exhausted=await wait(third,'达到配置上限',r=>r.attempts.at(-1)?.result?.summary?.includes('已达到自动返工上限'))
  assert.equal(exhausted.attempts.length,3)
  assert.equal(exhausted.inputs,undefined)
  assert.ok(!observed.filter(o=>o.step==='TEST').at(-1).prompt.includes('本轮临时条件'))
  await control(third,'stop')
  check('一轮上限与临时条件隔离',{limit:1,attempts:3})

  const leaf=(id)=>({...reportNode,id,model:undefined,title:id,delivery:false,prompt:'WF_BRANCH 处理 '+id})
  const edge=(from,to,condition,transfer=[])=>({id:from+'-'+to,from,to,condition,transfer})
  let branches=await edit(v3,[{...testNode,rework:undefined},...['optional','prerequisite','failure','finish','final','changes'].map(leaf)],[
    edge(testNode.id,'failure','failure'),edge(testNode.id,'finish','finish'),
    edge(testNode.id,'final','any'),edge('optional','final','any'),
    edge('prerequisite','final','success'),edge('optional','changes','success',['changes']),
    {...edge('failure','prerequisite','custom'),rule:'人工确认后才可继续'},
  ])
  const fourth=await launch(branches)
  branches=(await snapshot()).flows.workflows.find(g=>g.id===workflowId)
  assert.ok(branches.nodes.every(n=>n.model?.model==='kun-request-fixture'))
  const before=await until('可选成功不得绕过自定义前置',async()=>{
    const r=await state(fourth)
    return ['optional','failure','finish'].every(n=>r.attempts.find(a=>a.nodeId===n)?.status==='passed')
      && r.attempts.find(a=>a.nodeId==='changes')?.status==='blocked' && r
  },40000)
  assert.equal(before.attempts.length,5)
  assert.match(before.attempts.find(a=>a.nodeId==='changes').result.summary,/changes/)
  await control(fourth,'pause')
  await assert.rejects(act({type:'delete',workflowId}),/请先停止/)
  await E.reset()
  await E.start()
  const recovered=await state(fourth)
  assert.equal(recovered.status,'paused')
  assert.deepEqual(recovered.attempts.map(a=>a.id),before.attempts.map(a=>a.id))
  await control(fourth,'confirm-edge',{edgeId:'failure-prerequisite',attemptId:before.attempts.find(a=>a.nodeId==='failure').id,confirmed:true,base:JSON.stringify(branches)})
  assert.equal((await state(fourth)).attempts.length,5)
  await control(fourth,'resume')
  const after=await until('恢复后解除必需项',async()=>{
    const r=await state(fourth)
    return r.attempts.find(a=>a.nodeId==='final')?.status==='passed' && r
  },40000)
  assert.deepEqual(after.attempts.slice(5).map(a=>a.nodeId),['prerequisite','final'])
  check('五种条件，缺失 Changes 仅阻相应交接，暂停重启后恢复且不重复派发',{before:5,after:7})
  await control(fourth,'stop')

  await writeFile(file,'12')
  const {rework,...plain}=testNode
  const custom={...graph.edges[0],condition:'custom',rule:'交付前手动确认'}
  const v5=await edit(branches,[plain,reportNode],[custom])
  const fifth=await launch(v5)
  const verified=await wait(fifth,'交付前完成测试',r=>r.attempts[0]?.status==='passed')
  await writeFile(file,'13')
  await control(fifth,'confirm-edge',{edgeId:custom.id,attemptId:verified.attempts[0].id,confirmed:true,base:JSON.stringify(v5)})
  const invalidated=await until('测试输入已变',async()=>{
    const r=await state(fifth)
    return r.attempts[0]?.needsRetest && r
  })
  assert.equal(invalidated.attempts[0].needsRetest,'price.txt')
  assert.ok(!(await snapshot()).tasks.some(t=>t.ticketId===fifth && t.nodeId===reportNode.id))
  await control(fifth,'stop')
  await assert.rejects(edit(v5,[leaf('left'),leaf('right')].map(n=>({...n,writeFiles:['price.txt']})),[]),/price.txt/)
  check('已测输入变化阻断待发交付，并发写入冲突在保存前拦截',{changed:'price.txt'})
  const parent=randomUUID(),sub=randomUUID()
  await act({type:'create',id:parent,name:'价格父流程',workspaceId})
  const embedding={workflowId:parent,graphId:parent,nodeId:sub,sourceId:workflowId}
  const embedded=await act({type:'embed',...embedding,version:1})
  const version=s=>s.workflows.find(g=>g.id===parent).nodes[0].target.workflow.origin.version
  assert.equal(version(embedded),1)
  const renamed=await act({type:'rename',workflowId,name:'价格检查新版'})
  assert.equal(version(renamed),1)
  assert.equal(version(await act({type:'upgrade',...embedding})),6)
  const removed=await act({type:'delete',workflowId})
  assert.equal(version(removed),6)
  assert.ok(!(removed.workflows.some(g=>g.id===workflowId)))
  assert.equal((await state(id)).attempts.length,5)
  check('嵌入版本固定、显式升级、删除后保留父图和历史交付',{pinned:1,upgraded:6})
  await E.kun('send',{message:{id:randomUUID(),chatId:active,text:'WF_DESIGN 另建并执行审查用语工作流。',mode:'queue'}})
  await E.settled(active)
  const review=(await snapshot()).flows.runs.find(r=>r.workflow.name==='审查用语')
  assert.ok(review)
  const reviewed=await wait(review.id,'审查发现、修正与复审',r=>r.attempts.length===3 && r.attempts.at(-1).status==='passed')
  assert.deepEqual(reviewed.attempts.map(a=>a.status),['failed','passed','passed'])
  assert.equal(reviewed.attempts[0].sessionId,reviewed.attempts.at(-1).sessionId)
  assert.ok(observed.find(o=>o.step==='REWRITE')?.prompt.includes('初稿仍有旧名'))
  const reviewTasks=(await snapshot()).tasks
  const reviews=reviewTasks.filter(t=>t.ticketId===review.id && t.title==='核对名称')
  proof.review={request:receipt(reviewTasks.find(t=>t.id===review.originId)),
    attempts:reviewed.attempts.map(a=>receipt(reviewTasks.find(t=>t.id===a.id)))}
  assert.ok(reviews.every(t=>t.status==='completed'))
  assert.deepEqual(reviews.map(t=>t.evidence.review).sort(),['failed','passed'])
  check('对话直接启动，审查执行完成并发现缺陷，交回一次修正后原会话复审通过',{attempts:3,reviews:2})
  assert.deepEqual(proof.errors,[])
  assert.deepEqual(calls.filter(c=>c.step==='other'),[])
  proof.passed=true
} catch(error) {
  proof.error=E.safe(error.message).slice(0,500)
  console.error(proof.error)
  if(process.env.KUN_WORKFLOW_DEBUG) {
    const snap=await snapshot().catch(()=>{})
    console.log(E.safe(JSON.stringify(snap?.tasks?.map(t=>[t.title,t.status,t.error,t.evidence?.exits])??[])))
    console.log(E.safe(JSON.stringify(snap?.flows.runs[0]?.attempts??[])))
  }
  process.exitCode=1
} finally {
  proof.requests=E.requests
  await E.finish()
  proof.elapsedMs=Date.now()-startedAt
  proof.calls=calls.reduce((counts,{step})=>({...counts,[step]:(counts[step]??0)+1}),{})
  proof.tokens=null
  await E.save(mode==='handoff'?'workflow-handoff-result':'workflow-host-result')
}
