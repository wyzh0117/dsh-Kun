import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright'
import type { Citation } from '../src/shared/protocol.js'

// Keep the real dialog, useRead effects, receipt rendering and Canvas status
// labels. Replace the DSH transport and Markdown renderer at the boundary.
async function fixture() {
  const result = await build({
    bundle:true, write:false, platform:'browser', jsx:'automatic',
    stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {FrozenReply,History} from './src/client/panel.tsx'
      const root=createRoot(document.querySelector('main'))
      const noop=()=>{}
      const reads=[]
      window.read=(action,{citation},signal)=>{
        if(action==='history') return Promise.resolve([17,19].map(seq=>({seq,role:'assistant',time:1000,text:'历史消息'+seq})))
        if(action!=='read-reference') throw Error(action)
        return new Promise(resolve=>reads.push({citation,signal,resolve}))
      }
      window.fixture={
        history(unavailable,list){
          const chat={id:'archive',title:'旧档标题',archivedAt:1000}
          const state={tasks:[],flows:{runs:[]},chats:[{...chat,...(unavailable?{receiptsUnavailable:true}:{})}]}
          const cite=entry=>document.querySelector('output').textContent=JSON.stringify(entry)
          flushSync(()=>root.render(<History state={state} show={noop} open={noop} chat={list?undefined:chat} cite={cite}/>))
        },
        render(scope,unavailable,projection){
          const citation={kind:'history',id:'archive',label:'旧档标题',version:'a'.repeat(64),time:1000,seq:17,scope}
          const projected=projection==='other-project' ? {...citation,scope:{workspaceId:'elsewhere'}} :
            projection==='other-version' ? {...citation,version:'b'.repeat(64)} : citation
          const state={
            sessions:[],flows:{runs:[]},workspaces:[{id:'project',name:'测试项目'}],
            chats:[{id:'archive',title:'旧档标题',archivedAt:1000,...(unavailable?{receiptsUnavailable:true}:{})}],
            tasks:projection==='none'?[]:[{id:'summary',citations:[projected]}]
          }
          // Update the same mounted preview. A new tab or a remount would hide stale content.
          flushSync(()=>root.render(<FrozenReply citation={citation} state={state} show={noop} open={noop} replace={noop}/>))
          return reads.map(r=>r.signal.aborted)
        },
        finish(i){
          const {citation,resolve}=reads[i]
          const lines=[{seq:17,role:'assistant',time:1000,text:'正文标记'}]
          const receipts=citation.scope?.seqs?[]:[{
            label:'R1',taskId:'task-receipt-1',workflow:'测试工作流',title:'验证节点',workspaceId:'project',
            attempt:2,status:'passed',summary:'核对标记'
          }]
          resolve({lines,receipts,time:1000,text:'raw'})
          return citation
        }
      }
    `},
    plugins:[{name:'offline-history',setup(builder){
      builder.onResolve({filter:/^(?:\.\/(?:api|markdown)\.js|@deepseek-ai\/dsh-client-ui-primitives\/client)$/},
        args=>({namespace:'fixture',path:args.path}))
      builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        export const call=(...args)=>window.read(...args)
        export const useSaved=(_,initial)=>[initial,()=>{}]
        export const SourceMarkdown=({text})=>text
        export const StateDot=()=>null, IconLinkOutlineRegular=StateDot, Tooltip=StateDot
      `}))
    }}],
  })
  return result.outputFiles[0].text
}

type Projection = 'same' | 'none' | 'other-project' | 'other-version'
type Scope = Citation['scope']
type Preview = {
  history:(unavailable:boolean,list:boolean)=>void
  render:(scope:Scope, unavailable:boolean, projection:Projection)=>boolean[]
  finish:(index:number)=>Citation
}
type PageWindow = Window & {fixture:Preview}

test('archived receipt visibility follows the current projection in an open preview',async t=>{
  const script=await fixture()
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  for (const scope of [undefined,{workflow:true},{seqs:[17]},{workspaceId:'project'},{workspaceId:'project',workflow:true}] as Scope[]) {
    await t.test(JSON.stringify(scope)??'full archive',async sub=>{
      const page=await browser.newPage({offline:true,serviceWorkers:'block'})
      sub.after(()=>page.close())
      page.setDefaultTimeout(3000)
      await page.setContent('<main></main>')
      await page.addScriptTag({content:script})
      const render=(unavailable:boolean,projection:Projection='none')=>
        page.evaluate(args=>(window as unknown as PageWindow).fixture.render(...args),
          [scope,unavailable,projection] as [Scope,boolean,Projection])
      const dialog=page.getByRole('dialog')
      const receipt=dialog.locator('[data-kun-receipt="R1"]')
      const finish=async (i:number)=>{
        const read=await page.evaluate(index=>(window as unknown as PageWindow).fixture.finish(index),i)
        assert.deepEqual(read.scope,scope)
        assert.equal(read.version,'a'.repeat(64))
        await dialog.getByText('正文标记').waitFor()
        if(scope?.seqs) assert.equal(await receipt.count(),0)
        else {
          const body=await receipt.innerText()
          assert.match(body,/回执 R1 · 第 2 次 · 已通过/)
          assert.doesNotMatch(body,/任务 ID|task-receipt-1/)
          assert.match(body,/核对标记/)
        }
      }
      const revoked=async ()=>{
        assert.doesNotMatch(await page.locator('main').textContent()??'',/正文标记|旧档标题|核对标记|task-receipt-1|测试工作流|回执 R1/)
        assert.equal(await dialog.getByRole('alert').count(),1)
        assert.ok(await dialog.getByRole('button',{name:'打开原会话'}).isDisabled())
      }
      const initial=scope?.workspaceId?'same':'none'
      assert.deepEqual(await render(false,initial),[false])
      await finish(0)
      if(scope?.seqs){
        assert.deepEqual(await render(true),[false])
        assert.match(await dialog.innerText(),/正文标记/)
        assert.equal(await receipt.count(),0)
        return
      }
      if(scope?.workspaceId){
        // The missing receipt may belong to a different project.
        assert.deepEqual(await render(true,'same'),[false])
        assert.match(await receipt.innerText(),/测试工作流 · 验证节点/)
        // A project pin needs the same version in the same project, even
        // while the archive itself remains visible.
        for(const projection of ['none','other-project','other-version'] as const){
          assert.deepEqual(await render(false,projection),[true])
          await revoked()
        }
      }else{
        const reads=await render(true)
        await revoked()
        assert.deepEqual(reads,[true])
      }
      assert.deepEqual(await render(false,initial),[true,false])
      assert.doesNotMatch(await dialog.innerText(),/正文标记|task-receipt-1/)
      // Revoke while the fresh read is pending. The transport deliberately
      // completes even after cancellation. Only a subsequent read may render.
      assert.deepEqual(await render(true),[true,true])
      await page.evaluate(()=>(window as unknown as PageWindow).fixture.finish(1))
      await revoked()
      assert.deepEqual(await render(false,initial),[true,true,false])
      assert.doesNotMatch(await dialog.innerText(),/正文标记|task-receipt-1/)
      await finish(2)
    })
  }
  await t.test('history still permits selected messages but not the whole archive',async sub=>{
    const page=await browser.newPage({offline:true,serviceWorkers:'block'})
    sub.after(()=>page.close())
    page.setDefaultTimeout(3000)
    await page.setContent('<main></main><output></output>')
    await page.addScriptTag({content:script})
    const render=(unavailable:boolean,list=false)=>page.evaluate(({unavailable,list})=>
      (window as unknown as PageWindow).fixture.history(unavailable,list),{unavailable,list})
    const dialog=page.getByRole('dialog')
    const button=(name:string)=>dialog.getByRole('button',{name,exact:true})
    await render(false)
    const select=dialog.getByRole('checkbox',{name:'选择消息 #17'})
    await select.waitFor()
    const all=button('引用整段对话')
    assert.ok(await all.isEnabled())
    await render(true)
    assert.ok(await all.isDisabled())
    assert.match(await dialog.getByRole('status').innerText(),/可勾选消息/)
    await select.check()
    await button('引用所选 1 条消息').click()
    const selection=JSON.parse(await page.locator('output').textContent()??'')
    assert.equal(selection.id,'archive')
    assert.deepEqual(selection.scope,{seqs:[17]})
    await button('取消选择').click()
    assert.ok(await all.isDisabled())
    await render(false)
    assert.ok(await all.isEnabled())
    await render(true,true)
    assert.equal(await button('引用').count(),0)
    assert.equal(await button('选择消息').count(),1)
    assert.equal(await dialog.locator('[draggable=true]').count(),0)
    await render(false,true)
    assert.equal(await button('引用').count(),1)
    assert.equal(await dialog.locator('[draggable=true]').count(),1)
  })
})
