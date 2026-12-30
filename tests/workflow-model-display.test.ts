import assert from 'node:assert/strict'
import test from 'node:test'
import React,{createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {WorkflowTrajectory} from '../src/workflow/WorkflowEditor.js'
import {emptyWorkflow,newWorkflowNode,type WorkflowAttempt,type WorkflowRun} from '../src/workflow/model.js'
import type {Task} from '../src/shared/protocol.js'

// The tsx Node loader uses the classic JSX transform in this test process.
test.before(()=>{Object.assign(globalThis,{React})})
test.after(()=>{Reflect.deleteProperty(globalThis,'React')})

const a={provider:'alpha',model:'first',reasoningEffort:'low'}
const b={provider:'beta',model:'second',reasoningEffort:'high'}
const c={provider:'gamma',model:'third',reasoningEffort:'max'}
const sessionId='accepted'
const attempt:WorkflowAttempt={id:'one',nodeId:'x',sessionId,status:'passed',number:1,startedAt:'2026-01-02'}
const task:Task={id:attempt.id,nodeId:'x',sessionId,chatId:'kun',kind:'workflow',status:'completed',createdAt:100,
  title:'x',model:b,modelCalls:[{seq:7,time:300,route:c}]}
function render(attempts:WorkflowAttempt[],tasks:Task[]=[],model:typeof a | null=a) {
  const workflow={...emptyWorkflow('g','title','p'),nodes:[{...newWorkflowNode('x',0,0,'p'),model:model??undefined}]}
  const run:WorkflowRun={id:'run',workflowId:'g',workflow,status:'running',attempts,confirmations:[],assignments:{x:{model:c}}}
  return renderToStaticMarkup(createElement(WorkflowTrajectory,{workflow,run,tasks,onOpenSession:()=>{}}))
}

test('trajectory separates the version baseline, this attempt and the real model call',()=>{
  const html=render([{...attempt,assignment:{model:b}}],[task])
  assert.match(html,/基准.*alpha.*first.*low.*本次.*beta.*second.*high.*原生调用.*gamma.*third.*max/)
  assert.doesNotMatch(html,/<select/)
})

test('trajectory never attributes a later assignment or inaccessible call to an earlier attempt',()=>{
  const html=render([{...attempt,status:'blocked',assignment:{model:b,modelIssue:'等待核实'},
    result:{modelBlocked:true,summary:'等待核实'}}],[{...task,sessionId:'other'}])
  assert.doesNotMatch(html,/gamma|原生调用/)
  assert.equal(html.split('等待核实').length,2)
})

test('when the planned and actual routes coincide the model name only appears once',()=>{
  const html=render([{...attempt,assignment:{model:a}}],[{...task,model:a,modelCalls:[{seq:7,time:300,route:a}]}])
  assert.match(html,/基准.*原生调用/)
  assert.equal(html.split('first').length,2)
})

test('no route leaves no empty labels, while a blocked unresolved choice stays distinct from a call',()=>{
  assert.doesNotMatch(render([attempt],[],null),/kun-flow-models|原生调用|本次安排/)
  const html=render([{...attempt,status:'blocked',assignment:{modelRequest:{model:'requested'},modelIssue:'无法核实档位'}}],[],null)
  assert.match(html,/本次安排.*requested.*无法核实档位/)
  assert.doesNotMatch(html,/模型基准|原生调用/)
})
