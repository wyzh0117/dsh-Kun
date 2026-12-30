import * as i18n from '../src/client/i18n.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { transformSync } from 'esbuild'
import * as jsx from 'react/jsx-runtime'
import * as labels from '../src/client/session-label.js'
import * as routing from '../src/shared/routing.js'
import * as protocol from '../src/shared/protocol.js'
import * as summary from '../src/shared/summary.js'
import * as reference from '../src/shared/self-reference.js'
import { encodeSessionReferenceUri } from '@deepseek-ai/dsh-session-reference/grammar'

const row={id:'session-abc',title:'OLD_TITLE',workspaceId:'A',running:false}
const visible={active:'kun',chats:[],sessions:[row],workspaces:[{id:'A',name:'OLD_PROJECT'}],
  tasks:[{id:'old',sessionId:row.id,kind:'dispatch',unconfirmed:true}],flows:{runs:[],workflows:[]}}
const scripts=['panel','composer'].map(name=>({name,code:transformSync(
  readFileSync(new URL('../src/client/'+name+'.tsx',import.meta.url),'utf8'),
  {loader:'tsx',jsx:'automatic',format:'cjs'}).code}))

// Keep hook state between snapshots. Capture JSX before executing effects
// to catch an invalid prompt even when cleanup would hide it a render later.
function fixture(kind:'again'|'self'|'kun') {
  const draft={bound:kind==='kun'?undefined:{...routing.address(row as protocol.SessionRow),persistent:true},citations:[]}
  const input={draft:kind==='self'?encodeSessionReferenceUri(row.id as Parameters<typeof encodeSessionReferenceUri>[0]):'continue',
    phase:'plain',draftRev:1,attachmentIds:kind==='self'?['attachment']:[],occurrences:[]}
  const writes:unknown[]=[]
  const calls:{action:string;payload:{message?:protocol.Send};signal?:AbortSignal;resolve:(value:unknown)=>void}[]=[]
  const facade={state:{getSnapshot:()=>input},focus(){},setDraft:(value:string)=>writes.push(value)}
  const ctx={get:()=>undefined,configForms:{get:()=>undefined},conversation:{input:{for:()=>facade},resolveDraftAttachments:()=>[]}}
  const modules:Record<string,unknown>={'./i18n.js':i18n,
    'react/jsx-runtime':jsx,'../shared/self-reference.js':reference,'../shared/protocol.js':protocol,
    '../shared/summary.js':summary,'../shared/routing.js':routing,
    './session-label.js':labels,'./document.js':{removeSelf:()=>writes.push('remove')},
    './api.js':{
      call:(action:string,payload:object,signal:AbortSignal)=>new Promise(resolve=>calls.push({action,payload,signal,resolve})),
      useSaved:(id:string,fallback:unknown)=>[id.endsWith('/draft')?draft:fallback,(v:unknown)=>writes.push(v)],
    },
  }
  let cursor=0
  const values:unknown[]=[],effects:(()=>void)[]=[],cleanups:(void|(()=>void))[]=[]
  modules.react={
    useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),
    useRef:(v:unknown)=>values[cursor++]??={current:v},
    useState:(v:unknown)=>{
      const n=cursor++
      if(!(n in values)) values[n]=v
      return [values[n],(next:unknown)=>{values[n]=next}]
    },
    useEffect:(fn:()=>void|(()=>void),deps:unknown[])=>{
      const n=cursor++,previous=values[n] as unknown[]|undefined
      if(!previous || deps.some((d,i)=>d!==previous[i])) effects.push(()=>{
        const cleanup=cleanups[n]
        if(cleanup) cleanup()
        cleanups[n]=fn()
        values[n]=deps
      })
    },
  }
  for(const {name,code} of scripts) {
    const module={exports:{}}
    new Function('module','require',code)(module,(id:string)=>modules[id]??{})
    modules['./'+name+'.js']=module.exports
  }
  const {useComposer}=modules['./composer.js'] as {useComposer:(...args:unknown[])=>{
    dock:unknown;handlers:{onKeyDownCapture:(event:object)=>void}}}
  function render(state:object) {
    cursor=0
    const {handlers,dock}=useComposer(ctx,{binding:{}},state,()=>{})
    const buttons=new Map<string,()=>void>()
    let group=''
    const text=JSON.stringify(dock,(_key,v)=>{
      if(v?.role==='group') group=JSON.stringify(v)
      if(v?.onClick) buttons.set(v.children,v.onClick)
      return v
    })
    for(const run of effects.splice(0)) run()
    return {text,group,buttons,enter:()=>handlers.onKeyDownCapture({key:'Enter',preventDefault(){},stopPropagation(){},
      target:{closest:(selector:string)=>selector==='[data-composer-input]'}})}
  }
  return {render,writes,calls}
}

for(const kind of ['self','again'] as const) {
  test(kind+' derives live recipient names and discards stale actions without editing the draft',()=>{
    for(const lost of [{sessions:[]},{workspaces:[]},{sessions:[{...row,workspaceId:'B'}]}]) {
      const {render,writes,calls}=fixture(kind)
      render(visible).enter()
      const before=render(visible)
      assert.match(before.group,/OLD_PROJECT.*OLD_TITLE/)
      assert.match(before.group,kind==='self'?/改引具体回复/:/确认另发新任务/)
      const rename=render({...visible,sessions:[{...row,title:'renamed'}],workspaces:[{id:'A',name:'changed'}]})
      assert.match(rename.group,/changed.*renamed/)
      assert.doesNotMatch(rename.text,/OLD_PROJECT|OLD_TITLE/)
      const denied=render({...visible,...lost})
      assert.doesNotMatch(denied.text,/OLD_PROJECT|OLD_TITLE|改引具体回复|移除会话引用|核对原回执|确认另发新任务/)
      assert.equal(denied.group,'')
      assert.equal(render(visible).group,'')
      assert.deepEqual(writes,[])
      assert.deepEqual(calls,[])
    }
  })
}

test('revocation during self correction discards a late reply and keeps attachments and native text',async()=>{
  const {render,writes,calls}=fixture('self')
  render(visible).enter()
  render(visible).buttons.get('改引具体回复')!()
  assert.equal(calls[0].action,'freeze-reference')
  render({...visible,sessions:[]})
  assert.ok(calls[0].signal?.aborted)
  calls[0].resolve({kind:'session',id:row.id,version:'late'})
  await Promise.resolve()
  assert.deepEqual(writes,[])
  assert.equal(render(visible).group,'')
})

test('a valid confirmation preserves the exact target and prior receipt IDs',()=>{
  const {render,calls}=fixture('again')
  render(visible).enter()
  render(visible).buttons.get('确认另发新任务')!()
  assert.equal(calls.length,1)
  assert.equal(calls[0].action,'send')
  assert.deepEqual(calls[0].payload.message?.target,{sessionId:row.id,workspaceId:'A'})
  assert.deepEqual(calls[0].payload.message?.confirmedReceipts,['old'])
})

test('an unbound Kun confirmation belongs only to its active chat',()=>{
  const {render}=fixture('kun')
  const current={...visible,tasks:[{id:'old',sessionId:'kun',kind:'chat',unconfirmed:true}]}
  render(current).enter()
  assert.match(render(current).group,/当前 Kun 对话/)
  assert.equal(render({...current,active:'other'}).group,'')
  assert.equal(render(current).group,'')
})
