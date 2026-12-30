import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workflowAccess } from '../src/host/workflow-access.js'
import { spawnSync } from 'node:child_process'
import { Workflows, plan, recheckReplyGates, testInstructions, repairEvidence } from '../src/host/workflows.js'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Catalog } from '../src/host/directory.js'
import { Store } from '../src/host/store.js'
import { checkedFiles } from '../src/host/artifacts.js'
import { settlement } from '../src/host/workflows.js'
import { Tasks } from '../src/host/tasks.js'
import type { Directory, KunState, Task } from '../src/shared/protocol.js'
import {
  applyWorkflowAction, emptyWorkflow, newWorkflowEdge, newWorkflowNode,
  workflowOutcome, readyDependencies, staleWorkflowHandoffs, type WorkflowAttempt, type WorkflowEdge, type WorkflowRun,
} from '../src/workflow/model.js'

const at = '2030-01-01T00:00:00.000Z'
const graph = (nodes: string[], edges: WorkflowEdge[]) => ({
  ...emptyWorkflow('fixture', 'Fixture', 'workspace'),
  nodes: nodes.map(id => ({ ...newWorkflowNode(id, 0, 0, 'workspace'), title: id, prompt: id })),
  edges,
})
const attempt = (nodeId: string, number = 1, handoffs?: WorkflowAttempt['handoffs']): WorkflowAttempt => ({
  id: `${nodeId}-${number}`, nodeId, number, status: 'passed', startedAt: at, handoffs,
})
const run = (...attempts: WorkflowAttempt[]): WorkflowRun => ({
  workflowId: 'fixture', status: 'running', attempts, confirmations: [],
})

test('a downstream retry can confirm its new custom dependency without reusing a previous confirmation', () => {
  const edge = { ...newWorkflowEdge('custom', 'upstream', 'downstream'), condition: 'custom' as const, rule: 'Result approved' }
  const workflow = graph(['upstream', 'downstream'], [edge])
  const first = attempt('upstream')
  const second = attempt('upstream', 2)
  const downstream = attempt('downstream', 1, { custom: first.id })
  const active = run(first, downstream, second)
  active.confirmations.push({ edgeId: edge.id, attemptId: first.id, confirmed: true, at })
  const retry = applyWorkflowAction({ workflows: [workflow], runs: [active], templates: [] }, {
    type: 'retry', workflowId: workflow.id, nodeId: downstream.nodeId, attemptId: downstream.id,
  })
  assert.equal(readyDependencies(workflow, downstream.nodeId, retry.runs[0]).ready, false)
  const confirmation = { type: 'confirm-edge' as const, workflowId: workflow.id, base:JSON.stringify(workflow), edgeId: edge.id, confirmed: true }
  assert.throws(() => applyWorkflowAction(retry, { ...confirmation, attemptId: first.id }), /失效/)
  const updated = applyWorkflowAction(retry, { ...confirmation, attemptId: second.id })
  assert.equal(readyDependencies(workflow, downstream.nodeId, updated.runs[0]).ready, true)
})

test('a waiting join cannot dispatch from an old transitive result after an ancestor retries', () => {
  const edge = newWorkflowEdge
  const workflow = graph(['a', 'b', 'c', 'd', 'e'], [
    edge('ab', 'a', 'b'), edge('bc', 'b', 'c'), edge('cd', 'c', 'd'), edge('ed', 'e', 'd'),
  ])
  const first = attempt('a')
  const b = attempt('b', 1, { ab: first.id })
  const c = attempt('c', 1, { bc: b.id })
  const active = run(first, b, c, attempt('a', 2), attempt('e'))
  assert.deepEqual(staleWorkflowHandoffs(active, c), ['bc'])
  assert.equal(readyDependencies(workflow, 'd', active).ready, false)
})

test('a claimed repair follows the failed attempt and its ancestors', () => {
  const upstream = attempt('upstream')
  const failure: WorkflowAttempt = { ...attempt('test', 1, { prerequisite: upstream.id }), status: 'failed' }
  const repair: WorkflowAttempt = { ...attempt('repair'), status: 'claimed',
    rework: { failedAttemptId: failure.id, round: 1, phase: 'repair' } }
  const active = run(upstream, failure, repair)
  assert.deepEqual(staleWorkflowHandoffs(active, repair), [])
  active.retries = [upstream.nodeId]
  assert.ok(staleWorkflowHandoffs(active, repair).length)

  active.retries = []
  repair.status = 'passed'
  const automaticRetry: WorkflowAttempt = { ...attempt('test', 2, failure.handoffs),
    rework: { failedAttemptId: failure.id, round: 1, phase: 'retry' } }
  active.attempts.push(automaticRetry)
  assert.deepEqual(staleWorkflowHandoffs(active, repair), [])
  assert.deepEqual(staleWorkflowHandoffs(active, automaticRetry), [])
  active.attempts.push(attempt('upstream', 2))
  assert.ok(staleWorkflowHandoffs(active, repair).length)
})

test('editing a custom rule while another predecessor is pending retires its confirmation', () => {
  const custom = { ...newWorkflowEdge('ac', 'a', 'c'), condition: 'custom' as const, rule: 'Original rule' }
  const required = newWorkflowEdge('bc', 'b', 'c')
  const workflow = graph(['a', 'b', 'c'], [custom, required])
  const a = attempt('a')
  const active = run(a)
  active.confirmations.push({ edgeId: custom.id, attemptId: a.id, confirmed: true, at })
  const state = { workflows: [workflow], runs: [active], templates: [] }
  const layout = { ...workflow, nodes: workflow.nodes.map(node => ({ ...node, x: 40 })) }
  const moved = applyWorkflowAction(state, { type: 'edit', workflowId: workflow.id, workflow: layout })
  assert.equal(moved.runs[0].confirmations.length, 1)

  const revised = { ...layout, edges: [{ ...custom, rule: 'Revised rule' }, required] }
  const edited = applyWorkflowAction(moved, { type: 'edit', workflowId: workflow.id, workflow: revised })
  const stale = { type:'confirm-edge' as const, workflowId:workflow.id, edgeId:custom.id, attemptId:a.id, confirmed:true }
  assert.throws(()=>applyWorkflowAction(edited,{...stale,base:JSON.stringify(moved.workflows[0])}),/工作流已更新/)
  assert.throws(()=>applyWorkflowAction(edited,stale),/工作流已更新/)
  const retarget = { ...layout, nodes:layout.nodes.map(n=>n.id==='c'?{...n,target:{kind:'new' as const}}:n) }
  const redirected = applyWorkflowAction(moved,{type:'edit',workflowId:workflow.id,workflow:retarget})
  assert.equal(redirected.runs[0].confirmations.length,0)
  edited.runs[0].attempts.push(attempt('b'))
  assert.equal(readyDependencies(revised, 'c', edited.runs[0]).ready, false)
  assert.deepEqual(readyDependencies(revised, 'c', edited.runs[0]).pendingConfirmations, [
    { edgeId: custom.id, attemptId: a.id, rule: 'Revised rule' },
  ])
})

test('revocation hides a mixed-project definition and its derived results while preserving an in-flight receipt', async () => {
  const hidden = 'PRIVATE-B-MARKER'
  const parent = graph(['from-b'], [])
  const nested = { ...emptyWorkflow('child-b', hidden, 'other'),
    nodes: [{ ...newWorkflowNode('leaf-b', 0, 0, 'other'), prompt: hidden }] }
  parent.nodes[0].target = { kind: 'subflow', workflow: nested }
  const allowed = { ...graph(['allowed'], []), id: 'allowed-workflow' }
  const state: KunState = {
    active: 'kun', chats: [], history: [], events: [], flowRevision: 0,
    tasks: [{ id: 'receipt', chatId: 'kun', kind: 'workflow', workflowId: parent.id, nodeId: 'from-b',
      sessionId: 'visible-session', workspaceId: 'workspace', title: hidden, status: 'running', createdAt: 0, acceptedSeq: 4 }],
    flows: { workflows: [parent, allowed], runs: [run({ ...attempt('from-b'), status: 'running', result: { summary: hidden } })],
      templates: [{ id: 'template', name: hidden,
        versions: [{ version: 1, at, workflow: parent }, { version: 2, at, workflow: allowed }] }] },
  }
  const directory: Directory = { workspaces: [{ id: 'workspace', name: 'A', path: '/fixture/a' }], sessions: [
    { id: 'visible-session', workspaceId: 'workspace', title: 'A Session', updatedAt: 0, running: false, live: true, blank: false },
  ] }
  const scope = workflowAccess(state, directory)
  assert.deepEqual(scope.projectFlows(), { workflows: [allowed], templates: [], runs: [] })
  assert.equal(scope.readableTasks.has('receipt'), false)
  const [receipt] = scope.projectTask(state.tasks[0])
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.acceptedSeq, 4)
  assert.equal(receipt.unavailable, true)
  assert.equal(receipt.workflowId, undefined)
  assert.equal(receipt.sessionId, '')
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(hidden))

  const db = { read: () => state, change: <T>(mutate: (value: KunState) => T) => mutate(state) }
  const workflows = new Workflows({ catalog: { db, list: async () => directory } } as unknown as Tasks)
  workflows.wake = () => {}
  await assert.rejects(workflows.action({ type: 'start', workflowId: parent.id }), /工作流不可访问/)
  await assert.rejects(workflows.action({ type: 'duplicate', workflowId: parent.id, id: 'copy', name: 'Copy' }), /工作流不可访问/)
  await assert.rejects(workflows.action({ type: 'edit', workflowId: parent.id, workflow: allowed }), /工作流不可访问/)
  await assert.rejects(workflows.action({ type: 'instantiate', templateId: 'template', version: 2,
    id: 'instance', workspaceId: 'workspace', reuseSessions: false }), /模板不可访问/)
  const renamed = await workflows.action({ type: 'rename', workflowId: allowed.id, name: 'Allowed' })
  assert.deepEqual(renamed.workflows.map(row => row.name), ['Allowed'])
  assert.doesNotMatch(JSON.stringify(renamed), new RegExp(hidden))
  directory.workspaces.push({ id: 'other', name: 'B', path: '/fixture/b' })
  const restored = workflowAccess(state, directory)
  assert.equal(restored.projectFlows().workflows[0].nodes[0].target.kind, 'subflow')
  assert.equal(restored.projectFlows().runs[0].attempts[0].result?.summary, hidden)
  assert.equal(restored.readableTasks.has('receipt'), true)
})

test('an archived target can be corrected in a visible project without projecting its old result', async () => {
  const workflow = graph(['draft', 'executed'], [])
  workflow.nodes.forEach(node => { node.target = { kind: 'existing', sessionId: 'archived-session' } })
  const task: Task = { id: 'old', chatId: 'kun', kind: 'workflow', workflowId: workflow.id,
    sessionId: 'archived-session', workspaceId: 'workspace', title: 'private reply', status: 'completed', createdAt: 0 }
  const executed = { ...attempt('executed'), sessionId: task.sessionId, result: { summary: task.title,
    references: [{ kind: 'reply' as const, label: task.title, reference: task.id }] } }
  const state: KunState = { active: 'kun', chats: [], history: [], events: [], tasks: [task], flowRevision: 0,
    flows: { workflows: [workflow], templates: [], runs: [run(executed)] } }
  const directory: Directory = { workspaces: [{ id: 'workspace', name: 'A', path: '/fixture/a' }], sessions: [] }
  const current = workflowAccess(state, directory)
  assert.deepEqual(current.projectFlows().workflows, [workflow])
  const [receipt] = current.projectFlows().runs[0].attempts
  assert.equal(receipt.status, 'passed')
  assert.equal(receipt.result, undefined)
  assert.equal(receipt.sessionId, undefined)
  assert.deepEqual(current.projectTask(task), [])

  const db = { read: () => state, change: <T>(mutate: (value: KunState) => T) => mutate(state) }
  const workflows = new Workflows({ catalog: { db, list: async () => directory } } as unknown as Tasks)
  workflows.wake = () => {}
  const edited = await workflows.action({ type: 'edit', workflowId: workflow.id, base: JSON.stringify(workflow),
    workflow: { ...workflow, nodes: [{ ...workflow.nodes[0], target: { kind: 'new' } }, workflow.nodes[1]] } })
  assert.equal(edited.workflows[0].nodes[0].target.kind, 'new')
  assert.deepEqual(state.flows.runs[0].attempts[0].result, executed.result)
})

test('manual repair retry preserves the failed attempt and resumes exactly one retest', () => {
  const workflow = graph(['qa','fix','release'], [newWorkflowEdge('after', 'qa', 'release')])
  workflow.nodes[0].expect = 'test'
  workflow.nodes[0].rework = { repairNodeId:'fix', maxRounds: 1 }
  const first = attempt('qa')
  first.status = 'failed'
  const repair = attempt('fix')
  repair.status = 'finished'
  repair.rework = {failedAttemptId:first.id,phase:'repair',round:1}
  const active = run(first, repair)
  assert.equal(workflowOutcome(workflow, active), 'attention')
  const retry = {type:'retry' as const, workflowId:workflow.id, nodeId:'fix', attemptId:repair.id}
  const flows = applyWorkflowAction({workflows:[workflow],runs:[active],templates:[]},retry)
  assert.throws(() => applyWorkflowAction(flows, {...retry, nodeId:'qa',attemptId:first.id}))
  assert.throws(() => applyWorkflowAction(flows, {...retry, type:'confirm-node',confirmed:true}))
  const host = { flows, tasks: [] } as unknown as KunState
  const claims = plan(host)
  assert.deepEqual(claims.map(c => c.node.id), ['fix'])
  assert.deepEqual(claims[0].attempt.rework, repair.rework)
  claims[0].attempt.status = 'passed'
  const retest = plan(host)
  assert.deepEqual(retest.map(c => c.node.id), ['qa'])
  assert.equal(retest[0].attempt.rework?.failedAttemptId, first.id)
  retest[0].attempt.status = 'passed'
  assert.deepEqual(plan(host).map(c => c.node.id), ['release'])
  assert.equal(flows.runs[0].attempts.length, 5)
  assert.throws(() => applyWorkflowAction(flows, {...retry,attemptId:claims[0].attempt.id}))
})

test('reopening the ledger at each dispatch boundary keeps one claim and waits for its original receipt', async t => {
  const root = mkdtempSync(join(tmpdir(),'kun-recovery-'))
  let db = new Store(root)
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}) })
  const reopen = () => { db.close(); db = new Store(root) }
  const flow = graph(['prepare','consume'], [newWorkflowEdge('transfer','prepare','consume')])
  db.change(state => {
    state.flows.workflows.push(flow)
    state.flows.runs.push(run())
  })
  const first = db.change(plan)[0].attempt
  reopen()
  assert.equal(db.change(plan)[0].attempt.id, first.id)
  const request: Task = {id:first.id,chatId:'chat',sessionId:'source',workspaceId:'workspace',workflowId:flow.id,
    nodeId:'prepare',kind:'workflow',status:'sending',createdAt:1,title:'prepare',unconfirmed:true}
  db.change(state => state.tasks.push(request))
  const events: SessionEvent[] = []
  const append = (type:string,data:unknown) => events.push({type,data,time:events.length+1,seq:events.length+1} as SessionEvent)
  const recover = async () => {
    reopen()
    const live = {seq:events.length,readEvents:async()=>events}
    const tasks = new Tasks({db, signal:new AbortController().signal,ctx:{on(){},
      sessions:{get:()=>live,flush:async()=>true},agents:{get:()=>({status:'running'})},
    }} as unknown as Catalog)
    await tasks.reconcile('source', true)
    return db.change(plan)
  }
  assert.deepEqual(await recover(),[])
  assert.equal(db.read().tasks[0].status,'unknown')
  // An unrelated turn from the same receiver cannot recover this intent.
  append('turn/start',{turn:1})
  append('user/message',{source:{kind:'user',rpcId:'unrelated'}})
  append('turn/end',{turn:1,reason:{kind:'completed'}})
  assert.deepEqual(await recover(),[])
  assert.equal(db.read().tasks[0].status,'unknown')
  const message = {source:{kind:'user',rpcId:request.id},content:[]}
  append('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:0,inserted:[message]})
  assert.deepEqual(await recover(),[])
  assert.equal(db.read().tasks[0].status,'accepted')
  append('turn/start',{turn:2})
  append('user/message',message)
  assert.deepEqual(await recover(),[])
  assert.equal(db.read().tasks[0].status,'running')
  append('assistant/message',{turn:2,message:{content:[{type:'text',text:'source result'}]}})
  assert.deepEqual(await recover(),[])
  append('turn/end',{turn:2,reason:{kind:'completed'}})
  const downstream = (await recover())[0].attempt
  assert.deepEqual(downstream.handoffs,{transfer:first.id})
  db.change(s=>s.tasks.push({...request,id:downstream.id,sessionId:'receiver',nodeId:'consume'}))
  assert.deepEqual(await recover(),[])
  assert.equal(db.read().flows.runs[0].attempts.length,2)
})

test('only the latest in-project version of selected files is eligible for handoff', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'kun-delivery-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(join(root,'target.md'),'body')
  writeFileSync(join(root,'extra.md'),'incidental')
  symlinkSync('target.md',join(root,'alias'))
  const refs = ['target.md','extra.md',join(root,'target.md'),'alias','missing'].map((path,seq)=>({path,seq,kind:'files' as const}))
  const events = refs.map(({seq})=>({seq,time:Date.now()+1} as SessionEvent))
  const verified = checkedFiles(root,refs,events)
  assert.deepEqual(verified,{filesChecked:['target.md','extra.md'],fileIndexes:[2,1]})
  assert.deepEqual(checkedFiles(root,refs,events.map(e=>({...e,time:0}))).filesChecked,[])
  const task:Task = {id:'job',chatId:'chat',sessionId:'session',title:'write',kind:'workflow',createdAt:1,
    status:'completed',acceptedSeq:1,evidence:{files:refs,...verified,reason:'completed',endSeq:10,exits:[]}}
  const outcome = settlement({...newWorkflowNode('write',0,0,'workspace'),expect:'file',requiredFiles:['target.md']},task)
  assert.equal(outcome.status,'passed')
  assert.deepEqual(outcome.result?.references?.map(ref=>ref.reference),['job#2'])
  assert.equal(task.evidence?.files.length,5)
})

test('mixed gates release once, exclude unrelated results and retain the first successful alternative', () => {
  const ids = ['required','cancelled','review','fast','slow','failed']
  const flow = graph([...ids,'join'],ids.map((id,i)=>({
    ...newWorkflowEdge('edge-'+id,id,'join'),
    condition: (['success','finish','custom','any','any','failure'] as const)[i],
    ...(id==='review' && {rule:'User checks the report'}),
  })))
  const sources = ids.map(id=>attempt(id))
  const active = run(...sources)
  const state = {flows:{workflows:[flow],runs:[active],templates:[]},tasks:[]} as unknown as KunState
  sources[1].status = 'cancelled'
  sources[2].status = 'finished'
  sources[4].status = 'running'
  sources[5].status = 'failed'
  assert.deepEqual(plan(state), [])
  active.confirmations.push({edgeId:'edge-review',attemptId:sources[2].id,at,confirmed:true})
  for (const status of ['unknown','running','finished','cancelled','failed','blocked'] as const) {
    sources[0].status = status
    assert.deepEqual(plan(state),[])
  }
  sources[0].status = 'passed'
  assert.deepEqual(plan(state),[])
  sources[1].status='failed'
  const claim = plan(state)[0].attempt
  assert.deepEqual(Object.keys(claim.handoffs!).sort(), ids.filter(id=>id!=='slow').map(id=>'edge-'+id).sort())
  sources[4].status = 'passed'
  assert.deepEqual(plan(state).map(item=>item.attempt.id),[claim.id])
  assert.equal(claim.handoffs!['edge-slow'],undefined)
  claim.status='running'
  assert.deepEqual(plan(state),[])
  assert.equal(active.attempts.length,ids.length+1)
})

test('a failed provider, contrary verdict and stale file are not test outcomes, a real failing test starts repair once', () => {
  const wf = graph(['qa','repair','release'], [newWorkflowEdge('pass','qa','release')])
  const command = 'node -e "process.exit(7)"'
  Object.assign(wf.nodes[0], {expect:'test', testCommand:command, rework:{repairNodeId:'repair',maxRounds:1}})
  const exit = { command, seq:5, code:0, callId:'native' }
  const failed = spawnSync(process.execPath,['-e','process.exit(7)'])
  assert.equal(failed.status,7)
  const evidence:NonNullable<Task['evidence']> = {endSeq:12,reason:'completed',files:[],exits:[exit]}
  const dispatch = (proof:typeof evidence, status:Task['status']='completed') => {
    const source = attempt('qa')
    source.status = 'running'
    const job:Task = {id:source.id,chatId:'kun',sessionId:'owner',kind:'workflow',workflowId:wf.id,
      nodeId:'qa',createdAt:1,acceptedSeq:1,status,evidence:proof,title:'check'}
    const active = run(source)
    const state = {tasks:[job],flows:{runs:[active],workflows:[wf],templates:[]}} as unknown as KunState
    return [plan(state).map(c=>c.node.id), source.status]
  }
  assert.deepEqual(dispatch({...evidence,reason:'error',exits:[]},'failed'),[[],'finished'])
  assert.deepEqual(dispatch({...evidence,review:'failed',replySeq:11}),[[],'finished'])
  assert.deepEqual(dispatch({...evidence,filesChecked:['page.html'],fileIndexes:[1],files:[
    {kind:'changes',path:'./page.html',tool:'edit',seq:8},{kind:'files',path:'page.html',seq:9},
  ]}),[[],'finished'])
  assert.deepEqual(dispatch({...evidence,exits:[{...exit,code:failed.status}]}),[['repair'],'failed'])
  assert.deepEqual(dispatch(evidence),[['release'],'passed'])
})

test('a report authorized before dispatch can follow the test, but the tested version must stay unchanged', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'kun-version-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const requiredFiles = ['app.js','summary.md']
  const node = {...newWorkflowNode('qa',0,0,'w'), expect:'test' as const, testCommand:'npm test', requiredFiles}
  const files = requiredFiles.map((path,i)=>({kind:'files' as const,path:join(root,path),seq:8+i}))
  for (const ref of files) writeFileSync(ref.path,ref.path)
  const versions = checkedFiles(root,files,files.map(({seq})=>({seq,time:Date.now()+1} as SessionEvent)),true)
  const exit = {command:'npm test',seq:5,code:0,callId:'test',finishedAt:Date.now()+1}
  const proof:NonNullable<Task['evidence']> = {...versions,files,exits:[exit],reason:'completed',endSeq:12}
  const job:Task = {id:'qa',chatId:'kun',sessionId:'owner',title:'check',kind:'workflow',createdAt:1,acceptedSeq:1,status:'completed',evidence:proof}
  assert.equal(settlement(node,job).status,'passed')
  proof.files.push({kind:'changes',path:'summary.md',seq:7,tool:'write'})
  assert.equal(settlement(node,job).status,'finished')
  const approved = {...node,reportFiles:['summary.md']}
  assert.equal(settlement(approved,job).status,'passed')
  proof.exits = [{...exit,finishedAt:versions.fileTimes![0]-1}]
  assert.equal(settlement(approved,job).status,'finished')
  proof.exits.push({...exit,seq:10,callId:'retest'})
  assert.equal(settlement(approved,job).status,'passed')
})

test('recovery blocks unsent legacy file handoffs and provider repairs without disturbing human decisions or accepted claims', () => {
  for (const mode of ['missing','running','claimed','confirmed','sent','provider']) {
    const provider = mode==='provider'
    const wf = graph(['check','next'],provider?[]:[newWorkflowEdge('pass','check','next')])
    wf.nodes[0].expect = provider?'test':'file'
    if (provider) wf.nodes[0].rework = {repairNodeId:'next',maxRounds:1}
    const source = attempt('check')
    source.status = provider?'failed':mode==='running'?'running':'passed'
    const active = run(source)
    const old:Task = {id:source.id,kind:'workflow',workflowId:wf.id,nodeId:source.nodeId,chatId:'kun',sessionId:'owner',title:'check',
      status:provider?'failed':'completed',acceptedSeq:1,createdAt:1,
      evidence:{endSeq:5,reason:provider?'error':'completed',files:[{kind:'files',path:'lost.txt',seq:3}],exits:[]}}
    const state = {tasks:[old],flows:{workflows:[wf],runs:[active],templates:[]}} as unknown as KunState
    if (mode==='confirmed') active.confirmations.push({nodeId:'check',attemptId:source.id,at,confirmed:true})
    if (mode==='claimed' || mode==='sent') {
      const next = attempt('next',1,{pass:source.id})
      next.status = 'claimed'
      active.attempts.push(next)
      if (mode==='sent') state.tasks.push({...old,id:next.id,nodeId:'next',status:'accepted',evidence:undefined})
    }
    recheckReplyGates(state)
    assert.deepEqual(plan(state).map(c=>c.node.id),mode==='confirmed'?['next']:[])
    assert.equal(source.status,mode==='confirmed'||mode==='sent'?'passed':'finished')
    if (mode==='claimed') assert.equal(active.attempts[1].status,'blocked')
    if (mode==='sent') assert.equal(active.attempts[1].status,'running')
  }
})

test('nested results and a later manual retry must recheck an unverified legacy file before a fresh send', () => {
  for (const mode of ['running','passed','claimed','manual','nested-manual','sent']) {
    const nested = mode !== 'manual'
    const child = graph(['file'],[])
    child.id = 'child'
    child.nodes[0].expect = 'file'
    child.nodes[0].delivery = true
    const upstream = nested ? 'sub' : 'file'
    const wf = graph([upstream,'release'],[newWorkflowEdge('edge',upstream,'release')])
    if (nested) wf.nodes[0].target = {kind:'subflow',workflow:child}
    else wf.nodes[0].expect = 'file'
    const file = attempt('file')
    const parent = attempt('sub')
    if (mode==='running') parent.status='running'
    const active = run(...nested ? [parent,file] : [file])
    const old:Task = {id:file.id,kind:'workflow',workflowId:wf.id,nodeId:'file',chatId:'kun',sessionId:'owner',title:'file',
      status:'completed',acceptedSeq:1,createdAt:1,evidence:{endSeq:5,reason:'completed',files:[{kind:'files',path:'lost.txt',seq:3}],exits:[]}}
    const state = {tasks:[old],flows:{workflows:[wf],runs:[active],templates:[]}} as unknown as KunState
    const release = attempt('release',1,{edge:nested?parent.id:file.id})
    const retry = mode.endsWith('manual')
    if (retry || mode==='sent' || mode==='claimed') {
      release.status = retry?'failed':mode==='claimed'?'claimed':'passed'
      active.attempts.push(release)
      if (mode!=='claimed') state.tasks.push({...old,nodeId:'release',id:release.id,status:retry?'failed':'completed'})
    }
    const originals = structuredClone(state.tasks)
    recheckReplyGates(state)
    if (retry) {
      assert.equal(file.status,'passed')
      state.flows=applyWorkflowAction(state.flows,{type:'retry',workflowId:wf.id,nodeId:'release',attemptId:release.id})
    }
    assert.deepEqual(plan(state),[])
    assert.deepEqual(state.tasks,originals)
    const attempts = state.flows.runs[0].attempts
    assert.equal(attempts.find(a=>a.id===file.id)?.status,mode==='sent'?'passed':'finished')
    if (mode==='claimed') assert.equal(release.status,'blocked')
    if (retry) assert.equal(attempts.find(a=>a.id===release.id)?.status,'failed')
    if (mode==='sent' || mode==='claimed') continue
    state.flows=applyWorkflowAction(state.flows,{type:'confirm-node',workflowId:wf.id,nodeId:'file',attemptId:file.id,confirmed:true})
    const [next]=plan(state)
    assert.equal(next.node.id,'release')
    assert.equal(next.attempt.number,retry?2:1)
  }
})

test('a completed repair cannot turn a provider failure into a test failure on recovery', () => {
  for (const provider of [true,false]) for (const claimed of [true,false]) {
    const wf = graph(['qa','repair'],[])
    const command = 'npm test'
    Object.assign(wf.nodes[0],{expect:'test',testCommand:command,rework:{repairNodeId:'repair',maxRounds:2}})
    const source = attempt('qa')
    source.status='failed'
    const repair = attempt('repair')
    repair.rework={phase:'repair',failedAttemptId:source.id,round:1}
    const active = run(source,repair)
    if (claimed) active.attempts.push({...attempt('qa',2),status:'claimed',rework:{phase:'retry',failedAttemptId:source.id,round:1}})
    const old:Task = {id:source.id,kind:'workflow',workflowId:wf.id,nodeId:'qa',chatId:'kun',sessionId:'owner',title:'qa',
      status:provider?'failed':'completed',acceptedSeq:1,createdAt:1,evidence:{endSeq:5,reason:provider?'error':'completed',
        files:[],exits:provider?[]:[{code:1,command,seq:3,callId:'native'}]}}
    const state={tasks:[old],flows:{workflows:[wf],runs:[active],templates:[]}} as unknown as KunState
    recheckReplyGates(state)
    assert.deepEqual(plan(state).map(c=>c.node.id),provider?[]:['qa'])
    assert.equal(source.status,provider?'finished':'failed')
    assert.equal(repair.status,'passed')
  }
})

test('an unpresented edit after testing needs review, reads and workspace snapshots do not', () => {
  const node={...newWorkflowNode('check',0,0,'workspace'),expect:'test' as const,testCommand:'npm test'}
  const job:Task={id:'check',kind:'workflow',chatId:'kun',sessionId:'owner',title:'qa',status:'completed',acceptedSeq:1,createdAt:1,
    evidence:{endSeq:8,reason:'completed',exits:[{command:'npm test',seq:4,code:0,callId:'native'}],
      files:[{kind:'changes',path:'app.js',tool:'edit',seq:3},{kind:'changes',path:'output',index:1,seq:6},{kind:'sources',path:'README',seq:7}]}}
  assert.equal(settlement(node,job).status,'passed')
  job.evidence!.files.push({kind:'changes',path:'app.js',seq:5,tool:'edit'})
  assert.equal(settlement(node,job).status,'finished')
})

test('adding a new dependency to an upgraded live graph rechecks only the needed file outcome', () => {
  for (const known of [false,true]) {
    const wf=graph(['file'],[])
    wf.nodes[0].expect='file'
    const source=attempt('file')
    const old:Task={id:source.id,kind:'workflow',workflowId:wf.id,nodeId:'file',chatId:'kun',sessionId:'owner',title:'file',
      status:'completed',acceptedSeq:1,createdAt:1,evidence:{endSeq:5,reason:'completed',files:[{kind:'files',path:'source.txt',seq:3}],
        ...(known && {filesChecked:['source.txt'],fileIndexes:[0]}),exits:[]}}
    const state={tasks:[old],flows:{workflows:[wf],runs:[run(source)],templates:[]}} as unknown as KunState
    recheckReplyGates(state)
    assert.equal(source.status,'passed')
    const edited=graph(['file','release','independent'],[newWorkflowEdge('pass','file','release')])
    edited.nodes[0].expect='file'
    state.flows=applyWorkflowAction(state.flows,{type:'edit',workflowId:wf.id,workflow:edited,base:JSON.stringify(wf)})
    assert.deepEqual(plan(state).map(c=>c.node.id),known?['release','independent']:['independent'])
    assert.equal(state.flows.runs[0].attempts[0].status,known?'passed':'finished')
  }
})

test('report-only delivery still requires a fresh check for changes to the tested input', () => {
  const node={...newWorkflowNode('qa',0,0,'w'),expect:'test' as const,testCommand:'npm test',
    requiredFiles:['report.md'],reportFiles:['report.md']}
  const job:Task={id:'qa',kind:'workflow',sessionId:'owner',chatId:'kun',createdAt:1,title:'qa',acceptedSeq:1,status:'completed',
    evidence:{files:[{kind:'files',path:'/w/report.md',seq:10},{kind:'changes',path:'./report.md',seq:9,tool:'write'},
      {kind:'changes',path:'/w/report.md',seq:8,tool:'edit'}],fileIndexes:[0],filesChecked:['report.md'],fileTimes:[3],
      exits:[{command:'npm test',code:0,seq:5,callId:'shell',finishedAt:1}],endSeq:14,reason:'completed'}}
  assert.equal(settlement(node,job).status,'passed')
  for (const tool of ['edit','write'] as const) {
    job.evidence!.files.push({kind:'changes',path:'src/index.js',seq:7,tool})
    assert.equal(settlement(node,job).status,'finished')
    job.evidence!.files.pop()
  }
  job.evidence!.files.push({kind:'changes',path:'docs/report.md',seq:7,tool:'edit'})
  assert.equal(settlement(node,job).status,'finished')
  job.evidence!.exits.push({command:'npm test',code:0,seq:11,callId:'repeat',finishedAt:4})
  assert.equal(settlement(node,job).status,'passed')
})

test('pinned and selected tests request and forward only matching native failures with shareable assertion details', () => {
  const command='npm test'
  const details='Expected 4 but got 2'
  const test={command,verdict:'failed' as const,details}
  const exit={command,code:1,seq:5,callId:'test'}
  const proof={files:[],exits:[exit],test}
  for (const testCommand of [undefined,command]) {
    const node={...newWorkflowNode('qa',0,0,'w'),expect:'test' as const,testCommand}
    assert.doesNotMatch(testInstructions(node),/JSON|末行/)
    assert.match(testInstructions(node),/原生前台/)
    if (testCommand) assert.ok(testInstructions(node).includes(command))
    const basic=['核验命令 · '+command]
    assert.deepEqual(repairEvidence(node,proof),[...basic,'失败断言 · '+details])
    assert.deepEqual(repairEvidence(node,{...proof,ambiguous:true}),basic)
    assert.deepEqual(repairEvidence(node,{...proof,exits:[{...exit,code:0}]}),basic)
    assert.deepEqual(repairEvidence(node,{...proof,test:{...test,details:'password=fixture-only'}}),basic)
    assert.deepEqual(repairEvidence(node,{...proof,test:{...test,verdict:'passed'}}),basic)
    if (testCommand) assert.deepEqual(repairEvidence(node,{...proof,test:{...test,command:'other'}}),basic)
  }
})

test('automatic retests recheck the repair for this failure until a send intent exists', () => {
  for (const mode of ['legacy','verified','confirmed','sent','absent']) for (const claimed of [false,true]) {
    if (mode==='sent' && !claimed) continue
    const wf = graph(['qa','fix'],[])
    Object.assign(wf.nodes[0],{expect:'test',testCommand:'npm test',rework:{repairNodeId:'fix',maxRounds:2}})
    wf.nodes[1].expect='file'
    const qa = attempt('qa')
    qa.status='failed'
    const fix = attempt('fix')
    fix.rework={phase:'repair',failedAttemptId:qa.id,round:1}
    const active = run(qa,fix)
    const pending = attempt('qa',2)
    pending.status='claimed'
    pending.rework={phase:'retry',failedAttemptId:qa.id,round:1}
    if (claimed) active.attempts.push(pending)
    if (mode==='confirmed') active.confirmations.push({nodeId:'fix',attemptId:fix.id,confirmed:true,at})
    const failure:Task={id:qa.id,kind:'workflow',workflowId:wf.id,nodeId:'qa',chatId:'kun',sessionId:'qa',title:'qa',
      status:'completed',acceptedSeq:1,createdAt:1,evidence:{endSeq:5,reason:'completed',files:[],
        exits:[{code:1,command:'npm test',seq:3,callId:'native'}]}}
    const tasks=[failure]
    if (mode!=='absent') tasks.push({...failure,nodeId:'fix',sessionId:'fix',id:fix.id,evidence:{
      endSeq:7,reason:'completed',exits:[],files:[{kind:'files',seq:5,path:'board.html'}],
      ...(mode==='verified'?{filesChecked:['board.html'],fileIndexes:[0]}:{})}})
    if (mode==='sent') tasks.push({...failure,id:pending.id,status:'accepted',evidence:undefined})
    const state={tasks,flows:{workflows:[wf],runs:[active],templates:[]}} as unknown as KunState
    const valid = mode==='verified' || mode==='confirmed'
    assert.deepEqual(plan(state).map(c=>c.node.id),valid?['qa']:[],mode)
    assert.equal(fix.status,valid||mode==='sent'?'passed':'finished')
    assert.equal(qa.status,'failed')
    if (!valid && mode!=='sent') {
      if (claimed) assert.equal(pending.status,'blocked')
      assert.deepEqual(plan(state),[])
    }
    if (mode==='sent') assert.equal(pending.status,'running')
  }
})
