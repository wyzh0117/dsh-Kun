import assert from 'node:assert/strict'
import test from 'node:test'
import { hasChatContent, previousChat, previousChats } from '../src/shared/summary.js'
import { summaryReferences } from '../src/host/references.js'
import type { Catalog } from '../src/host/directory.js'
import type { Chat, Task } from '../src/shared/protocol.js'

const chats:Chat[]=['old','recent','emptied','active'].map((id,i)=>({id,createdAt:i,title:'同名',...(i<3 && {archivedAt:10+i})}))
const tasks:Task[]=chats.map(({id})=>({id,sessionId:id,chatId:id,kind:'chat',status:'completed',createdAt:0,
  title:'用户写的任何内容都不成为程序路由条件',acceptedSeq:2}))
tasks[2].evidence={files:[],exits:[],reason:'removed-before-start'}

test('summary invitation uses actual native admissions in archived conversations only',()=>{
  assert.equal(previousChat(chats,tasks)?.id,'recent')
  assert.deepEqual(previousChats(chats,tasks).map(c=>c.id),['recent','old'])
  assert.equal(hasChatContent({...tasks[1],acceptedSeq:undefined}),false)
  assert.equal(hasChatContent({...tasks[1],kind:'dispatch'}),false)
  assert.equal(hasChatContent({...tasks[1],cleared:true}),true)
})
test('structured scopes reject unavailable projects and invalid history ranges before reading messages',async()=>{
  const catalog={db:{read:()=>({chats,tasks})}} as unknown as Catalog
  const directory={workspaces:[],sessions:[]}
  await assert.rejects(summaryReferences(catalog,directory,{count:-1}),/范围/)
  await assert.rejects(summaryReferences(catalog,directory,{workspaceId:'missing'}),/不可访问/)
})
