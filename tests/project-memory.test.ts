import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sharedMemoryProjects } from '../src/host/project-memory.js'
import { MemoryStore } from '../src/memory/store.js'
import { recallMemory } from '../src/memory/recall.js'
import type { Catalog } from '../src/host/directory.js'
import type { Directory } from '../src/shared/protocol.js'

test('only mutually registered visible worktrees share conventions, with no write-through',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'kun-worktrees-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const paths=['main','同名 branch','other','main/folder'].map(s=>join(root,s))
  const [main,worktree,other,subdir]=paths
  const git=(...args:string[])=>execFileSync('git',args,{
    cwd:root,env:{PATH:process.env.PATH,HOME:root,GIT_CONFIG_NOSYSTEM:'1'},stdio:'pipe',
  })
  git('init','--quiet',main)
  git('-C',main,'-c','user.name=Synthetic','-c','user.email=test@example.invalid','commit','--quiet','--allow-empty','-m','initial')
  git('-C',main,'worktree','add','--quiet','--detach',worktree)
  git('init','--quiet',other)
  mkdirSync(subdir)
  for(const project of [main,other]) git('-C',project,'remote','add','origin','https://example.invalid/same')
  const directory={sessions:[],workspaces:paths.map((path,index)=>({id:String(index),path,title:'同名'}))} as unknown as Directory
  let visible=directory.workspaces
  const catalog={signal:new AbortController().signal,list:async()=>({...directory,workspaces:visible}),
    currentWorkspace:(id:string)=>visible.find(w=>w.id===id)} as unknown as Catalog
  const lookup=(id:string)=>sharedMemoryProjects(catalog,directory,id)
  assert.deepEqual(await lookup('0'),['1'])
  const peers=await lookup('1')
  assert.deepEqual(peers,['0'])
  assert.deepEqual(await lookup('2'),[])
  assert.deepEqual(await lookup('3'),[])
  const copy={...directory.workspaces[0],id:'same-root'}
  directory.workspaces.push(copy)
  assert.deepEqual(await lookup('0'),['1'])
  directory.workspaces.pop()
  directory.workspaces[0].paths=[other,main]
  assert.deepEqual(await lookup('0'),['1'])
  assert.deepEqual(await lookup('2'),[])
  const store=new MemoryStore(root)
  t.after(()=>store.close())
  for (const workspaceId of ['0','2']) store.save({scope:{kind:'workspace',workspaceId},title:'Release',condition:'',body:'Release '+workspaceId},{kind:'manual'})
  const query={query:'Release',tokenBudget:1200,workspaceId:'1'}
  assert.equal(recallMemory(store,query).fragments.length,0)
  const selected=recallMemory(store,{...query,sharedWorkspaceIds:peers}).fragments
  assert.deepEqual(selected.map(f=>f.body),['Release 0'])
  assert.deepEqual(selected[0].scope,{kind:'workspace',workspaceId:'0'})
  assert.equal(store.candidates('1').length,0)
  visible=visible.filter(w=>w.id!=='0')
  assert.deepEqual(await lookup('1'),[])
  await assert.rejects(lookup('0'),/项目已改变/)
})
