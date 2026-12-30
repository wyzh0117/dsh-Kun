import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { globalScope, type MemoryScope } from '../src/memory/contract.js'
import { handleMemoryRequest } from '../src/memory/host.js'
import { MemoryStore } from '../src/memory/store.js'
import { modelJSON } from '../src/host/agent.js'
import type { Catalog } from '../src/host/directory.js'

const project=(workspaceId:string):MemoryScope=>({kind:'workspace',workspaceId})
const text={title:'草稿',condition:'',body:'运行 npm test'}

test('a pending rewrite checks both workspaces, origin and version, including a move to global',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kun-preview-'))
  const store=new MemoryStore(dir)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const saved=store.save({...text,scope:project('a')},{kind:'manual'})
  const target={id:saved.receipt.id,version:1,scope:project('a')}
  const input={action:'rewrite',instruction:'简化正文',draft:{...text,scope:project('b')},target}
  let ids=['a','b']
  const access={workspaceIds:ids,refresh:async()=>ids}
  const rewrite=async()=>text
  for(const id of ['a','b']) {
    ids=[id]
    await assert.rejects(handleMemoryRequest(store,input,access,rewrite),/不可访问/)
  }
  await assert.rejects(handleMemoryRequest(store,{...input,draft:{...text,scope:globalScope}},access,rewrite),/不可访问/)
  ids=['a','b']
  assert.deepEqual(await handleMemoryRequest(store,input,access,async request=>{
    assert.deepEqual(request,{text,instruction:input.instruction})
    return text
  }),{kind:'preview',text})
  await assert.rejects(handleMemoryRequest(store,input,access,async()=>{
    store.save({...text,scope:project('a'),body:'npm run test:all'},{kind:'manual'},target)
    return text
  }),/已被修改/)
  assert.equal(store.get(project('a'),target.id).record.body,'npm run test:all')
})

test('memory preview keeps the active conversation and project through request preparation and completion',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kun-preparation-'))
  const store=new MemoryStore(dir)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  for (const timing of ['prepare','during','chat','valid']) {
    let active='kun',allowed=true,calls=0
    const catalog={
      signal:new AbortController().signal,db:{read:()=>({active})},ensureChat:async()=>{},
      list:async()=>({workspaces:allowed?[{id:'a'}]:[],sessions:[]}),
      ctx:{agents:{get:()=>({model:{current:()=>({})}})},llm:{async prepareCall(){
        if(timing==='prepare') allowed=false
        return {async *stream() {
          calls++
          if(timing==='during') allowed=false
          if(timing==='chat') active='other'
          yield {type:'block-end',block:{type:'text',text:JSON.stringify(text)}}
          yield {type:'finish',reason:{kind:'stop'}}
        }}
      }}},
    } as unknown as Catalog
    const input={action:'rewrite',instruction:'修改',draft:{...text,scope:project('a')}}
    const access={workspaceIds:['a'],refresh:async()=>allowed?['a']:[]}
    const run=handleMemoryRequest(store,input,access,(request,verify)=>modelJSON(catalog,'kun','rewrite',request,undefined,undefined,
      current=>verify(current.workspaces.map(w=>w.id))))
    if(timing==='valid') assert.deepEqual(await run,{kind:'preview',text})
    else await assert.rejects(run,/不可访问|对话已变化/)
    assert.equal(calls,timing==='prepare'?0:1)
  }
})
