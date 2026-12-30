// Run against a packed release, using only the disposable DSH Web fixture.
import assert from 'node:assert/strict'
import { environment, until } from './native-harness.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
const [archive,out]=process.argv.slice(2)
const gate=Promise.withResolvers()
const E=await environment({archive,out,language:'zh',reply:async()=>{await gate.promise;return {content:'Synthetic reply'}}})
const preference=(ns,preference)=>E.rpc('settings/update',{ns,patch:{preference}})
const {button,check}=E
try {
  await E.start()
  const {page}=E
  const inactive=button('Kun').locator('svg[data-kun-mark]')
  const size=await inactive.boundingBox()
  assert.ok(size && size.width===size.height && size.height>=12)
  check('Unselected sidebar icon', {width:size.width,height:size.height})
  await E.open()
  await button('否').click()
  const active=(await E.snapshot()).active
  const id=randomUUID()
  await E.kun('send',{message:{chatId:active,id,text:'Fixture: keep this message',mode:'queue'}})
  await until('held request',()=>E.requests>0)
  const draft='Draft 123 · 保留草稿'
  await E.input().fill(draft)
  const metrics={}
  for (const lang of ['zh','en']) for(const theme of ['light','dark']) {
    const zh=lang==='zh'
    const name=lang+'-'+theme
    await preference('locale',lang)
    await preference('ui-theme',theme)
    await button(zh?'任务收件箱':'Task inbox').waitFor()
    await wait(450)
    assert.equal(await page.evaluate(()=>document.documentElement.lang.split('-')[0]),lang)
    const logo=button('Kun').locator('svg[data-kun-mark]')
    await logo.waitFor()
    const measure=()=>logo.evaluate(n=>{
      const a=n.getBoundingClientRect(),b=n.closest('button').getBoundingClientRect()
      return {width:a.width,height:a.height,color:getComputedStyle(n.querySelector('path')).fill,
        offsetY:a.y+a.height/2-b.y-b.height/2,scheme:getComputedStyle(n).colorScheme}
    })
    await page.mouse.move(900,400)
    const before=await measure()
    assert.equal(before.scheme,theme)
    await button('Kun').hover()
    const hover=await measure()
    assert.equal(before.width,before.height)
    assert.ok(before.width>=12 && Math.abs(before.offsetY)<3)
    assert.equal(hover.width,before.width)
    metrics[name]={before,hover}
    console.log(name,before)
    if(theme==='dark') assert.notEqual(before.color,metrics[lang+'-light'].before.color)
    assert.ok((await E.input().innerText()).includes(draft))
    const tab=text=>page.locator('[data-conversation-tabs]').getByRole('tab',{name:text,exact:true})
    const inspect=async area=>{
      await wait(220)
      const info=await page.evaluate(()=>({
        overflow:document.documentElement.scrollWidth-innerWidth,
        dialogs:[...document.querySelectorAll('dialog[open]')].every(el=>{
          const r=el.getBoundingClientRect()
          return r.x>=0 && r.y>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1
        }),
        mixed:[...document.querySelectorAll('.kun button,.kun label,.kun h2,.kun h3,.kun p,.kun select,.kun [title],.kun [aria-label],.kun [placeholder]')].filter(n=>n.clientWidth).flatMap(n=>[n.innerText,n.title,n.getAttribute('aria-label'),n.getAttribute('placeholder')]).filter(v=>/[\u3400-\u9fff]/.test(v))
      }))
      assert.ok(info.overflow<=1 && info.dialogs,area)
      if(!zh) assert.deepEqual(info.mixed,[],area)
      await E.shot(name+'-'+area,area)
    }
    await inspect('chat')
    await button(zh?'任务收件箱':'Task inbox').click()
    await page.locator('.kun-request-inbox').waitFor()
    await inspect('inbox')
    await preference('locale',zh?'en':'zh')
    await button(zh?'Close task inbox':'关闭任务收件箱').waitFor()
    await preference('locale',lang)
    await button(zh?'关闭任务收件箱':'Close task inbox').waitFor()
    await page.keyboard.press('Escape')
    const panel=page.locator('[data-session-panel]').first()
    if(!await panel.isVisible()) await page.locator('[id^="dsh-session-panel-toggle-"]').first().click()
    await button(zh?'全局记忆':'Global memory',panel).click()
    await page.locator('dialog[open]').waitFor()
    await inspect('memory')
    await page.keyboard.press('Escape')
    await button(zh?'信息源':'Sources',panel).click()
    await page.locator('dialog[open]').waitFor()
    await inspect('sources')
    await page.keyboard.press('Escape')
    await button(zh?'更多操作':'More actions').click()
    await page.getByRole('menuitem',{name:zh?'自动化任务':'Automations',exact:true}).click()
    await page.locator('dialog[open]').waitFor()
    await inspect('automation')
    await page.keyboard.press('Escape')
    await tab(zh?'工作流':'Workflows').click()
    await page.locator('.kun-flow-board').waitFor()
    await inspect('workflow')
    await tab(zh?'对话':'Chat').click()
    check(name,metrics[name])
  }
  await preference('locale','fr')
  await until('French DSH',()=>page.evaluate(()=>document.documentElement.lang.startsWith('fr')))
  await button('Task inbox').waitFor()
  await button('Choose recipient').waitFor()
  assert.ok((await E.input().innerText()).includes(draft))
  check('Unsupported DSH locale falls back to English')
  await preference('locale','en')
  await until('English DSH',()=>page.evaluate(()=>document.documentElement.lang.startsWith('en')))
  assert.equal(E.requests,1)
  gate.resolve()
  await until('completed',async()=> (await E.snapshot()).tasks.some(t=>t.id===id&&t.status==='completed'))
  check('One running task and one draft survived all switches')
  await E.input().fill('')
  await button('New chat').click()
  await button('Start chat').click()
  await until('new chat',async()=> (await E.snapshot()).active!==active)
  await button('Not now').waitFor()
  await page.reload()
  await E.ready()
  await button('Kun').click()
  await button('Task inbox').waitFor()
  await E.start()
  await button('Kun').click()
  await button('Task inbox').waitFor()
  assert.ok((await E.snapshot()).chats.some(c=>c.id===active))
  check('New chat, reload and restart preserve language and history')
  assert.deepEqual(E.proof.errors,[])
  E.proof.result='PASS'
} finally {
  gate.resolve()
  await E.finish()
  await E.save('brand')
}
