import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright'

// The published client is a DSH module, not standalone ESM. Run its actual
// DSH Tooltip sources in this isolated React fixture; mock only noninteractive
// artwork, CSS and shortcut keycaps. Full bundle checks live in routing-web.
async function app() {
  const map = JSON.parse(await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-primitives/client') + '.map'), 'utf8'))
  const source = (name: string) => map.sourcesContent[map.sources.findIndex((s: string) => s.endsWith('/' + name))]
  const built = await build({
    stdin: { loader:'tsx', resolveDir:process.cwd(), contents:`
      import {createRoot} from 'react-dom/client'
      import {Activity, Environment} from './src/client/panel.tsx'
      const sessions = ['one','two'].map(id=>({id, workspaceId:id, title:'同名会话', running:false, updatedAt:1}))
      const state = {
        workspaces: sessions.map(s=>({id:s.id,name:s.id})), sessions, sources:[], events:[],
        tasks: sessions.map(s=>({id:s.id,sessionId:s.id,title:s.id+' 的任务',kind:'dispatch',createdAt:1,
          status:'completed',evidence:{files:[],replySeq:s.id==='one'?undefined:5}})),
        activityItems:[{sessionId:'one',workspaceId:'two',kind:'files',title:'wrong-project'}]
      }
      const log = value => document.querySelector('output').textContent = JSON.stringify(value)
      const actions = {state,workspaceId:'one',show:log,cite:log,open:log}
      createRoot(document.querySelector('main')).render(<>
        <div id="empty"><Activity actions={{...actions,state:{...state,tasks:[]}}} pendingIds={new Set()}/></div>
        <div id="scroll" style={{maxHeight:300,overflow:'auto'}}>
          <Activity actions={actions} pendingIds={new Set()}/>
          <div style={{height:600}}/>
        </div>
        <Environment actions={actions}/>
      </>)
    ` },
    bundle:true, write:false, platform:'browser', jsx:'automatic',
    plugins: [{name:'native-tooltip', setup(builder) {
      builder.onResolve({filter:/^@deepseek-ai\/dsh-client-ui-primitives\/client$/}, () => ({namespace:'native',path:'index'}))
      builder.onResolve({filter:/^\.\//,namespace:'native'}, args => ({namespace:'native',path:args.path.slice(2)}))
      builder.onLoad({filter:/.*/,namespace:'native'}, ({path}) => {
        const contents = path === 'index' ? `
          export {Tooltip} from './Tooltip.tsx'
          export const StateDot=()=>null, IconLinkOutlineRegular=StateDot, MarkdownText=StateDot, MarkdownDelegateProvider=StateDot
        ` : path.endsWith('.css') ? 'export default {}' : path === 'ShortcutKeys.tsx' ? 'export const ShortcutKeys=()=>null' : source(path)
        return {contents,loader:'tsx',resolveDir:process.cwd()}
      })
    }}],
  })
  return built.outputFiles[0].text
}

test('native panel rows distinguish unverified and finished work; only the current hover or keyboard hint survives', async t => {
  const script = await app()
  const browser = await chromium.launch({ headless:true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(3000)
  await page.setContent('<style>button { min-width:30px;min-height:28px } [role=tooltip]{position:fixed;pointer-events:none}</style><main></main><output></output>')
  await page.addScriptTag({ content: script })
  const rows = page.locator('.kun-session')
  const link = rows.first().getByRole('button', { name:'选择通信目标' })
  const book = rows.first().getByRole('button', { name:'引用最新回复' })
  await link.waitFor()
  assert.equal(await page.locator('#empty > *').count(), 0)
  assert.equal(await page.getByText('wrong-project').count(), 0)
  const groups = page.locator('details.kun-activity-section')
  assert.match(await groups.first().innerText(), /进行中与待处理[\s\S]*one 的任务[\s\S]*待核对/)
  assert.equal(await groups.last().getByRole('button',{name:'展开会话活动'}).getAttribute('aria-expanded'),'false')
  await groups.last().getByRole('button',{name:'展开会话活动'}).click()
  assert.match(await groups.last().innerText(), /近期已结束[\s\S]*two 的任务[\s\S]*已返回/)
  const tooltip = page.locator('[role=tooltip]:visible')
  const only = async (label:string) => {
    await tooltip.filter({hasText:label}).waitFor()
    assert.deepEqual(await tooltip.allTextContents(), [label])
  }
  await link.hover()
  await only('选择通信目标')
  await book.hover()
  await only('引用最新回复')
  await link.hover()
  await only('选择通信目标')
  await link.focus()
  await page.keyboard.press('Tab')
  await only('引用最新回复')
  await page.keyboard.press('Shift+Tab')
  await only('选择通信目标')
  await rows.last().getByRole('button', {name:'引用最新回复'}).hover()
  await only('引用最新回复')
  await page.locator('#scroll').evaluate(el => { el.scrollTop = 500 })
  await tooltip.waitFor({state:'hidden'})
  assert.equal(await page.getByRole('button', {name:'选择对话上下文'}).count(),0)
  const result = async () => JSON.parse(await page.locator('output').innerText())
  await rows.first().getByRole('button',{name:/one \/ 同名会话/}).click()
  assert.equal(await result(),'one')
  await link.click()
  assert.deepEqual(await result(),{type:'target',target:{sessionId:'one',workspaceId:'one'}})
  await book.click()
  assert.deepEqual(await result(),{kind:'session',id:'one',label:'同名会话',workspaceId:'one'})
  await page.getByRole('button', {name:'项目记忆'}).click()
  assert.deepEqual(await result(), { type:'memory',scope:{kind:'workspace',workspaceId:''} })
  await page.getByRole('button', {name:'全局记忆'}).click()
  assert.deepEqual(await result(), { type:'memory',scope:{kind:'global'} })
  await page.getByRole('button', {name:'信息源'}).click()
  assert.deepEqual(await result(), { type:'sources' })
})
