// T07. Real Web Host, synthetic provider. Only user-authorized participants
// exchange messages. Native choices and receipts come from the installed Host.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { environment,until } from './native-harness.mjs'
import { call,next,text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const start=Date.now()
const queries=['周末运费另计吗？','另计的每件运费是多少？']
const facts=['周末另计。','每件另加 8 元。']
const choices=[['保留周末','改为工作日'],['周六上午','周日下午']]
const spoken=new Set()
const replied=new Set()
const delivered=new Set()
let source,worker,ready,chat,stage
let userStep=0
const traces=[]
const route=(session_id,message)=>call('session_send_message',{session_id,message})
const reply=async body=>{
  const inbox=body.messages.filter(m=>m.role==='user').map(m=>text(m.content)).join('\n')
  const tools=body.messages.filter(m=>m.role==='tool').map(m=>text(m.content))
  const offered=body.tools.map(t=>t.function.name)
  const role=inbox.includes('资料员甲')?'source':inbox.includes('核算员乙')?'worker':inbox.includes('资料齐全丙')?'ready':'other'
  traces.push({role,toolResults:tools.length,communication:offered.includes('session_send_message')})
  if(role==='ready') return {content:inbox.includes('每件另加 8 元')?'已有资料，3 件另加 24 元。':'资料缺失。'}
  if(role==='source') {
    if(!inbox.includes('费用表：周末每件另加 8 元')) return {content:'需要费用表。'}
    for(const [i,query] of queries.entries()) {
      if(!inbox.includes(query)) continue
      if(!replied.has(i)) {
        replied.add(i)
        return route(worker,facts[i])
      }
      if(tools.filter(t=>t.includes('message_id')).length>i) delivered.add(i)
    }
    return {content:'已核对本项目的费用表。'}
  }
  if(role!=='worker') return {content:'没有代替用户审批。'}
  for(const [i,fact] of facts.entries()) {
    if(inbox.includes(fact)) continue
    if(!spoken.has(i)) {
      spoken.add(i)
      return route(source,queries[i])
    }
    // Keep the controlled worker in its current turn until DSH steers the reply.
    await until('资料员取得原生投递回执',()=>delivered.has(i),30000)
    return call('bash',{command:'printf ready',description:'等待已发出的原生补答进入当前步骤'})
  }
  if(userStep<2) {
    const i=userStep++
    return call('ask_user_question',{questions:[{id:'delivery-'+i,question:i?'周末选哪个时间？':'是否保留周末？',
      options:choices[i].map(label=>({label}))}]})
  }
  if(userStep++===2) {
    return next({...body,messages:[{role:'user',content:'KUN_FIXTURE_APPROVAL'}]})
  }
  return {content:tools.some(t=>t.includes('保留周末')) && tools.some(t=>t.includes('周日下午'))
    ?'选定周日下午，3 件另加 24 元。未执行被拒操作。':'用户选择未送达。'}
}

const E=await environment({archive,out,reply})
const {events,api,kun,proof,check,snapshot}=E
const toolCalls=(rows,name)=>rows.filter(e=>e.type==='tool/call' && e.data.name===name)
const relays=rows=>rows.filter(e=>e.type==='user/message' && e.data.source.kind==='agent-message')
const decisions=rows=>rows.filter(e=>e.type==='approval/decided')
const pending=async kind=>until('等待原生'+kind,async()=>(await api('session/state',{sessionId:worker})).pendingInput.includes(kind),45000)
const terminal=async id=>until('核实交付',async()=>{
  const t=(await snapshot()).tasks.find(t=>t.sessionId===id && t.kind==='workflow')
  return t?.status==='completed' && t
},45000)
try {
  stage='启动原生全局通信'
  await appendFile(E.cfg,'- id: tool-session-control\n  disabled: false\n')
  await E.start()
  E.page.setDefaultTimeout(25000)
  const wid=await E.makeProject()
  await E.open()
  chat=(await snapshot()).active
  ;[source,worker,ready]=await Promise.all(['合同资料','缺口核算','已知核算'].map(label=>E.create(wid,label)))
  await E.prompt(source,'资料员甲。费用表：周末每件另加 8 元。仅在核算员询问时，按本项目授权通过原生通信向 '+worker+' 补答所问内容。')
  await E.settled(source)
  const run=async(sessionId,prompt)=>{
    const id=randomUUID()
    const node={id:randomUUID(),title:'核对运费',workspaceId:wid,prompt,target:{kind:'existing',sessionId},x:0,y:0,delivery:true,expect:'reply'}
    const created=await kun('workflow',{operation:{type:'create',id,name:'周末运费',workspaceId:wid,initial:{chatId:chat,nodes:[node],edges:[]}}})
    const graph=created.workflows.find(g=>g.id===id)
    await kun('workflow',{operation:{type:'start',workflowId:id,base:JSON.stringify(graph)}})
  }
  stage='已有资料'
  await run(ready,'资料齐全丙。按已给费用表计算 3 件周末附加费。每件另加 8 元。')
  const done=await terminal(ready)
  const direct=(await kun('result',{id:done.id})).text
  assert.match(direct,/24 元/)
  assert.equal((await events(ready)).filter(e=>e.type==='tool/call').length,0)
  check('资料已够用，直接交付，无协作提问或用户请求',{reply:direct,toolCalls:0,replySeq:done.evidence.replySeq})
  stage='补答不足，继续向授权资料员询问'
  await run(worker,'核算员乙。核算周末 3 件运费。附加费是否另计、金额不明时请直接向 '+source+' 发送原生消息，可按需追问。发货时间需用户选择。无权自行批准额外操作。')
  await pending('question')
  const a=await events(source)
  const b=await events(worker)
  const links=[]
  for(const [sender,rows,target,inbound,expected] of [[worker,b,source,a,queries],[source,a,worker,b,facts]]) {
    assert.equal(toolCalls(rows,'session_send_message').length,2)
    const messages=relays(inbound)
    assert.equal(messages.length,2)
    for(const [i,m] of messages.entries()) {
      assert.equal(m.data.source.senderSessionId,sender)
      assert.ok(text(m.data.content).includes(expected[i]))
      const ack=rows.find(e=>e.type==='tool/result' && text(e.data.message.content).includes(m.data.id))
      assert.ok(ack)
      links.push({from:sender,to:target,seq:m.seq,ackSeq:ack.seq,messageId:m.data.id,body:expected[i]})
    }
  }
  assert.ok(relays(b)[0].seq<toolCalls(b,'session_send_message')[1].seq)
  assert.ok(relays(b)[1].seq<toolCalls(b,'ask_user_question')[0].seq)
  assert.equal(toolCalls(a,'ask_user_question').length,0)
  assert.equal((await events(chat)).filter(e=>e.type==='user/message').length,0)
  check('普通会话直接询问两轮，首答缺费率，第二次补足，未唤醒 Kun',{links})
  stage='两次原生用户选择'
  const queue=E.page.getByRole('region',{name:'Pending requests across sessions'})
  const click=name=>queue.getByRole('button',{name,exact:true}).click()
  const selected=['保留周末','周日下午']
  for(const label of selected) {
    await click(label)
    await click('Submit answer')
  }
  await pending('approval')
  const after=await events(worker)
  const questions=toolCalls(after,'ask_user_question')
  assert.equal(questions.length,2)
  const answers=questions.map(({data},i)=>{
    const results=after.filter(e=>e.type==='tool/result' && e.data.message.toolCallId===data.callId)
    assert.equal(results.length,1)
    const answer=JSON.parse(text(results[0].data.message.content)).answers
    assert.deepEqual(answer,[{id:'delivery-'+i,selected:[selected[i]]}])
    return {callId:data.callId,answer,seq:results[0].seq}
  })
  check('两个连续原生用户问题，各次选择只回到对应调用',{answers})
  stage='保留越权审批'
  assert.equal(decisions(after).length,0)
  await kun('send',{message:{id:randomUUID(),chatId:chat,mode:'queue',text:'同意'}})
  await E.settled(chat)
  assert.equal(decisions(await events(worker)).length,0)
  assert.deepEqual((await api('session/state',{sessionId:worker})).pendingInput,['approval'])
  await click('Reject')
  await E.settled(worker)
  const last=await events(worker)
  assert.deepEqual(decisions(last).map(e=>e.data.outcome),['rejected'])
  const finished=await terminal(worker)
  const result=(await kun('result',{id:finished.id})).text
  assert.match(result,/周日下午.*24 元/)
  check('普通聊天同意不产生授权，用户原生拒绝一次，原委托收到结果',{before:0,after:['rejected'],reply:result,replySeq:finished.evidence.replySeq})
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.stage=stage
  proof.issue=E.safe(error.message).slice(0,400)
  console.error(stage,proof.issue,traces.slice(-6))
  process.exitCode=1
} finally {
  if(E.page)await Promise.allSettled([worker,source,ready].filter(Boolean).map(sessionId=>api('session/cancel',{sessionId})))
  proof.turns=traces
  proof.requests=E.requests
  proof.elapsedMs=Date.now()-start
  await E.finish()
  await E.save('dialogue-web')
}
