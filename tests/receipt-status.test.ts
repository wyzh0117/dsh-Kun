import assert from 'node:assert/strict'
import test from 'node:test'
import { taskStatus, type Task, type KunState } from '../src/shared/protocol.js'
import { settlement } from '../src/host/workflows.js'
import { newWorkflowNode } from '../src/workflow/model.js'

const delivered: Task = {
  id:'sample', chatId:'chat', sessionId:'work', title:'提交测试文件', createdAt:1,
  kind:'workflow', workflowId:'flow', nodeId:'build', acceptedSeq:1, status:'completed',
  evidence:{ replySeq:3, reason:'completed', endSeq:4, files:[], exits:[] },
}
const state: Pick<KunState,'flows'> = {flows:{workflows:[], templates:[], runs:[]}}
function label(task:Task) {
  const outcome = settlement({...newWorkflowNode('build',0,0,'workspace'), expect:'file'},task)
  return taskStatus(task,{flows:{...state.flows,runs:[{
    workflowId:'flow', status:'running', confirmations:[], attempts:[{
      id:task.id, nodeId:'build', number:1, startedAt:'2030-01-01T12:00:00Z', ...outcome,
    }],
  }]}})
}
test('a workflow reply cannot substitute for the required deliverable', () => {
  assert.equal(label(delivered), '待核对')
  const evidence = {...delivered.evidence!, files:[{kind:'files' as const,path:'report.md',seq:2}]}
  assert.equal(label({...delivered,evidence}), '待核对')
  assert.equal(label({...delivered,evidence:{...evidence,filesChecked:['report.md'],fileIndexes:[0]}}), '已验证通过')
  assert.equal(label({...delivered,status:'cancelled'}),'已取消')
  assert.equal(label({...delivered,status:'failed'}),'验证失败')
})

test('reading a source or seeing a workspace snapshot is not a returned result', () => {
  const ordinary:Task = {...delivered, kind:'dispatch', workflowId:undefined, nodeId:undefined}
  function show(files:NonNullable<Task['evidence']>['files']) {
    return taskStatus({...ordinary,evidence:{files,exits:[]}},state)
  }
  assert.equal(show([{kind:'sources',path:'input.ts',seq:2}]), '待核对')
  assert.equal(show([{kind:'changes',path:'concurrent.ts',index:0,seq:3}]), '待核对')
  assert.equal(show([{kind:'changes',path:'index.ts',tool:'edit',seq:2}]), '已返回')
  assert.equal(show([{kind:'files',path:'report.md',seq:3}]), '已返回')
  assert.equal(taskStatus(ordinary,state),'已返回')
  assert.equal(taskStatus({...ordinary,unconfirmed:true},state),'待核对')
})

test('a single verified native command suffices, any reported verdict and requested files must agree', () => {
  const qa = { ...newWorkflowNode('qa',0,0,'workspace'), expect:'test' as const, requiredFiles:['a.html','result.md'] }
  const command = 'node check.mjs'
  const evidence = {...delivered.evidence!, filesChecked:['a.html','result.md'],
    exits:[{command, callId:'check',seq:2,code:0}], test:{command,verdict:'passed' as const}}
  const check = (patch:Partial<typeof delivered.evidence>) => settlement(qa,{...delivered,evidence:{...evidence,...patch}}).status
  assert.equal(check({}),'passed')
  assert.equal(check({filesChecked:['a.html','other.md']}),'finished')
  assert.equal(check({test:undefined}),'passed')
  assert.equal(check({exits:[]}), 'finished')
  assert.equal(check({exits:[{command:'pwd',callId:'else',seq:2,code:0}]}),'finished')
  const negative = [{command,callId:'check',seq:2,code:2}]
  assert.equal(check({exits:negative}), 'finished')
  assert.equal(check({exits:negative,test:undefined}), 'failed')
  assert.equal(check({exits:negative,test:{command,verdict:'failed'},filesChecked:[]}), 'failed')
  assert.equal(settlement({...qa,testCommand:'node pinned.mjs'}, {...delivered,evidence}).status, 'finished')
})
