// Deterministic host races and access failures. Responses only come from the
// isolated loopback provider. Live OpenCode assignments are tested separately.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile,writeFile } from 'node:fs/promises'
import { environment,until } from './native-harness.mjs'
import { call,text } from './requests-provider.mjs'
import { taskRows,trail } from './cloud-evidence.mjs'

const [archive,out]=process.argv.slice(2)
const A='kun-request-fixture',B='choice-b',C='choice-c',provider='kun-fixture'
const actions=new Map(), requests=[], delays=new Map(), sessions=new Set()
async function reply(body) {
  const i=body.messages.findLastIndex(m=>m.role==='user' && /KMODEL_\w+/.test(text(m.content)))
  const tag=text(body.messages[i]?.content).match(/KMODEL_(\w+)/)?.[1]
  if (tag) requests.push({tag,model:body.model,at:Date.now()})
  const previous=body.messages.slice(i+1).filter(m=>m.role==='tool')
  const item=actions.get(tag)
  if (item) {
    item.replies=previous.map(m=>text(m.content))
    if (previous.length<item.calls.length) return call('kun_dispatch',item.calls[previous.length])
    return {content:'已核对。'}
  }
  if (delays.has(tag)) await delays.get(tag).promise
  if (tag==='DENIED') return {fixtureHttpError:403}
  return {content:'已收到 '+tag}
}
const E=await environment({archive,out,reply,language:'zh'})
const {snapshot,proof,check}=E
let current='准备'
const mark=label=>{current=label;console.log('→',label)}
const waitTask=async(id,ok=t=>t.status==='completed')=>until('回执 '+id,async()=>{
  const t=(await snapshot()).tasks.find(t=>t.id===id)
  return t && ok(t) && t
},35000)
const count=tag=>requests.filter(r=>r.tag===tag).map(r=>r.model)
const target=async sessionId=>(await E.api('session/projections',{sessionId})).values.modelSelection?.next?.model
const selection=async(sessionId,model)=>E.api('session/selectModel',{sessionId,model,provider})
const received=async id=>(await E.events(id)).filter(e=>e.type==='user/message' && e.data.source.kind==='user').map(e=>e.data.source.rpcId)
let chat,workspace
const ask=async(tag,calls,words='按原要求继续')=>{
  const id=randomUUID()
  const item={calls,replies:[]}
  actions.set(tag,item)
  const message={id,chatId:chat,text:'KMODEL_'+tag+' '+words,mode:'queue'}
  await E.kun('send',{message})
  await waitTask(id)
  const tasks=(await snapshot()).tasks.filter(t=>t.originId===id)
  if (process.env.KUN_TRACE) console.log(tag,tasks.map(t=>[t.status,t.error]),item.replies.map(x=>x.slice(0,350)))
  return {tasks,replies:item.replies,id}
}
const choice=(model=B,extra={})=>({model,authorization:'指定 '+model,...extra})
const follow=(task,tag,model=B,extra={})=>({text:'KMODEL_'+tag,continueTaskId:task.id,model:choice(model,extra)})
const collect=async()=>{
  proof.tasks=taskRows((await snapshot()).tasks)
  proof.requests=requests.length
  proof.routeObservations=requests
  proof.sessions={}
  for (const id of sessions) proof.sessions[id]=trail(await E.events(id))
}
try {
  const patch=await readFile(E.cfg,'utf8')
  await writeFile(E.cfg,patch.replace('            contextWindow: 64000','$&\n'+[B,C].map(id=>
    '          - id: '+id+'\n            name: '+id+'\n            contextWindow: 64000').join('\n')))
  await E.start()
  await E.kun('index',{enabled:false})
  workspace=await E.makeProject()
  chat=(await snapshot()).active
  const old=await E.create(workspace,'用户已有工作')
  const other=await E.create(workspace,'独立工作')
  sessions.add(old);sessions.add(other);sessions.add(chat)
  mark('M07 首次冲突与缺授权')
  const blocked=await ask('FIRST',[
    {text:'KMODEL_NEVER',sessionId:old,model:choice()},
    {text:'KMODEL_NEVER',sessionId:old,model:choice(B,{switchSession:true})},
    {text:'KMODEL_NEVER',sessionId:old},
  ],'指定 '+B)
  assert.equal(blocked.tasks.length,1)
  assert.equal(blocked.replies.length,3)
  assert.ok(blocked.replies.slice(1).every(reply=>reply.includes('另行确认')))
  assert.ok(blocked.tasks[0]?.modelBlocked)
  assert.match(blocked.tasks[0].error,/授权切换/)
  assert.deepEqual(await received(old),[])
  const invalid=await ask('CITE',[{text:'KMODEL_NEVER',sessionId:old,model:choice()}])
  assert.equal(invalid.tasks.length,0)
  assert.ok(invalid.replies[0].includes('authorization'))
  check('M07 既有配置冲突不改选，其他材料不能授权切换')
  mark('M08 原会话、原单续办与重入')
  const init=await ask('FIRST_WORK',[{text:'KMODEL_ORIGINAL',sessionId:old}])
  const part=await waitTask(init.tasks[0].id)
  assert.equal(part.modelCalls.at(-1).route.model,A)
  const replay=follow(part,'NEXT')
  const send=await ask('SWITCH',[replay,replay],'指定 '+B+' 继续')
  assert.equal(send.tasks.length,1)
  const changed=await waitTask(send.tasks[0].id)
  assert.equal(changed.sessionId,old)
  assert.equal(changed.ticketId,part.ticketId)
  assert.equal(changed.continues,part.id)
  assert.equal(changed.modelCalls.at(-1).route.model,B)
  assert.deepEqual(await received(old),[part.id,changed.id])
  assert.deepEqual(count('ORIGINAL'),[A])
  assert.deepEqual(count('NEXT'),[B])
  assert.equal(await target(old),B)
  await E.prompt(other,'KMODEL_OTHER')
  await E.settled(other)
  const fresh=await E.create(workspace,'默认未变')
  sessions.add(fresh)
  await E.prompt(fresh,'KMODEL_DEFAULT')
  await E.settled(fresh)
  assert.deepEqual(count('OTHER'),[A])
  assert.deepEqual(count('DEFAULT'),[A])
  check('M08 两次相同续办只发一次，原 Session 和 Ticket 不变，新会话和其他会话仍使用 A',{old,first:part.id,second:changed.id,ticket:changed.ticketId})
  mark('M08 重启与单次切换')
  await E.reset()
  await E.start()
  assert.equal(await target(old),B)
  const temporary=await ask('TEMP',[follow(changed,'ONLY',C,{temporary:true})],'这次指定 '+C)
  const one=await waitTask(temporary.tasks[0].id,t=>t.modelSwitch?.restored)
  assert.equal(one.sessionId,old)
  assert.equal(one.ticketId,part.ticketId)
  assert.equal(await target(old),B)
  assert.deepEqual(count('ONLY'),[C])
  check('M08 重启后保留版本和模型，临时 C 完成后安全恢复 B')
  mark('M08 在途与排队期间拒绝改选')
  delays.set('BUSY',Promise.withResolvers())
  await E.prompt(old,'KMODEL_BUSY')
  await until('在途',()=>count('BUSY').length)
  await E.prompt(old,'KMODEL_QUEUE')
  const skip=await ask('BUSYTRY',[follow(one,'NEVER',C)],'指定 '+C)
  assert.ok(skip.tasks[0].modelBlocked)
  assert.match(skip.tasks[0].error,/排队|在途|回执/)
  assert.equal(await target(old),B)
  delays.get('BUSY').resolve()
  await E.settled(old)
  assert.deepEqual(count('BUSY'),[B])
  assert.deepEqual(count('QUEUE'),[B])
  assert.deepEqual(count('NEVER'),[])
  check('M08 有其他在途和排队请求时不改选，不改派')
  mark('M08 临时切换后保留手工改选')
  delays.set('EXPLICIT',Promise.withResolvers())
  const manual=await ask('MANUAL',[follow(one,'EXPLICIT',C,{temporary:true})],'指定 '+C)
  await until('已实际使用临时配置',()=>count('EXPLICIT').length)
  const foreign=await ask('FOREIGN',[{text:'KMODEL_FOREIGN_JOB',sessionId:old,selection:'用户已有工作'}],'另请用户已有工作处理独立业务')
  assert.equal(foreign.tasks.length,1)
  assert.ok(foreign.tasks[0].modelBlocked && foreign.tasks[0].acceptedSeq===undefined)
  assert.match(foreign.tasks[0].error,/临时|恢复/)
  assert.equal(foreign.tasks[0].model?.model,B,'不能把另一工单临时选择的 C 固化为重试依据')
  assert.deepEqual(count('FOREIGN_JOB'),[])
  await selection(old,A)
  await selection(old,C)
  delays.get('EXPLICIT').resolve()
  const kept=await waitTask(manual.tasks[0].id,t=>t.modelSwitch?.retained)
  assert.equal(await target(old),C)
  assert.equal(kept.modelSwitch.restored,undefined)
  assert.deepEqual(count('EXPLICIT'),[C])
  check('M08 用户换走又换回同一个模型也不擅自覆盖',{kept:kept.modelSwitch.retained})
  mark('M09 未创建执行会话和已接收后提供方拒绝')
  const denied=await ask('NOACCESS',[
    {text:'KMODEL_MISSING',workspaceId:workspace,model:choice('missing')},
    {text:'KMODEL_DENIED',workspaceId:workspace,model:choice(A)},
    {text:'KMODEL_UNRELATED',workspaceId:workspace},
  ],'指定 missing，另一项指定 '+A)
  const [missing,failed,unrelated]=denied.tasks
  assert.ok(missing.noSession && missing.modelBlocked)
  assert.equal(missing.acceptedSeq,undefined)
  const failure=await waitTask(failed.id,t=>t.status==='failed')
  const peer=await waitTask(unrelated.id)
  sessions.add(peer.sessionId);sessions.add(failure.sessionId)
  assert.ok(failure.modelBlocked && failure.acceptedSeq!==undefined)
  assert.deepEqual(count('MISSING'),[])
  assert.deepEqual(count('DENIED'),[A])
  assert.deepEqual(count('UNRELATED'),[A]) // The issuer remains A after the user changes the recipient to C.
  const same=await ask('REPEAT',[{text:'KMODEL_EXPECT_BLOCK',continueTaskId:missing.id}],'重试原任务')
  assert.ok(same.tasks[0].noSession && same.tasks[0].modelBlocked && same.tasks[0].acceptedSeq===undefined)
  assert.equal(same.tasks[0].ticketId,missing.ticketId)
  assert.deepEqual(count('EXPECT_BLOCK'),[])
  const resume=await ask('RETRY',[follow(failure,'FIXED'),follow(missing,'FIRSTTRY')],'指定 '+B+' 接续两项')
  const completed=await Promise.all(resume.tasks.map(t=>waitTask(t.id)))
  assert.equal(completed.length,2)
  assert.equal(completed[0].sessionId,failure.sessionId)
  assert.equal(completed[0].ticketId,failure.ticketId)
  assert.notEqual(completed[1].sessionId,missing.sessionId)
  assert.equal(completed[1].ticketId,missing.ticketId)
  sessions.add(completed[1].sessionId)
  assert.deepEqual(count('FIXED'),[B])
  assert.deepEqual(count('FIRSTTRY'),[B])
  check('M09 未投递和 HTTP 403 分开处理，另支完成，明确替代后恢复原单',{missing:missing.id,failed:failure.id,peer:peer.id,after:completed.map(t=>t.id)})
  await collect()
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch (e) {
  proof.failure={current,detail:E.safe(e.message).slice(0,500)}
  await collect().catch(()=>{})
  console.error(proof.failure)
  process.exitCode=1
} finally {
  for (const wait of delays.values()) wait.resolve()
  await E.finish()
  await E.save('model-switch-web')
}
