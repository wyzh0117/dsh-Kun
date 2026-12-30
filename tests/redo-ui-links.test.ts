import assert from 'node:assert/strict'
import {test} from 'node:test'
import {deliveryLinks} from '../src/client/deliveries.js'
import type {Snapshot,Task} from '../src/shared/protocol.js'

const task=(id:string,kind:Task['kind'],turn:number):Task=>({
  id,kind,chatId:'chat',sessionId:kind==='chat'?'chat':'ordinary',title:'同名记录',
  createdAt:turn,workspaceId:'home',status:'completed',turn,
  evidence:{replySeq:turn*10,replyTurn:turn,files:[],exits:[]},
})
function directory(){
  const first=task('a','chat',1), second=task('b','chat',2)
  const job=task('worker','dispatch',7), other=task('later','dispatch',8)
  job.originId=first.id
  other.originId=second.id
  job.evidence!.files=[
    {kind:'files',path:'/project/notes.md',seq:62,digest:'old'},
    {kind:'files',path:'binary.bin',seq:62},
    {kind:'sources',path:'source.txt',seq:63},
  ]
  other.evidence!.files=[{kind:'files',path:'notes.md',seq:72,digest:'new'}]
  const state={tasks:[first,second,job,other],flows:{runs:[]},workspaces:[{id:'home',path:'/project'}]} as unknown as Snapshot
  return {state,job}
}

test('Kun links use their originating turn or history seq and preserve native path semantics elsewhere',()=>{
  const {state}=directory()
  const first=deliveryLinks(state,'chat',1)
  assert.equal(first('./notes.md')?.[0].file.digest,'old')
  assert.equal(deliveryLinks(state,'chat',2)('/project/notes.md')?.[0].file.digest,'new')
  assert.equal(deliveryLinks(state,'chat',undefined,10)('notes.md')?.[0].file.digest,'old')
  assert.equal(first('/different/notes.md'),undefined)
  assert.equal(first('source.txt'),undefined)
  assert.equal(deliveryLinks(state,'ordinary',1)('notes.md'),undefined)
})

test('one native presentation can have multiple files, including after withdrawal',()=>{
  const {state,job}=directory()
  const open=deliveryLinks(state,'chat',2)
  assert.equal(open('/kun-delivery/worker/62')?.length,2)
  assert.equal(open('kun-delivery:worker/62?path=%2Fproject%2Fnotes.md')?.[0].file.digest,'old')
  assert.deepEqual(open('/kun-delivery/worker/62?path=elsewhere'),[])
  job.unavailable=true
  assert.deepEqual(open('/kun-delivery/worker/62'),[])
  assert.deepEqual(open('/kun-delivery/worker/unknown'),[])
})

test('a supplemental reply cannot change a pinned version',()=>{
  const {state,job}=directory()
  job.priorResults=[{turn:5,evidence:{replySeq:51,exits:[],files:[{kind:'files',path:'notes.md',seq:50,digest:'earlier'}]}}]
  assert.equal(deliveryLinks(state,'chat',1)('notes.md')?.length,2)
  assert.equal(deliveryLinks(state,'chat',1,undefined,job,51)('notes.md')?.[0].file.digest,'earlier')
  assert.equal(deliveryLinks(state,'chat',1,undefined,job,70)('notes.md')?.[0].file.digest,'old')
})
