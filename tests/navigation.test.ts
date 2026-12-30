import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPlaces, type Place } from '../src/client/places.js'

test('a menu opened before the Kun header utilities mount gains actions without a second opening',()=>{
  const actions:string[]=[]
  const places=createPlaces()
  const seat=(id:string,label=id):Place=>({
    id,tails:new Map(),tools:null,dock:null,canvas:null,activity:null,environment:null,
    openNotice:()=>{},
    navigate:name=>actions.push(label+' '+name),
  })
  const {menu}=places
  assert.equal(menu.target,'sessionHeader')
  const ordinary={sessionId:'ordinary'}
  const incoming={sessionId:'incoming'}
  places.set(seat('old'))
  const original=menu.resolve({sessionId:'old'})
  // Like DSH's menu registry, capture one provider and observe it for
  // the entire open occurrence. The ordinary Session is a negative control.
  let entries=menu.resolve(incoming)
  let refreshes=0
  const [state]=menu.observe()
  const detach=state.subscribe(()=>{
    entries=menu.resolve(incoming)
    assert.deepEqual(menu.resolve(ordinary),[])
    refreshes++
  })
  assert.equal(entries.length,0)
  places.reset('old')
  places.set(seat('incoming'))
  assert.equal(state.getSnapshot(),'incoming')
  assert.deepEqual(entries.map(e=>e.label),['历史对话','自动化任务','信息源'])
  assert.equal(refreshes,2)
  places.reset('old')
  places.set(seat('incoming','fresh'))
  assert.equal(refreshes,2)
  original[0].run()
  for(const entry of entries) entry.run()
  assert.deepEqual(actions,['fresh history','fresh automation','fresh sources'])
  const stale=entries[0]
  places.reset('incoming')
  assert.equal(entries.length,0)
  stale.run()
  assert.equal(actions.length,3)
  detach()
  places.set(seat('next'))
  assert.equal(refreshes,3)
  assert.deepEqual(menu.resolve(ordinary),[])
})

test('notice navigation transfers only the identity once to the current Kun view',()=>{
  const places=createPlaces()
  const opened:unknown[]=[]
  const seat:Place={id:'current',tails:new Map(),tools:null,dock:null,canvas:null,activity:null,environment:null,
    openNotice:item=>opened.push(item),navigate:()=>{}}
  assert.equal(places.openNotice('current',{key:'first',label:'title',taskId:'a',at:1}),false)
  places.set(seat)
  places.set(seat)
  assert.deepEqual(opened,[{taskId:'a',runId:undefined}])
  assert.equal(places.openNotice('current',{key:'second',label:'title',runId:'b',at:2}),true)
  assert.deepEqual(opened.at(-1),{taskId:undefined,runId:'b'})
})
