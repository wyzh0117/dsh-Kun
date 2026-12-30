// Isolated Web, native PTC, synthetic model. A Kun chat retains its own
// history. Project recall is an explicit lookup, not a chat context switch.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { environment, until } from './native-harness.mjs'
import { drafts, budgetTail, quote, workspaceWriteSecret } from './memory-provider.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const globalScope={kind:'global'}
const scope=workspaceId=>({kind:'workspace',workspaceId})
const amended='归档前检查窄屏、键盘操作和文件校验值。'
const search='kun_memory_search',save='kun_memory'
const query='项目检查惯例'
const privateSteps=[]
let cedar,elm,correction,stage,ordinary,quoted,budget
function reply({messages,tools}) {
  const system=messages.filter(m=>m.role==='system'||m.role==='developer').map(m=>text(m.content)).join('\n')
  if (system.includes('Edit one memory according')) {
    const data=JSON.parse(text(messages.findLast(m=>m.role==='user').content))
    return {content:JSON.stringify({...data.text,body:amended})}
  }
  const index=messages.findLastIndex(m=>m.role==='user' && text(m.content).startsWith('MEMORY_'))
  const tag=text(messages[index]?.content).split(' ')[0].slice(7)
  const results=messages.slice(index+1).filter(m=>m.role==='tool').map(m=>text(m.content))
  if (['OTHER','NEUTRAL'].includes(tag) && !results.length)
    privateSteps.push(JSON.stringify(messages).includes(workspaceWriteSecret))
  const program=(name,args)=>call('run_code',{code:'inspect(await tools.'+name+'('+JSON.stringify(args)+'))',
    description:'核对隔离测试中的记忆范围和回执'})
  if (tag==='ORDINARY') ordinary={runtime:tools.some(t=>t.function.name==='run_code'),
    memory:system.includes(save)||JSON.stringify(tools).includes(save)}
  if (tag==='BUDGET') {
    const input=JSON.stringify(messages)
    budget={candidate:input.includes('budgethook 记忆回看'),tail:input.includes(budgetTail)}
  }
  if (tag==='LOOKUP' && results.length<2) return program(search,{workspaceId:cedar,query:'惯例'})
  if (tag==='FULL' && !results.length) return program(search,{workspaceId:cedar,query})
  if (!results.length) {
    if (tag==='GLOBAL') return program(save,drafts.GLOBAL)
    if (tag==='REPEAT') return program(save,{...drafts.REPEAT,newTopic:true})
    if (tag==='WORKSPACE' || tag==='DENIED_WRITE') return program(save,{...drafts.WORKSPACE,workspaceId:cedar})
    if (tag==='CORRECT' || tag==='DENIED_READ') return program(search,{workspaceId:cedar,query})
    if (tag==='OTHER') return program(search,{workspaceId:elm,query:'惯例'})
    if (tag==='NEUTRAL') return program(search,{query:'惯例'})
    if (tag==='QUOTED') {
      quoted=JSON.stringify(messages.slice(index)).includes(quote)
      return program(save,{scope:'global',title:'错误引用污染',body:quote,evidence:quote,newTopic:true})
    }
  }
  if (tag==='CORRECT' && results.length===1 && results[0].includes(correction.id))
    return program(save,{...drafts.CORRECT,...correction,workspaceId:cedar})
  return {content:'已核对合成资料。'}
}
const E=await environment({archive,out,language:'zh',preset:'ptc',reply})
const {proof,check,kun,snapshot,button}=E
const memory=request=>kun('memory',{request})
const list=async scope=>(await memory({action:'list',scope})).records
const get=async ({scope,id})=>(await memory({action:'get',scope,id})).record
const dialog=()=>E.page.getByRole('dialog',{name:'记忆',exact:true})
const field=name=>dialog().getByLabel(name,{exact:true})
const click=name=>button(name,dialog()).click()
const close=async()=>{await click('关闭记忆');await dialog().waitFor({state:'hidden'})}
const saved=label=>dialog().getByRole('status').getByText(label,{exact:true}).waitFor()
const step=label=>{stage=label;console.log('→',stage)}
async function open() {
  await E.start()
  if ((await snapshot()).index===undefined) await kun('index',{enabled:false})
  await E.open()
  return (await snapshot()).active
}
async function projectPanel(id) {
  const section=E.page.locator('[data-session-panel-section=environment]:visible').first()
  if (!await section.isVisible()) await E.page.locator('[data-session-panel-toggle]:visible').first().click()
  await button('项目记忆',section).click()
  await field('选择工作区').selectOption(id)
}
async function find() {
  await projectPanel(cedar)
  await field('搜索记忆').fill(query)
  await click(/^项目检查惯例/)
  await until('读取正确项目版本',async()=>await field('记忆正文').inputValue()===drafts.CORRECT.body)
}
async function send(tag,phrase,expected=[],extra={}) {
  step(tag)
  const id=randomUUID(),chatId=(await snapshot()).active
  await kun('send',{message:{id,chatId,text:'MEMORY_'+tag+' '+phrase,mode:'queue',...extra}})
  const task=await until(tag,async()=>{
    const row=(await snapshot()).tasks.find(t=>t.id===id)
    if (row?.status==='failed'||row?.status==='cancelled') throw Error(tag+' 未完成')
    return row?.status==='completed' && row
  },45000)
  const events=(await E.events(chatId)).filter(e=>e.seq>task.messageSeq && e.seq<=task.evidence.endSeq)
  const calls=events.filter(e=>e.type==='tool/ptc-dispatch')
  const actual=calls.map(e=>[e.data.name,!!e.data.isError])
  const results=calls.map(e=>text(e.data.content))
  ;(proof.turns??=[]).push({tag,turn:task.turn,seq:task.messageSeq,
    recallTokens:task.recall?.tokens,
    search:calls.flatMap((e,i)=>e.data.name===search?[{length:results[i].length,found:results[i].includes(drafts.CORRECT.body),
      budget:results[i].includes('预算不足')||results[i].includes('预算已用尽'),long:results[i].includes('budgethook'),
      repeated:results[i].includes(correction?.id) && results[i].includes('alreadyLoaded')}]:[]),
    calls:calls.map(e=>({name:e.data.name,seq:e.seq,error:!!e.data.isError}))})
  assert.deepEqual(actual,expected.map(name=>[name.replace(/^!/,''),name.startsWith('!')]))
  for (const event of calls) assert.ok(events.some(e=>e.type==='tool/call' && e.data.name==='run_code' &&
    e.data.callId===event.data.rootCallId))
  return {task,results}
}
try {
  const active=await open()
  cedar=await E.makeProject()
  const path=join(E.root,'elm')
  await mkdir(path)
  elm=await E.makeProject(path)
  await E.api('workspace/rename',{workspaceId:cedar,title:'青杉'})
  await E.api('workspace/rename',{workspaceId:elm,title:'白榆'})
  const first=(await send('GLOBAL',drafts.GLOBAL.evidence,[save])).task.memory[0]
  assert.deepEqual(first.scope,globalScope)
  await button('已记入全局记忆').click()
  await until('全局回执',async()=>await field('记忆正文').inputValue()===drafts.GLOBAL.body)
  await close()
  const repeat=await send('REPEAT',drafts.REPEAT.evidence,['!'+save])
  assert.match(repeat.results[0],/已有相同记忆/)
  assert.equal((await list(globalScope)).length,1)
  assert.equal((await get(first)).version,first.version)
  const original=(await send('WORKSPACE',drafts.WORKSPACE.evidence,[save])).task.memory[0]
  assert.deepEqual(original.scope,scope(cedar))
  assert.equal((await get(original)).body,drafts.WORKSPACE.body)
  correction={id:'m'+original.id.slice(0,8),version:original.version}
  const corrected=(await send('CORRECT',drafts.CORRECT.evidence,[search,save])).task.memory[0]
  assert.equal(corrected.id,original.id)
  assert.equal(corrected.version,original.version+1)
  assert.equal((await get(corrected)).body,drafts.CORRECT.body)
  const once=await send('TEMPORARY','仅这次先写依据，不更改长期偏好。')
  assert.equal(once.task.memory?.length??0,0)
  assert.equal((await get(corrected)).version,corrected.version)
  check('R02 PTC 保存全局与项目记忆，拒绝重复，按原标识纠正，临时例外不写入',
    {global:first.version,initial:original.version,corrected:corrected.version})
  step('Web 检索、回源、改写和撤销')
  await find()
  await click('查看自动记录来源')
  await E.page.getByRole('dialog').getByText(drafts.CORRECT.evidence,{exact:false}).first().waitFor()
  await E.page.keyboard.press('Escape')
  await find()
  await field('自然语言修改').fill('归档前也检查文件校验值')
  await click('预览修改')
  await field('修改差异').waitFor()
  assert.equal((await get(corrected)).version,corrected.version)
  await E.shot('memory-diff','项目记忆修改预览，尚未保存。')
  await click('应用到草稿')
  await click('保存')
  await saved('已更新记忆。')
  const edited=await get(corrected)
  assert.equal(edited.body,amended)
  await assert.rejects(memory({action:'undo',target:corrected}),/400/)
  assert.equal((await get(corrected)).version,edited.version)
  await click('撤销')
  await saved('已撤销记忆变更。')
  const restored=await get(corrected)
  assert.equal(restored.body,drafts.CORRECT.body)
  check('Web 搜索、回源、预览后保存，拒绝过期撤销，当前版本可撤销',{edited:edited.version,restored:restored.version})
  step('手工记忆范围')
  await click('＋ 新建记忆')
  await field('记忆标题').fill('页脚约定')
  await field('记忆正文').fill('页脚只写页码。')
  await click('保存')
  await saved('已保存记忆。')
  await field('记忆适用范围').selectOption('')
  const confirm=dialog().getByRole('group',{name:'确认记忆操作'})
  await click('保存')
  await button('取消',confirm).click()
  assert.equal((await list(globalScope)).length,1)
  await click('保存')
  await button('确认设为全局',confirm).click()
  await saved('已更新记忆。')
  assert.equal((await list(globalScope)).length,2)
  await click('撤销')
  await saved('已撤销记忆变更。')
  assert.equal((await list(globalScope)).length,1)
  await click('移除')
  await button('移除',confirm).click()
  await saved('已移除记忆，可撤销。')
  assert.equal((await list(scope(cedar))).length,1)
  await click('撤销')
  await saved('已撤销记忆变更。')
  assert.equal((await list(scope(cedar))).length,2)
  await close()
  check('手工记忆转全局须确认，取消不生效，撤销转移和移除后恢复')
  const lookup=async()=>{
    const found=await send('LOOKUP','复查青杉惯例。',[search,search])
    assert.ok(found.results[0].includes(drafts.CORRECT.body))
    assert.ok(!found.results[1].includes(drafts.CORRECT.body) && found.results[1].includes('alreadyLoaded') &&
      found.results[1].includes(correction.id))
    for (const tag of ['OTHER','NEUTRAL']) {
      const other=await send(tag,'核对检索范围。',[search])
      assert.ok(!other.results[0].includes(drafts.CORRECT.body) && !other.results[0].includes(workspaceWriteSecret))
      assert.match(other.results[0],tag==='OTHER'?/已选项目没有项目记忆/:/仅检索全局记忆/)
    }
    assert.deepEqual(await list(scope(elm)),[])
    assert.equal((await snapshot()).active,active)
  }
  await lookup()
  await projectPanel(elm)
  await dialog().getByText('暂无记忆').waitFor()
  await close()
  check('同聊天查另一个项目和全局不返回青杉记录，重复检索仅回标识')
  step('撤回项目目录')
  const withdrawn=join(E.root,'withdrawn')
  await rename(E.project,withdrawn)
  await until('青杉目录失权',async()=>!(await snapshot()).workspaces.some(w=>w.id===cedar))
  await assert.rejects(get(corrected),/不可访问/)
  for (const [tag,name] of [['DENIED_READ',search],['DENIED_WRITE',save]]) {
    const denied=await send(tag,drafts.WORKSPACE.evidence,['!'+name])
    assert.match(denied.results[0],/不可访问/)
  }
  await rename(withdrawn,E.project)
  assert.deepEqual(await get(corrected),restored)
  check('撤回目录后 API 与 PTC 均拒绝失权项目读写，恢复后原件未变')
  const worker=await E.create(elm,'普通会话','ptc')
  await E.prompt(worker,'MEMORY_ORDINARY 核对原生工具')
  await E.settled(worker)
  assert.deepEqual(ordinary,{runtime:true,memory:false})
  check('普通会话有原生 PTC，未注册 Kun 记忆工具',ordinary)
  const longBody='budgethook 检查入口。'+'项目原始内容和旁注 '.repeat(2500)+budgetTail
  const large=await memory({action:'save',draft:{scope:globalScope,title:'budgethook 记忆回看',condition:'budgethook',body:longBody}})
  const limited=await send('BUDGET','请核对 budgethook。')
  assert.ok(limited.task.recall.records.includes(large.record.id))
  assert.ok(limited.task.recall.tokens>0 && limited.task.recall.tokens<=2500)
  assert.deepEqual(budget,{candidate:true,tail:false})
  assert.equal((await get(large.record)).body,longBody)
  check('自动召回遵循预算，长正文原件完整',{tokens:limited.task.recall.tokens,...budget})
  step('同 Profile 重启')
  assert.equal(await open(),active)
  assert.deepEqual(await get(corrected),restored)
  assert.equal((await get(first)).version,first.version)
  await find()
  await E.shot('memory-restored','同一对话重启后，项目记忆恢复。')
  await close()
  // The global long-body fixture contains the word 项目. Its most
  // relevant sentence consumes this turn's entire recall allowance.
  const full=await send('FULL','复查青杉项目惯例。',[search])
  assert.equal(full.task.recall.tokens,2500)
  assert.match(full.results[0],/预算已用尽/)
  assert.ok(!full.results[0].includes(drafts.CORRECT.body))
  check('长正文占满本轮预算后明确报告未检索，下一轮可继续查证',{tokens:full.task.recall.tokens})
  await lookup()
  assert.deepEqual(privateSteps,[false,false,false,false])
  check('同 Profile 重启后原聊天、记忆正文、版本和授权范围保留，旧 PTC 写入参数未回放',{privateSteps})
  await send('ARCHIVE',quote)
  await kun('new',{id:active})
  const denied=await send('QUOTED','只概述归档，不写入记忆。',['!'+save],
    {citations:[await kun('freeze-history',{id:active})]})
  assert.ok(quoted)
  assert.match(denied.results[0],/本轮用户亲自写下的文字/)
  assert.equal((await list(globalScope)).length,2)
  check('引用到达模型，历史文字不能授权记忆写入')
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch (error) {
  proof.result='FAIL'
  proof.failure={stage,reason:E.safe(error.message).slice(0,450),
    lines:E.safe(error.stack).split('\n').filter(s=>s.includes('memory-access-web.mjs')).slice(-3)}
  console.error(proof.failure)
  process.exitCode=1
} finally {
  proof.requests=E.requests
  try {await E.finish()} finally {await E.save('memory-access-web')}
}
