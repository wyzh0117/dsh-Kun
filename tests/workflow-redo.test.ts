import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyWorkflowAction, emptyWorkflow, latestAttempt, newWorkflowEdge, newWorkflowNode, newWorkflowRun,
  readyDependencies, staleWorkflowHandoffs, validateWorkflow, workflowOutcome,
  type WorkflowAttempt, type WorkflowDefinition, type WorkflowState,
} from '../src/workflow/model.js'
import { authorWorkflow } from '../src/workflow/author.js'

const directory={workspaces:[{id:'w',name:'Work'}],sessions:[{id:'a',workspaceId:'w',title:'One'}]}
const node=(id:string)=>({...newWorkflowNode(id,0,0,'w'),title:id,prompt:'Execute '+id})
const graph=(id='g'):WorkflowDefinition=>({...emptyWorkflow(id,id,'w'),nodes:[node('a'),node('b')]})
const state=(...workflows:WorkflowDefinition[]):WorkflowState=>({workflows,templates:[],runs:[]})
const done=(nodeId:string,id=nodeId):WorkflowAttempt=>({id,nodeId,status:'passed',number:1,startedAt:'2026-01-01'})
const start=(s:WorkflowState,version?:number)=>applyWorkflowAction(s,{
  type:'start',workflowId:'g',base:JSON.stringify(s.workflows[0]),version,
},directory)

test('creation and drag can leave incomplete nodes, but launch requires actionable instructions',()=>{
  const root=graph()
  root.nodes[0].prompt=''
  validateWorkflow(root)
  assert.throws(()=>start(state(root)),/补充任务要求/)
  assert.throws(()=>start(state(emptyWorkflow('g','g',null))),/添加一项任务/)
})

test('concurrent writes require an actual ordering, including alternative paths and subflows',()=>{
  const root=graph()
  for (const n of root.nodes) n.writeFiles=['total.csv']
  assert.throws(()=>validateWorkflow(root),/total.csv/)
  root.edges=[newWorkflowEdge('order','a','b')]
  validateWorkflow(root)
  root.nodes.push(node('c'))
  root.edges=[...root.edges.map(e=>({...e,condition:'any' as const})),{...newWorkflowEdge('alt','c','b'),condition:'any'}]
  assert.throws(()=>validateWorkflow(root),/total.csv/)
  root.nodes[1].workspaceId='another'
  validateWorkflow(root)
  const child={...emptyWorkflow('sub','sub','w'),nodes:[{...node('leaf'),writeFiles:['total.csv']}]}
  root.nodes[2].target={kind:'subflow',workflow:child}
  assert.throws(()=>validateWorkflow(root),/total.csv/)
})

test('independent starts freeze versions, inputs, explicit material replacements and the original run',()=>{
  const g=graph()
  g.nodes[0].materials=[{kind:'path',workspaceId:'w',path:'fixed.txt'}]
  const first=applyWorkflowAction(state(g),{type:'start',workflowId:'g',base:JSON.stringify(g),
    inputs:{a:'Only once'},materials:{a:[{kind:'upload',taskId:'u',index:0}]}},directory)
  first.runs[0].attempts.push(done('a'))
  const edit=applyWorkflowAction(first,{type:'edit',workflowId:'g',workflow:{...g,nodes:[node('new')]}})
  const next=start(edit)
  const historical=start(next,1)
  assert.equal(new Set(historical.runs.map(r=>r.id)).size,3)
  assert.deepEqual(historical.runs.map(r=>r.workflow?.nodes[0].id),['a','new','a'])
  assert.equal(historical.runs[0].workflow?.nodes[0].materials?.[0].kind,'path')
  assert.deepEqual(historical.runs.map(r=>r.inputs?.a),[undefined,undefined,'Only once'])
  assert.deepEqual(historical.runs.map(r=>r.materials?.a[0].kind),[undefined,undefined,'upload'])
  const paused=applyWorkflowAction(historical,{type:'pause',workflowId:'g',runId:first.runs[0].id})
  assert.deepEqual(paused.runs.map(r=>r.status),['running','running','paused'])
  assert.throws(()=>start(paused,3),/版本/)
  assert.throws(()=>applyWorkflowAction(paused,{type:'stop',workflowId:'g',runId:'missing'}),/不存在/)
})

test('copies remove session assignment, embedded versions upgrade by source identity and survive deletion',()=>{
  const parent=emptyWorkflow('parent','Parent','w')
  const child=graph()
  child.nodes[0].target={kind:'existing',sessionId:'a'}
  child.nodes[0].materials=[{kind:'path',path:'a',workspaceId:'w'}]
  const copy=applyWorkflowAction(state(parent,child),{type:'duplicate',workflowId:'g',id:'copy',name:'Copy'},directory)
  assert.equal(copy.workflows[2].nodes[0].target.kind,'new')
  assert.deepEqual(copy.workflows[2].nodes[0].materials,child.nodes[0].materials)
  const props={workflowId:'parent',nodeId:'sub',graphId:'parent',sourceId:'g'}
  const pinned=applyWorkflowAction(copy,{type:'embed',...props},directory)
  const nested=(s:WorkflowState)=>{
    const target=s.workflows[0].nodes[0].target
    assert.equal(target.kind,'subflow')
    return target.workflow
  }
  const initial=nested(pinned)
  const modified=applyWorkflowAction(pinned,{type:'edit',workflowId:'g',workflow:{...child,
    nodes:[node('b'),{...child.nodes[0],title:'renamed',x:200}]}},directory)
  assert.deepEqual(nested(modified),initial)
  const upgraded=applyWorkflowAction(modified,{type:'upgrade',...props},directory)
  const updated=nested(upgraded)
  assert.equal(updated.origin?.version,2)
  assert.equal(initial.nodes[0].id,updated.nodes[1].id)
  assert.deepEqual(updated.nodes[1].materials,initial.nodes[0].materials)
  const removed=applyWorkflowAction(upgraded,{type:'delete',workflowId:'g'})
  assert.deepEqual(nested(removed),updated)
  assert.throws(()=>applyWorkflowAction(removed,{type:'upgrade',...props}),/有效/)
})

test('a new attempt with the same file digest preserves conclusions, a changed version invalidates affected transfers only',()=>{
  const g=graph()
  g.nodes.push(node('c'))
  g.edges=[{...newWorkflowEdge('ab','a','b'),transfer:['files']},newWorkflowEdge('ac','a','c')]
  const r=newWorkflowRun(g,'ticket',directory)
  const fresh=(id:string,digest:string):WorkflowAttempt=>({...done('a',id),result:{references:[{kind:'files',label:'file',digest,reference:id+'#0'}]}})
  const b={...done('b'),handoffs:{ab:'old'}}
  const c={...done('c'),handoffs:{ac:'old'}}
  r.attempts=[fresh('old','same'),b,c,fresh('another','same')]
  assert.deepEqual(staleWorkflowHandoffs(r,b),[])
  r.attempts.push(fresh('changed','different'))
  assert.deepEqual(staleWorkflowHandoffs(r,b),['ab'])
  assert.deepEqual(staleWorkflowHandoffs(r,c),[])
  assert.equal(workflowOutcome(g,r),'attention')
})

test('a stopped node never releases finish, failure, or a confirmation gate',()=>{
  for (const condition of ['finish','failure','custom','success','any'] as const) {
    const root=graph()
    root.edges=[{...newWorkflowEdge('gate','a','b'),condition,rule:'Ready?'}]
    const stopped=applyWorkflowAction(start(state(root)),{type:'stop-node',workflowId:'g',nodeId:'a'})
    const run=stopped.runs[0]
    assert.equal(latestAttempt(run,'a')?.status,'cancelled')
    const ready=readyDependencies(root,'b',run)
    assert.equal(ready.ready,false)
    assert.equal(ready.pendingConfirmations.length,0)
    assert.throws(()=>applyWorkflowAction(stopped,{type:'delete',workflowId:'g'}),/先停止/)
    const closed=applyWorkflowAction(stopped,{type:'stop',workflowId:'g'})
    assert.throws(()=>applyWorkflowAction(closed,{type:'resume',workflowId:'g'}),/已停止/)
    assert.equal(applyWorkflowAction(closed,{type:'delete',workflowId:'g'}).runs.length,1)
  }
})

test('autonomous planning accepts declarative repair transfers and checks only structured constraints',()=>{
  const draft=authorWorkflow({name:'build',start:true,nodes:[
    {id:'qa',title:'check',prompt:'Review',expect:'test',testFiles:['code.js'],
      rework:{repairNodeId:'repair',repairTransfer:['reply'],retryTransfer:['files']}},
    {id:'repair',title:'adjust',prompt:'Repair',writeFiles:['code.js']},
  ]},directory,'w')
  assert.deepEqual(draft.nodes[0].rework,{repairNodeId:draft.nodes[1].id,maxRounds:3,repairTransfer:['reply'],retryTransfer:['files']})
  assert.equal(draft.nodes[0].delivery,false)
  assert.equal(draft.nodes[1].expect,'reply')
})

test('an unreachable join is rejected without treating an alternative as required',()=>{
  const g=graph()
  g.nodes.push(node('fallback'),node('join'))
  g.edges=[newWorkflowEdge('success','a','b'),{...newWorkflowEdge('failure','a','fallback'),condition:'failure'},
    newWorkflowEdge('left','b','join'),newWorkflowEdge('right','fallback','join')]
  assert.throws(()=>validateWorkflow(g),/不可达/)
  g.edges[2].condition='any'
  g.edges[3].condition='any'
  validateWorkflow(g)
})

test('filling a dragged task retains its named recipient and previously pinned inputs',()=>{
  const old=graph()
  old.nodes[0].target={kind:'existing',sessionId:'a'}
  old.nodes[0].prompt=''
  old.nodes[0].materials=[{kind:'path',workspaceId:'w',path:'evidence.txt'}]
  const input={id:'a',title:'Review',prompt:'Read the evidence'}
  const edit=authorWorkflow({name:'Edited',nodes:[input]},directory,'w',undefined,old)
  assert.deepEqual(edit.nodes[0].target,old.nodes[0].target)
  assert.deepEqual(edit.nodes[0].materials,old.nodes[0].materials)
  const changed=authorWorkflow({name:'Other',nodes:[{...input,sessionMode:'new'}]},directory,'w',undefined,old)
  assert.equal(changed.nodes[0].target.kind,'new')
  assert.equal(changed.nodes[0].materials,undefined)
  assert.throws(()=>authorWorkflow({name:'Lost',nodes:[input]},{...directory,sessions:[]},'w',undefined,old),/Session/)
})

test('follow-up pins the original nested participant, not a newer run or a replacement project',async()=>{
  const {checkFollowUp}=await import('../src/shared/routing.js')
  const child=graph('sub')
  const parent=graph()
  child.nodes=[node('leaf')]
  parent.nodes[0].target={kind:'subflow',workflow:child}
  const original=start(state(parent))
  const old=original.runs[0]
  const a={...done('leaf','original'),sessionId:'a',receiptId:'original'}
  old.attempts.push(a)
  const flows=start(original)
  flows.runs[0].attempts.push({...a,id:'other',sessionId:'another',receiptId:'other'})
  const target={sessionId:'a',workspaceId:'w'}
  const pin={workflowId:'g',nodeId:'leaf',attemptId:'original'}
  checkFollowUp(flows,pin,target)
  assert.throws(()=>checkFollowUp(flows,pin,{...target,workspaceId:'other'}))
  assert.throws(()=>checkFollowUp(flows,pin,{...target,sessionId:'another'}))
  for (const status of ['claimed','unknown','blocked','cancelled'] as const) {
    a.status=status
    assert.throws(()=>checkFollowUp(flows,pin,target))
  }
  a.status='passed'
  a.receiptId='other'
  assert.throws(()=>checkFollowUp(flows,pin,target))
  a.receiptId='original'
  old.retries=['leaf']
  assert.throws(()=>checkFollowUp(flows,pin,target))
  old.retries=[]
  old.status='stopped'
  assert.throws(()=>checkFollowUp(flows,pin,target))
})

test('cancelling a queued retry leaves the original receipts untouched and only cancels the requested work',()=>{
  for (const operation of ['stop','stop-node'] as const) for (const status of ['failed','passed','finished','blocked'] as const) {
    const g=graph()
    const seeded=start(state(g))
    const run=seeded.runs[0]
    const receipts:WorkflowAttempt[]=['a','b'].map(n=>({...done(n),receiptId:'receipt-'+n,sessionId:'session-'+n,status,
      result:{summary:'original '+n},endedAt:'2026-01-02'}))
    run.attempts=structuredClone(receipts)
    run.status='paused'
    const target={workflowId:'g',runId:run.id}
    let changes=seeded
    for (const id of ['a','b']) changes=applyWorkflowAction(changes,{...target,type:'retry',nodeId:id,attemptId:id,input:'clarify '+id})
    const stop=operation==='stop' ? {type:'stop',...target} as const : {type:'stop-node',nodeId:'a',...target} as const
    const stopped=applyWorkflowAction(changes,stop)
    const result=stopped.runs[0]
    assert.deepEqual(result.attempts.slice(0,2),receipts)
    const cancelled=latestAttempt(result,'a')!
    assert.notEqual(cancelled.id,receipts[0].id)
    assert.equal(cancelled.number,2)
    assert.equal(cancelled.status,'cancelled')
    assert.ok(cancelled.stoppedAt)
    for(const field of ['sessionId','receiptId','result','retryInput'] as const) assert.equal(cancelled[field],undefined)
    assert.equal(result.attempts.length,operation==='stop'?4:3)
    assert.deepEqual(result.retries,operation==='stop'?[]:['b'])
    assert.deepEqual(result.retryInputs,operation==='stop'?{}:{b:'clarify b'})
    assert.equal(JSON.stringify(result).includes('clarify a'),false)
    assert.deepEqual(applyWorkflowAction(stopped,stop).runs[0],result)
    assert.deepEqual(changes.runs[0].retryInputs,{a:'clarify a',b:'clarify b'})
    for(const condition of ['success','failure','finish','any','custom'] as const) {
      const testGraph={...g,edges:[{...newWorkflowEdge('link','a','b'),condition}]}
      const deps=readyDependencies(testGraph,'b',result)
      assert.deepEqual(deps.pendingConfirmations,[])
      assert.equal(deps.ready,false)
    }
  }
})
