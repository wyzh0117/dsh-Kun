// Verify this archive in one disposable Profile, including live shutdown of
// its Web effects. No earlier package, Desktop, or existing Profile is used.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { kunVersion, packageFiles } from './compatibility.mjs'
import { environment, sha, until } from './native-harness.mjs'

const [archive,out]=process.argv.slice(2)
const E=await environment({archive,out,initial:false,reply:()=>({content:'已核实合成资料。'})})
const {proof,check}=E
const started=Date.now()
const native=()=>E.rpc('schedule/catalog')
const automation=request=>E.kun('automation',{request})
const installed=async()=>{
  await E.ready()
  const registry=await E.cmd(E.cli,['plugin','--profile','web','list','--depth','0'])
  assert.ok(registry.split(/\s+/u).includes('dsh-kun@'+kunVersion))
  const snap=await E.snapshot()
  assert.equal(proof.loads.at(-1).version,kunVersion)
  return snap
}
const disabled=async label=>{
  await E.page.getByRole('button',{name:/new session/i}).first().waitFor({timeout:60000})
  await E.button(/^kun$/i).waitFor({state:'hidden',timeout:25000})
  const status=await until(label,async()=>await E.page.evaluate(async()=>{
    const response=await fetch('/api/kun',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'snapshot'})})
    return response.status===404 && response.status
  }))
  let background=0
  const count=request=>{if (request.url().endsWith('/api/kun')) background++}
  E.page.on('request',count)
  await delay(2200)
  E.page.off('request',count)
  assert.equal(background,0)
  check(label,{entry:false,apiStatus:status,backgroundRequests:background,observationMs:2200})
}
const enable=async enabled=>{
  const result=await E.rpc('pluginManager/setBundleEnabled',{name:'dsh-kun',enabled})
  assert.equal(result.application,'applied', E.safe(JSON.stringify(result)))
  assert.ok(result.changed)
}
const storePath=join(E.profile,'kun','kun.sqlite')
const file=join(E.project,'requirements.md')
let stage=''
const step=name=>{stage=name;console.log('→',name)}
try {
  step('实装与业务数据')
  assert.equal(proof.loads.length,1)
  assert.deepEqual(Object.keys(proof.loads[0].files).sort(),[...packageFiles].sort())
  await E.start()
  const {active}=await installed()
  await E.kun('index',{enabled:false})
  const workspaceId=await E.makeProject()
  const originalHash=sha(await readFile(file))
  const regular=await E.create(workspaceId,'原生会话保留')
  await E.prompt(regular,'读取记录。')
  await E.settled(regular)
  const nativeInput=(await E.events(regular)).find(e=>e.type==='user/message')
  const message={chatId:active,id:randomUUID(),text:'请核实合成资料。',mode:'queue'}
  await E.kun('send',{message})
  const submitted=await until('Kun 的原始答复',async()=>(await E.snapshot()).tasks.find(t=>t.id===message.id && t.status==='completed'))
  assert.ok(submitted.evidence.replySeq)
  check('T32 新装包全部文件与解包内容相同，普通会话与 Kun 分别完成一次请求',{
    active,regular,accepted:submitted.acceptedSeq,reply:submitted.evidence.replySeq,projectFile:originalHash})
  step('正常退出不关闭用户授权计划')
  const workflowId=randomUUID()
  const definition={type:'create',id:workflowId,name:'日常盘点',workspaceId,initial:{chatId:active,nodes:[{
    id:randomUUID(),x:0,y:0,title:'盘点',workspaceId,prompt:'请整理本期清单。',target:{kind:'new'},expect:'reply',delivery:true}],edges:[]}}
  await E.kun('workflow',{operation:definition})
  const grant=await automation({action:'preview',workflowId,mode:'run',create:{title:'本轮合成提醒',minutes:30,sessionId:active}})
  await automation({action:'bind',token:grant.token,confirmed:true})
  const [owned]=await native()
  assert.equal(owned.status,'active')
  await E.reset()
  await E.start()
  assert.equal((await installed()).active,active)
  const [online]=await native()
  assert.equal(online.id,owned.id)
  assert.equal(online.scheduledAt,owned.scheduledAt)
  assert.equal(online.status,'active')
  assert.equal((await automation({action:'unbind',scheduleId:owned.id})).native,'paused')
  assert.equal((await native())[0].status,'paused')
  await E.api('schedule/edit',{id:owned.id,action:'delete'})
  assert.deepEqual(await native(),[])
  check('T28 正常退出后计划仍有效，解绑专属提醒后实际暂停，已清理合成计划',{
    next:online.scheduledAt,statusAtRestart:online.status,remaining:0})
  step('停用、重启、再启用')
  const revision=(await E.snapshot()).revision
  const waiting=E.page.waitForRequest(r=>r.url().endsWith('/api/kun') && r.postData()?.includes('"action":"changes"'))
  let settled=false
  const poll=E.post('kun',{action:'changes',revision}).catch(()=>{}).then(()=>{settled=true})
  await waiting
  await delay(90)
  assert.equal(settled,false)
  await enable(false)
  await until('停用释放监听',()=>settled,7000)
  await poll
  await disabled('T32 动态停用，释放长轮询和入口')
  await E.reset()
  await E.start()
  await disabled('T32 停用状态跨重启保留')
  await enable(true)
  const restored=await installed()
  assert.equal(restored.active,active)
  assert.equal(restored.index,false)
  assert.ok(restored.flows.workflows.some(g=>g.id===workflowId))
  assert.equal(restored.tasks.find(t=>t.id===message.id).evidence.replySeq,submitted.evidence.replySeq)
  check('T32 同一插件恢复，计划解绑、原会话、回执和工作流仍在',{active,workflowId})
  step('卸载后核对原件')
  await E.reset()
  const dbHash=sha(await readFile(storePath))
  await E.cmd(E.cli,['plugin','--profile','web','remove','dsh-kun'])
  await E.start()
  await disabled('T32 从隔离 Profile 卸载，无插件入口及接口')
  assert.equal(sha(await readFile(storePath)),dbHash)
  assert.equal(sha(await readFile(file)),originalHash)
  const kept=(await E.events(regular)).find(e=>e.seq===nativeInput.seq)
  assert.deepEqual(kept,nativeInput)
  check('T32 插件数据、项目文件和原生消息未被卸载清除',{dbHash,projectFile:originalHash,nativeSeq:kept.seq})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch(e) {
  proof.result='FAIL'
  proof.failure={stage,message:E.safe(e.message).slice(0,450),diagnostics:E.debug()}
  console.error(JSON.stringify(proof.failure))
  process.exitCode=1
} finally {
  proof.requests=E.requests
  proof.ms=Date.now()-started
  await E.finish()
  await E.save('lifecycle-web')
}
