import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('a native catalog must disclose the selected session before Kun opens it',async t=>{
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true})
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  page.setDefaultTimeout(3500)
  await page.setContent('<div id="app"></div>')
  const bundle=await build({bundle:true,write:false,platform:'browser',jsx:'automatic',
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client'
      import { useEffect, useState } from 'react'
      import { useSessionEntry, availability } from './src/client/catalog.ts'
      let data={phase:'pending',byId:{}}
      const changes=new Set()
      const publish=(...ids)=>{
        data={phase:'ready',byId:Object.fromEntries(ids.map(i=>[i,{retainedBy:{}}]))}
        for(const listener of changes) listener()
      }
      const stats=window.audit={opened:[],refreshes:[],releases:[]}
      const waiting=[]
      const sessions={
        list:{getSnapshot:()=>data,subscribe:fn=>{changes.add(fn);return ()=>changes.delete(fn)}},
        refresh:()=>new Promise((ok,no)=>{stats.refreshes.push(1);waiting.push({ok,no})})
      }
      function App() {
        const [id,select]=useState('A')
        const {ready,retry}=useSessionEntry(sessions,id)
        useEffect(()=>{
          if(!ready || availability(sessions,id)!=='ready')return
          stats.opened.push(id)
          publish(...Object.keys(data.byId))
          return ()=>stats.releases.push(id)
        },[id,ready])
        return <>
          <output>{ready?id:retry?'unresolved':'pending'}</output>
          {retry && <button onClick={retry}>retry</button>}
          <button onClick={()=>publish('other')}>baseline</button>
          <button onClick={()=>publish('B')}>B arrives</button>
          <button onClick={()=>publish('A','B')}>both</button>
          <button onClick={()=>select('B')}>switch</button>
          <button onClick={()=>select(undefined)}>leave</button>
          <button onClick={()=>waiting.shift().ok()}>finish</button>
          <button onClick={()=>waiting.shift().no()}>fail</button>
        </>
      }
      createRoot(document.querySelector('#app')).render(<App/>)
    `}})
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const click=(name:string)=>page.getByRole('button',{name,exact:true}).click()
  const observe=(text:string)=>page.getByText(text,{exact:true}).waitFor()
  const stats=()=>page.evaluate('window.audit') as Promise<{opened:string[],refreshes:number[],releases:string[]}>
  await observe('pending')
  assert.deepEqual((await stats()).opened,[])
  await click('finish')
  await observe('unresolved')
  await click('retry')
  await observe('pending')
  await click('finish')
  await observe('unresolved')
  await click('baseline')
  await click('baseline')
  await click('switch')
  await click('finish')
  await observe('pending')
  await click('fail')
  await observe('unresolved')
  assert.deepEqual(await stats(),{opened:[],refreshes:[1,1,1,1],releases:[]})
  await click('B arrives')
  await observe('B')
  await click('both')
  await click('both')
  assert.deepEqual((await stats()).opened,['B'])
  await click('baseline')
  await click('leave')
  await click('both')
  await click('finish')
  assert.deepEqual(await stats(),{opened:['B'],refreshes:[1,1,1,1,1],releases:['B']})
  assert.deepEqual(errors,[])
})
