// Cross-view notices on DSH's native shell.overlay, with real Session events.
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {environment,until} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'

const [archive,out,language='zh',theme='light']=process.argv.slice(2)
const started=Date.now()
const gates=new Map()
let workspaceId,sessionId,stage=''
const reply=async body=>{
  const messages=body.messages??[]
  const i=messages.findLastIndex(m=>m.role==='user' && /NOTICE_(ASK|DO)_/.test(text(m.content)))
  const [,op,index]=text(messages[i]?.content).match(/NOTICE_(ASK|DO)_(\d)/)??[]
  if(op==='ASK' && !messages.slice(i+1).some(m=>m.role==='tool'))
    return call('kun_dispatch',{workspaceId,sessionId,selection:'核算员',title:'核算第'+index+'批',text:'NOTICE_DO_'+index+' 核算这一批的件数。'})
  if(op==='DO') {
    await gates.get(index).promise
    return {content:'第'+index+'批经核算合计 '+index+'2 件。'}
  }
  return {content:'已安排。'}
}
const zh=language==='zh'
const E=await environment({archive,out,language,theme,reply})
const {snapshot,button,input,check}=E
try {
  await E.start()
  const {page}=E
  page.setDefaultTimeout(16000)
  await E.open()
  await button(zh?'否':'No').click()
  workspaceId=await E.makeProject()
  sessionId=await E.create(workspaceId,'核算员')
  const unrelated=await E.create(workspaceId,'普通窗口')
  await E.prompt(unrelated,'准备普通窗口测试。')
  await E.settled(unrelated)
  const userInputs=async()=> (await E.events(unrelated)).filter(e=>e.type==='user/message' && e.data.source.kind==='user').map(e=>e.seq)
  const before=await userInputs()
  assert.equal(before.length,1)
  const active=id=>page.locator('[data-conversation-variant=main][data-conversation-session="'+id+'"]')
  const dialog=page.locator('dialog[open]').last()
  const toast=page.locator('[data-shell-overlay] .kun-toast')
  const {active:first}=await snapshot()
  for(const i of ['1','2','3']) {
    stage=({'1':'T16 新 Kun 聊天点击旧工作通知','2':'T16 普通会话点击通知切回 Kun 查询真实回执','3':'T16 普通会话五秒消失且不重复'})[i]
    console.log('→',stage)
    const gate=Promise.withResolvers()
    gates.set(i,gate)
    const title='核算第'+i+'批'
    await input().fill('NOTICE_ASK_'+i+' 请交给核算员核对。')
    await input().press('Enter')
    const task=await until('执行者接收',async()=>(await snapshot()).tasks.find(t=>t.sessionId===sessionId && t.title===title && t.acceptedSeq!==undefined))
    await E.settled(task.chatId)
    if(i==='1') {
      await button(zh?'开启新对话':'New chat').click()
      await button(zh?'确认开启':'Start chat',dialog).click()
      const current=await until('新 Kun 对话',async()=>{const s=await snapshot();return s.active!==first && s.active})
      await active(current).waitFor()
    } else {
      if(!await E.row(unrelated).isVisible()) await page.getByText('mini-board',{exact:true}).first().click()
      await E.row(unrelated).click()
      await active(unrelated).waitFor()
      await input().fill('普通会话未发送内容。')
      assert.equal(await page.locator('.kun-inbox').count(),0)
    }
    assert.equal(await toast.count(),0)
    gate.resolve()
    await toast.filter({hasText:title+(zh?' 已完成':' completed')}).waitFor()
    const time=Date.now()
    assert.equal(await page.locator('.kun-toast').count(),1)
    assert.equal((await toast.boundingBox()).y<100,true)
    if(i==='2') await E.shot('notice-ordinary','普通会话原生输入保留，右上角出现任务通知')
    if(i==='3') {
      await toast.waitFor({state:'hidden'})
      const elapsed=Date.now()-time
      assert.ok(elapsed>4200 && elapsed<6000)
      assert.match(await input().innerText(),/普通会话未发送内容/)
      await E.open()
      await delay(550)
      assert.equal(await toast.count(),0)
      check(stage,{elapsed,taskId:task.id})
    } else {
      await toast.click()
      await button(zh?'任务收件箱':'Task inbox').waitFor()
      const answer='第'+i+'批经核算合计 '+i+'2 件。'
      await dialog.getByText(answer,{exact:false}).first().waitFor()
      const done=(await snapshot()).tasks.find(t=>t.id===task.id)
      assert.equal(done.status,'completed')
      const events=await E.events(sessionId)
      assert.ok(events.some(e=>e.seq===done.evidence.replySeq && JSON.stringify(e).includes(answer)))
      await page.keyboard.press('Escape')
      assert.equal(await toast.count(),0)
      check(stage,{taskId:task.id,originalChat:task.chatId,clickedFrom:i==='1'?(await snapshot()).active:unrelated,
        executionSession:sessionId,replySeq:done.evidence.replySeq,answer})
    }
  }
  assert.deepEqual(await userInputs(),before)
  assert.deepEqual(E.proof.errors,[])
} catch(error) {
  E.proof.errors.push(E.safe(stage+' · '+error.message).slice(0,600))
  if(E.page) await E.shot('notices-failure',stage).catch(()=>{})
  throw Error(E.safe(stage+' · '+error.message))
} finally {
  for (const gate of gates.values()) gate.resolve()
  E.proof.elapsedMs=Date.now()-started
  E.proof.requests=E.requests
  try {await E.finish()} finally {await E.save('notices-web')}
}
