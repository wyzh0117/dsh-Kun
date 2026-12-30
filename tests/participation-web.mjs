// Real native Session communication, queue admission and turn cancellation.
// Provider responses are held at named barriers to make input timing observable.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { environment,until } from './native-harness.mjs'
import { call,text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const blocks=new Map(),traces=[]
let stage='',relayRecipient
const barrier=name=>{
  const {promise,resolve}=Promise.withResolvers()
  const point={promise,resolve,entered:false}
  blocks.set(name,point)
  return point
}
function begin(label){stage=label;console.log('→',label)}
async function reply(body) {
  const messages=body.messages
  const idx=messages.findLastIndex(m=>m.role==='user' && /CASE_\w+/u.test(text(m.content)))
  const prompt=text(messages[idx]?.content)
  const tag=prompt.match(/CASE_(\w+)/)?.[1]??'OTHER'
  const tool=messages.slice(idx+1).findLast(m=>m.role==='tool')
  const communication=body.tools.some(t=>t.function.name==='session_send_message')
  const inbound=messages.findLast(m=>m.role==='user' && text(m.content).includes('直告最新预算'))
  const note={tag,tool:!!tool,communication,inbound:!!inbound}
  traces.push(note)
  if (process.env.KUN_TRACE) console.log(JSON.stringify(note))
  const block=blocks.get(tag)
  if(block && !block.entered){
    block.entered=true
    await block.promise
  }
  if(tag==='RAISE' && !tool && communication && relayRecipient)
    return call('session_send_message',{session_id:relayRecipient,message:'直告最新预算 120。'})
  if(['WORKING','MIXED','INITIAL'].includes(tag) && !tool)
    return call('bash',{command:'printf ready',description:'在当前核对阶段标记进度'})
  if (tag==='INITIAL'||tag==='BASE') return {content:'本次采用预算 100。'}
  if (['RAISE','REVISION','NOTE'].includes(tag)) return {content:'本次采用预算 120。'}
  if (tag==='READ') return {content:'汇总依据 · '+(prompt.includes('预算 120')?'120':'100')}
  if (tag==='WORKING') return {content:inbound?'已在途中采用 120。':'没有收到更新。'}
  return {content:'办理完毕。'}
}
const E=await environment({archive,out,reply,language:'zh'})
const start=Date.now()
const {snapshot,check,proof}=E
const wait=async(name,test)=>until(name,async()=>test(await snapshot()),50000)
const entered=(label,p)=>until(label,()=>p.entered,45000)
const task=(runId,nodeId,condition=t=>!!t)=>wait('等待节点 '+nodeId,s=>{
  const t=s.tasks.find(t=>t.ticketId===runId && t.nodeId===nodeId)
  return t && condition(t) && t
})
const complete=t=>t.status==='completed'&&!t.impact
const command=operation=>E.kun('workflow',{operation})
const events=id=>E.events(id)
const inputs=async id=>(await events(id)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
const send=(sessionId,value,mode='queue')=>E.api('session/prompt',{sessionId,requestId:randomUUID(),mode,content:[{type:'text',text:value}]})
const result=t=>E.kun('result',{id:t.id})
let wid,chat
const node=(id,sessionId,tag,x=0)=>({id,x,y:80,title:tag,workspaceId:wid,delivery:false,expect:'reply',
  target:{kind:'existing',sessionId},prompt:'CASE_'+tag+' 核对预算。'})
const edge=(from,to,transfer=['reply'])=>({id:from+'-'+to,from,to,condition:'success',transfer})
const launch=async(name,nodes,edges=[])=>{
  const id=randomUUID()
  const created=await command({type:'create',id,name,workspaceId:wid,initial:{chatId:chat,nodes,edges}})
  const graph=created.workflows.find(w=>w.id===id)
  const run=(await command({type:'start',workflowId:id,base:JSON.stringify(graph)})).runs.find(r=>r.workflowId===id)
  return {runId:run.id,workflowId:id}
}
const stop=(run,nodeId)=>command({type:nodeId?'stop-node':'stop',...run,...(nodeId && {nodeId})})
const people=async names=>Promise.all(names.map(name=>E.create(wid,name)))

try {
  begin('关闭原生通信，等待上游最后的输入')
  await appendFile(E.cfg,'- id: tool-session-control\n  disabled: true\n')
  await E.start()
  await E.kun('index',{enabled:false})
  wid=await E.makeProject()
  chat=(await snapshot()).active
  const [a,b]=await people(['预算甲','汇总乙'])
  const hold=barrier('INITIAL')
  const first=await launch('采用最终预算',[node('a',a,'INITIAL'),node('b',b,'READ',400)],[edge('a','b')])
  await entered('甲开始',hold)
  await send(a,'CASE_REVISION 补充材料确定为 120。')
  const pending=await task(first.runId,'a',t=>t.impact==='pending')
  assert.equal(pending.updates.length,1)
  assert.ok(pending.updates[0].pending)
  assert.equal((await inputs(b)).length,0)
  hold.resolve()
  const done=await task(first.runId,'b',complete)
  const finalA=await task(first.runId,'a',complete)
  const input=(await inputs(b)).at(-1)
  assert.match(text(input.data.content),/预算 120/)
  assert.doesNotMatch(text(input.data.content),/预算 100/)
  assert.ok(!text(input.data.content).includes(a),'通信关闭不附加会话地址')
  assert.ok(text(input.data.content).includes('原生回复 #'+finalA.evidence.replySeq))
  assert.equal(finalA.updates.length,1)
  assert.ok(!finalA.updates[0].pending && finalA.updates[0].seq>pending.updates[0].seq)
  assert.equal(traces.some(t=>t.communication),false)
  assert.equal((await inputs(chat)).length,0)
  check('T04/06 通信关闭时仅在真实补充返回后转交最终答复',{run:first.runId,pending:pending.updates[0],
    update:finalA.updates[0],admitted:done.acceptedSeq,received:text(input.data.content),reply:(await result(done)).text,extraKun:0})

  begin('开启原生通信，同一目的的交接与在途变更')
  await appendFile(E.cfg,'- id: tool-session-control\n  disabled: false\n')
  await E.start()
  const [aa,bb,cc,dd]=await people(['甲通知','乙在途','丙阻塞','丁待交接'])
  const working=barrier('WORKING')
  const other=barrier('LONG')
  const k=barrier('CHAT')
  await send(chat,'CASE_CHAT 主聊天处理原有请求。')
  await entered('主聊天忙',k)
  const second=await launch('甲按约直告乙',[node('a',aa,'BASE'),node('b',bb,'WORKING',360),
    node('c',cc,'LONG',80),node('d',dd,'READ',840)],[edge('a','b'),edge('b','d')])
  await entered('乙已开始',working)
  await entered('独立分支已开工',other)
  assert.ok(traces.some(t=>t.tag==='WORKING' && t.communication))
  const oldRegistration=text((await inputs(bb)).at(-1).data.content)
  assert.ok(oldRegistration.includes('来源 Session '+aa))
  assert.ok(!oldRegistration.includes(cc))
  relayRecipient=bb
  await send(aa,'CASE_RAISE 金额已调整到 120，请按原约直接通知乙。')
  const updated=await task(second.runId,'a',t=>complete(t)&&t.updateNotice==='active')
  const previous=updated.priorResults[0].evidence.replySeq
  assert.match((await E.kun('result',{id:updated.id,replySeq:previous})).text,/100/)
  assert.match((await result(updated)).text,/120/)
  working.resolve()
  const settled=await task(second.runId,'b',complete)
  assert.ok(!settled.evidence.ambiguous)
  const native=(await events(bb)).filter(e=>e.type==='user/message' && e.data.source.kind==='agent-message')
  assert.equal(native.length,1)
  assert.equal(native[0].data.source.senderSessionId,aa)
  assert.match((await result(settled)).text,/120/)
  const delivered=await task(second.runId,'d',complete)
  assert.ok(text((await inputs(dd)).at(-1).data.content).includes('120'))
  assert.equal((await inputs(chat)).length,1)
  check('T04/05/06 主聊天繁忙时原生定向通知在途执行者，确定步骤照常运行',{run:second.runId,
    sender:aa,recipient:bb,oldRegistration,source:native[0].data.source,relaySeq:native[0].seq,notice:updated.updateNotice,
    oldReply:previous,newReply:updated.evidence.replySeq,recipientReply:(await result(settled)).text,
    delivered:delivered.id,kunUserRequests:1})

  begin('下游已结束，仅提示影响，结束后不再主动接续')
  relayRecipient=undefined
  await send(aa,'CASE_NOTE 这里追加一份预算说明。')
  const late=await task(second.runId,'a',t=>complete(t) && t.updateNotice==='completed' && t.updates?.length===2)
  const countB=(await inputs(bb)).length
  assert.equal(countB,1)
  assert.equal((await inputs(dd)).length,1)
  other.resolve()
  k.resolve()
  await task(second.runId,'c',complete)
  await E.settled(chat)
  await send(aa,'CASE_AFTER 请阅读这一条独立说明。')
  await E.settled(aa)
  const inactive=await task(second.runId,'a')
  assert.equal(inactive.updates?.length,late.updates?.length)
  assert.equal((await inputs(bb)).length,1)
  check('T04 已完成下游不重做，结束后无新增协调',{completed:late.updateNotice,updates:late.updates.length,
    subsequent:inactive.updates.length,downstreamMessages:countB})

  begin('T10 精确移除一个排队项')
  const [busy,solo,mixed,blocked]=await people(['队列','独占','混合','禁止到达'])
  const busyBlock=barrier('BUSY')
  await send(busy,'CASE_BUSY 这是原有工作。')
  await entered('原生执行中',busyBlock)
  const queued=await launch('仅移除指定消息',[node('a',busy,'QUEUED')])
  const queueRow=await task(queued.runId,'a',t=>!!t.acceptedSeq)
  await send(busy,'CASE_REMAIN 保留另一条原生工作。')
  await stop(queued,'a')
  const removed=await task(queued.runId,'a',t=>t.status==='cancelled')
  assert.equal(removed.messageSeq,undefined)
  busyBlock.resolve()
  await E.settled(busy)
  const received=await inputs(busy)
  assert.equal(received.length,2)
  assert.ok(received.some(e=>text(e.data.content).includes('CASE_REMAIN')))
  assert.equal(received.some(e=>e.data.source.rpcId===queueRow.id),false)
  check('T10 排队任务按单条撤回',{removed:queueRow.id,detail:removed.stopReason,unaffected:received.length})

  begin('T10 独占中断与未发冻结')
  const exclusive=barrier('SOLO')
  const own=await launch('独占停止',[node('a',solo,'SOLO'),node('b',blocked,'BLOCKED',400)],[edge('a','b')])
  await entered('独占工作开始',exclusive)
  await stop(own)
  exclusive.resolve()
  const cut=await task(own.runId,'a',t=>t.status==='cancelled')
  assert.ok(cut.stoppedAt)
  assert.equal((await inputs(blocked)).length,0)
  check('T10 独占轮次原生中断，未发节点无接收',{taskId:cut.id,stop:cut.stopReason,reason:cut.evidence.reason,downstream:0})

  begin('T10 混合轮次只停协调，迟到结果归档')
  const shared=barrier('MIXED')
  const lateBlock=barrier('STEER')
  const group=await launch('混合撤回',[node('a',mixed,'MIXED'),node('b',blocked,'BLOCKED',400)],[edge('a','b')])
  await entered('混合工作开始',shared)
  await send(mixed,'CASE_STEER 用户自行补充这项工作。','steer')
  shared.resolve()
  await entered('用户输入进入同一轮次',lateBlock)
  await stop(group)
  lateBlock.resolve()
  const ended=await task(group.runId,'a',t=>t.status==='completed')
  assert.ok(ended.stoppedAt && ended.evidence?.replySeq)
  assert.match(ended.stopReason,/可能仍在执行/)
  assert.equal((await inputs(blocked)).length,0)
  const stopped=(await snapshot()).flows.runs.find(r=>r.id===group.runId)
  assert.equal(stopped.status,'stopped')
  assert.equal(stopped.attempts.find(a=>a.nodeId==='a').status,'cancelled')
  check('T10 混合轮次保留原生执行，迟到答复不重启流程',{id:ended.id,updates:ended.updates,stop:ended.stopReason,
    replySeq:ended.evidence.replySeq,status:stopped.status,downstream:0})
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.stage=stage
  proof.issue=E.safe(error.message).slice(0,350)
  const s=await snapshot().catch(()=>null)
  proof.state=s?.tasks.map(t=>[t.title,t.status,t.impact,t.updateNotice,t.stopReason,t.evidence?.reason])
  console.log(proof.stage,proof.issue,proof.state?.slice(-7))
  process.exitCode=1
} finally {
  for(const block of blocks.values()) block.resolve()
  proof.turns=traces
  proof.requests=E.requests
  proof.ms=Date.now()-start
  await E.finish()
  await E.save('participation-web')
}
