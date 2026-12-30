import assert from 'node:assert/strict'
import { test } from 'node:test'
import { settlement, resolveHandoff } from '../src/host/workflows.js'
import type { Task } from '../src/shared/protocol.js'
import { emptyWorkflow, newWorkflowNode, newWorkflowEdge, type WorkflowDefinition, type WorkflowNode } from '../src/workflow/model.js'

const roles={wid:'sandbox',A:'requirements',B:'implementation',C:'tester'}
const {assertParallelDraft}: {assertParallelDraft:(g:WorkflowDefinition,r:typeof roles)=>void} =
  await import(new URL('./parallel-brief.mjs',import.meta.url).href)
const files=['requirements.md','board.html']
const command='node test-board.mjs'
function fixture(){
  const graph=emptyWorkflow('flow','Example',roles.wid)
  const node=(id:string,recipient:string|undefined,expect:WorkflowNode['expect']):WorkflowNode=>({
    ...newWorkflowNode(id,0,0,roles.wid),prompt:'Task '+id,title:id,expect,
    target:recipient?{kind:'existing',sessionId:recipient}:{kind:'new'},
  })
  const a=node('one',roles.A,'file'), b=node('two',roles.B,'file')
  const c=node('join',roles.C,'test'), review=node('end',undefined,'review')
  a.requiredFiles=[files[0]]
  b.requiredFiles=[files[1]]
  c.testCommand=command
  review.delivery=true
  const qa=newWorkflowEdge('qa',a.id,c.id), qb=newWorkflowEdge('qb',b.id,c.id)
  qa.transfer=['files']
  qb.transfer=['files']
  const final=newWorkflowEdge('gate',c.id,review.id)
  final.transfer=[]
  graph.nodes=[b,c,review,a]
  graph.edges=[qb,final,qa]
  return {graph,a,b,c,review,qa,qb,final}
}

function receipt(paths:string[],code=0):Task {
  return {id:'receipt',sessionId:roles.C,workspaceId:roles.wid,chatId:'chat',kind:'workflow',
    title:'task',status:'completed',acceptedSeq:1,createdAt:1,evidence:{
      replySeq:8,endSeq:9,reason:'completed',filesChecked:paths,fileIndexes:paths.map((_,i)=>i),
      files:paths.map(path=>({kind:'files',path,seq:6})),exits:[{code,seq:5,command,callId:'command'}],
    }}
}

test('parallel producers need named files independently of additional reply or change checks',()=>{
  for(const kind of ['file','changes','reply'] as const){
    const {graph,a,b}=fixture()
    a.expect=b.expect=kind
    assertParallelDraft(graph,roles)
    const task=receipt([files[0],'other.txt'])
    if(kind==='changes') {
      assert.equal(settlement(a,task).status,'finished')
      task.evidence!.files.push({kind:'changes',path:files[0],tool:'write',seq:2})
    }
    if(kind==='reply') {
      delete task.evidence!.replySeq
      assert.equal(settlement(a,task).status,'finished')
      task.evidence!.replySeq=8
    }
    const result=settlement(a,task)
    assert.equal(result.status,'passed')
    assert.deepEqual(resolveHandoff([task],result.result!.references!,['files']).map(item=>item.file?.path),[files[0]])
    task.evidence!.filesChecked=['other.txt']
    assert.equal(settlement(a,task).status,'finished')
    a.requiredFiles=[]
    assert.throws(()=>assertParallelDraft(graph,roles),assert.AssertionError)
  }
})

test('re-presenting the two files needs an actual downstream consumer',()=>{
  const {graph,c,final,a,b}=fixture()
  a.expect=b.expect='changes'
  c.requiredFiles=[...files].reverse()
  assert.throws(()=>assertParallelDraft(graph,roles),/重交/)
  final.transfer=['reply']
  assert.throws(()=>assertParallelDraft(graph,roles),/重交/)
  final.transfer=['files','reply']
  assertParallelDraft(graph,roles)
  final.transfer=['files']
  assertParallelDraft(graph,roles)
  assert.equal(settlement(c,receipt([])).status,'finished')
  assert.equal(settlement(c,receipt([files[1]])).status,'finished')
  assert.equal(settlement(c,receipt(files,1)).status,'failed')
  const task=receipt([...files,'other.txt'])
  const result=settlement(c,task)
  assert.equal(result.status,'passed')
  assert.deepEqual(resolveHandoff([task],result.result!.references!,final.transfer).map(item=>item.file?.path),files)
})

test('review may follow successful tests with only ordering or reply, including redundant ordering edges',()=>{
  const {graph,review,final,a,b}=fixture()
  for(const producer of [a,b]){
    graph.edges.push({...newWorkflowEdge(producer.id,producer.id,review.id),transfer:[]})
    assertParallelDraft(graph,roles)
    final.transfer=['reply']
  }
  graph.edges.at(-1)!.transfer=['files']
  assert.throws(()=>assertParallelDraft(graph,roles),assert.AssertionError)
})

test('parallel draft rejects changed scope, broadened transfers, bypasses and report exemptions',()=>{
  const invalid:((f:ReturnType<typeof fixture>)=>void)[]=[
    f=>f.c.target=f.a.target, f=>f.review.target=f.b.target, f=>f.a.workspaceId='other',
    f=>f.b.requiredFiles=[files[0]], f=>f.b.requiredFiles=files, f=>f.c.testCommand='other',
    f=>f.qa.transfer=['files','reply'], f=>f.qb.transfer=[], f=>f.qa.condition='failure',
    f=>f.final.condition='failure', f=>f.final.transfer=['files'], f=>f.final.transfer=['changes'],
    f=>f.graph.edges.splice(1,1), f=>f.c.delivery=true, f=>f.qa.to=f.b.id,
    f=>{f.c.requiredFiles=[files[0]]; f.final.transfer=['files']},
    f=>{f.c.requiredFiles=files; f.final.transfer=['files']; f.c.reportFiles=[files[1]]},
  ]
  for(const change of invalid){
    const f=fixture()
    change(f)
    assert.throws(()=>assertParallelDraft(f.graph,roles),assert.AssertionError,String(change))
  }
})

test('only the review conclusion is delivered, without a separate required artifact',()=>{
  const {graph,review}=fixture()
  review.prompt='只输出审查结论。'
  review.requiredFiles=[]
  assertParallelDraft(graph,roles)
  review.requiredFiles=['extra.md']
  assert.throws(()=>assertParallelDraft(graph,roles),/只交付审查结论/)
  review.prompt='除审查结论外另写并交付 extra.md。'
  assert.throws(()=>assertParallelDraft(graph,roles),/只交付审查结论/)
  review.requiredFiles=['review.md']
  review.prompt='独立核对两份文件，仅将审查结论写入 review.md。'
  assertParallelDraft(graph,roles)
  review.requiredFiles.push('extra.md')
  assert.throws(()=>assertParallelDraft(graph,roles),/只交付审查结论/)
})

test('only explicit reliance on test observations requires the tester reply',()=>{
  const {graph,review,final,c}=fixture()
  for(const prompt of [
    '测试通过后，独立核对项目中的两份文件，只交付审查结论。',
    '不依赖上游测试结果，独立审查已通过测试的工作成果。',
    '无需结合上游测试结果，自行重测后分析测试结果。',
  ]){
    review.prompt=prompt
    assertParallelDraft(graph,roles)
  }
  for(const prompt of [
    '独立审查，并结合上游测试结果给出判断。',
    '请根据 C 提供的测试结论复核实现。',
    '审查 requirements.md、board.html 及测试结果。',
  ]){
    review.prompt=prompt
    final.transfer=[]
    assert.throws(()=>assertParallelDraft(graph,roles),/交接测试回复/)
    final.transfer=['reply']
    assertParallelDraft(graph,roles)
  }
  c.requiredFiles=files
  final.transfer=['files']
  assert.throws(()=>assertParallelDraft(graph,roles),/交接测试回复/)
  final.transfer=['files','reply']
  assertParallelDraft(graph,roles)
})
