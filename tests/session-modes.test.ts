import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionModes } from '../src/client/modes.js'

const presets = [{id:'ptc',isDefault:true},{id:'chat',isDefault:false}]

test('modern preset visibility is independent of code view while the form is loading or unavailable',()=>{
  for (const status of ['loading','unavailable']) {
    for (const fields of [{legacyEnabled:false},{legacyIds:[]},{unavailable:{}}]) {
      const {modern,choices} = sessionModes({presets,...fields},{status},false)
      assert.equal(modern,true)
      assert.deepEqual(choices,[presets[0]])
    }
  }
})

test('new mode picker keeps default Chat and custom names, previous hosts keep the code view switch',()=>{
  for (const row of [{id:'chat',isDefault:true},{id:'chat',name:'Custom mode',isDefault:false}]) {
    assert.deepEqual(sessionModes({presets:[row]},{status:'ready'}).choices,[row])
  }
  assert.deepEqual(sessionModes({presets},{status:'unavailable'},false).choices,[presets[1]])
  assert.deepEqual(sessionModes({presets},{status:'unavailable'},true).choices,presets)
})
