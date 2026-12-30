import { formatSessionReferenceMention, SESSION_REFERENCE_SCHEME } from '@deepseek-ai/dsh-session-reference/grammar'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { readableTitle } from '../src/shared/self-reference.js'
import { artifact } from '../src/host/artifacts.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { authored, installAgent, sessionChoices } from '../src/host/agent.js'
import { MemoryStore } from '../src/memory/store.js'
import { apply } from '../src/host/index.js'
import { Catalog } from '../src/host/directory.js'
import { reconcileTask, literalContext, originalReply } from '../src/host/history.js'
import { Store } from '../src/host/store.js'
import { Tasks } from '../src/host/tasks.js'
import { plan, repairEvidence, recheckReplyGates, resolveHandoff, settlement, Workflows } from '../src/host/workflows.js'
import type { Directory, KunState, Task } from '../src/shared/protocol.js'
import { checkFollowUp, resolveRecipient } from '../src/shared/routing.js'
import {
  applyWorkflowAction, emptyWorkflow, latestAttempt, newWorkflowEdge, newWorkflowNode,
  type WorkflowAttempt, type WorkflowDefinition,
} from '../src/workflow/model.js'

const workspace = 'fixture-workspace'
const sessionId = 'fixture-session'
const at = '2030-01-01T00:00:00.000Z'
const request = 'fixture-request'
const task = (status: Task['status'], extra: Partial<Task> = {}): Task => ({
  id: request, chatId: 'fixture-kun', sessionId, workspaceId: workspace, title: 'Synthetic task',
  kind: 'workflow', status, createdAt: 1, ...extra,
})
const node = (id: string) => ({
  ...newWorkflowNode(id, 0, 0, workspace),
  title: id, prompt: 'Synthetic task for ' + id, target: { kind: 'existing', sessionId } as const,
})
const graph = (id: string, nodes: WorkflowDefinition['nodes']): WorkflowDefinition => ({
  ...emptyWorkflow(id, id, workspace), nodes,
})
const attempt = (nodeId: string, status: WorkflowAttempt['status']): WorkflowAttempt => ({
  id: nodeId + '-attempt-1', nodeId, number: 1, startedAt: at, status,
})
const stateOf = (workflow: WorkflowDefinition, attempts: WorkflowAttempt[] = []): KunState => ({
  active: 'fixture-kun', chats: [{ id: 'fixture-kun', title: 'Fixture', createdAt: 1 }],
  flowRevision: 0, history: [], tasks: [], events: [],
  flows: { workflows: [workflow], templates: [], runs: [{ workflowId: workflow.id, status: 'running', attempts, confirmations: [] }] },
})
const event = (seq: number, type: SessionEvent['type'], data: unknown): SessionEvent =>
  ({ seq, time: seq, type, data }) as SessionEvent
const toolResult = (seq: number, callSeq: number, turn: number, callId: string, meta?: {path:string;diffs?:{path:string;oldText:string;newText:string}[]}): SessionEvent => ({
  ...event(seq, 'tool/result', { turn, step: 1, message: { toolCallId: callId, isError: false }, meta }),
  surfaceOp: 'append', sourceEventSeqs: [callSeq],
}) as SessionEvent

test('same-name routing requires a binding and preserves the stable target after rename', () => {
  const row = (id: string, workspaceId: string, title: string) => ({
    id, workspaceId, title, updatedAt: 0, running: false, live: false, blank: false,
  })
  const project = (id: string) => ({ id, name: id, path: '/' + id })
  const target = { sessionId, workspaceId: workspace }
  const directory: Directory = {
    workspaces: [project(workspace), project('other')],
    sessions: [row(sessionId, workspace, 'duplicate'), row('different-session', 'other', 'duplicate')],
  }
  assert.throws(() => resolveRecipient(directory, '@duplicate review'), /同名/)
  const tasks = [task('completed', {title:'核对十分钟分享总时长'})]
  assert.deepEqual(sessionChoices(directory,tasks,undefined,'SCISK 核对 十分钟分享 开场').map(s=>s.id),[sessionId])
  assert.deepEqual(sessionChoices(directory,tasks,undefined,'OTHER').map(s=>s.id),['different-session'])
  assert.deepEqual(sessionChoices(directory,tasks,'other','总时长'),[])
  assert.equal(sessionChoices(directory,tasks,undefined,'duplicate').length,2)
  assert.equal(sessionChoices(directory,[],undefined,'总时长').length,0)
  assert.equal(resolveRecipient(directory, '@duplicate review', target).row?.id, sessionId)
  assert.equal(resolveRecipient(directory, '@[other/duplicate] review', target).row?.id,'different-session')
  directory.sessions[0].title = 'renamed'
  assert.equal(resolveRecipient(directory, 'continue', target).row?.id, sessionId)
  directory.sessions.shift()
  assert.throws(() => resolveRecipient(directory, '@duplicate review', target), /不可访问/)
})

test('an explicit ID or project-qualified name outranks a different binding that merely has that title', () => {
  const row = (id: string, workspaceId: string, title: string) => ({
    id, workspaceId, title, updatedAt: 0, running: false, live: false, blank: false,
  })
  const target = { sessionId, workspaceId: workspace }
  const directory: Directory = {
    workspaces: [
      { id: workspace, name: 'Fixture', path: '/fixture' },
      { id: 'other', name: 'Other', path: '/other' },
    ],
    sessions: [row(sessionId, workspace, 'different-session'), row('different-session', 'other', 'Deliverable')],
  }
  assert.equal(resolveRecipient(directory, '@different-session review', target).row?.id,'different-session')
  directory.sessions[0].title = 'Other/Deliverable'
  assert.equal(resolveRecipient(directory, '@[Other/Deliverable] review', target).row?.id,'different-session')
})

test('a persisted send intent is not claimed again after recovery', () => {
  const state = stateOf(graph('root', [node('first')]))
  const first = plan(state)
  assert.equal(first.length, 1)
  const id = first[0].attempt.id
  assert.equal(plan(state)[0].attempt.id, id)
  state.tasks.push(task('unknown', { id }))
  assert.equal(plan(state).length, 0)
  assert.equal(state.flows.runs[0].attempts.length, 1)
})

test('retargeting a blocked node keeps its prompts, project and any recorded native acceptance immutable', () => {
  const flow=graph('blocked',[node('stop')])
  const active=stateOf(flow,[attempt('stop','blocked')]).flows
  const row={...node('stop'),target:{kind:'existing' as const,sessionId:'other'}}
  const edit=(update:Partial<typeof row>)=>applyWorkflowAction(active,{
    type:'edit', workflowId:flow.id, workflow:graph(flow.id,[{...row,...update}]),
  })
  assert.deepEqual(edit({}).workflows[0].nodes[0].target,row.target)
  assert.throws(()=>edit({prompt:'Changed task'}),/已派发/)
  assert.throws(()=>edit({workspaceId:'different'}),/已派发/)
  active.runs[0].attempts[0].status='unknown'
  assert.throws(()=>edit({}),/已派发/)
  Object.assign(active.runs[0].attempts[0],{status:'blocked',receiptId:'accepted'})
  assert.throws(()=>edit({}),/已派发/)
})

test('a failed leaf in a nested workflow can reach the parent failure edge', () => {
  const parent = { ...node('parent'), target: { kind: 'subflow', workflow: graph('nested', [node('leaf')]) } } as const
  const root = graph('root', [parent, node('recover')])
  root.edges = [{ ...newWorkflowEdge('parent-failed', 'parent', 'recover'), condition: 'failure' }]
  const state = stateOf(root, [attempt('parent', 'running'), attempt('leaf', 'failed')])
  assert.deepEqual(plan(state).map(claim => claim.node.id), ['recover'])
})

test('an automatic retry at a subflow entry keeps the parent handoff, while the repair stays separate', () => {
  const check = {...node('check'),rework:{ repairNodeId:'repair', maxRounds:2 }}
  const child = graph('nested',[check,node('repair')])
  const parent = { ...node('parent'), target:{kind:'subflow' as const,workflow:child} }
  const root = graph('root',[node('source'),parent])
  root.edges = [{...newWorkflowEdge('documents','source','parent'),transfer:['files']}]
  const source = attempt('source','passed')
  const state = stateOf(root,[source])
  const first = plan(state)[0].attempt
  assert.deepEqual(first.handoffs,{documents:source.id})
  first.status='failed'
  const repair = plan(state)[0].attempt
  assert.equal(repair.nodeId,'repair')
  assert.deepEqual(repair.handoffs,{})
  repair.status='passed'
  const retry=plan(state)[0].attempt
  assert.equal(retry.nodeId,'check')
  assert.equal(retry.number,2)
  assert.deepEqual(retry.handoffs,first.handoffs)
  assert.equal(plan(state).length,1)
  assert.equal(state.flows.runs[0].attempts.filter(a=>a.nodeId==='check').length,2)
})

test('retrying a nested workflow cannot pass on evidence from its old child attempt', () => {
  const parent = { ...node('parent'), target: { kind: 'subflow', workflow: graph('nested', [node('leaf')]) } } as const
  const state = stateOf(graph('root', [parent]), [attempt('parent', 'passed'), attempt('leaf', 'passed')])
  try {
    state.flows = applyWorkflowAction(state.flows, {
      type: 'retry', workflowId: 'root', nodeId: 'parent', attemptId: 'parent-attempt-1',
    })
  } catch (error) {
    // Rejecting a container retry is safe if the UI exposes child-level retry.
    assert.match(String(error), /子工作流|不可重试/)
    return
  }
  const claimed = plan(state)
  assert.equal(claimed.some(claim => claim.node.id === 'leaf' && claim.attempt.id !== 'leaf-attempt-1'), true)
  assert.notEqual(latestAttempt(state.flows.runs[0], 'parent')?.status, 'passed')
})

test('a schedule-turn shell exit cannot satisfy the same command for a waiting workflow goal', () => {
  const command = 'printf fixture'
  const check = { ...node('check'), expect: 'test' as const, testCommand: command }
  const goal = { id: 'fixture-goal', phase: 'active' }
  const events = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { kind: 'user', rpcId: request }, content: [{ type: 'text', text: 'Run the fixture check' }] }),
    event(3, 'goal/change', { turn: 1, operation: 'create', goal }),
    event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    event(5, 'turn/start', { turn: 2 }),
    event(6, 'user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run scheduled unrelated check' }] }),
    event(7, 'tool/call', { turn: 2, step: 1, name: 'bash', callId: 'other-call', arguments: JSON.stringify({ command }) }),
    toolResult(8, 7, 2, 'other-call'),
    event(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    event(10, 'turn/start', { turn: 3 }),
    event(11, 'user/message', { source: { kind: 'goal', goalId: goal.id }, content: [] }),
    event(12, 'goal/change', { turn: 3, operation: 'update', goal: { ...goal, phase: 'complete' } }),
    event(13, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
  const evidence = { files: [], exits: [{ command, code: 0, seq: 8, callId: 'other-call' }] }
  const reconciled = reconcileTask(task('running', { evidence }), events)
  assert.equal(reconciled.status, 'completed')
  assert.equal(settlement(check, reconciled).status, 'finished')
})

test('a file modification gate needs a successful edit or write from this turn, not an unrelated workspace diff', () => {
  const edit = { ...node('edit'), expect:'changes' as const }
  const events = [
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'user/message', { source:{kind:'user',rpcId:request},content:[{type:'text',text:'Modify UI'}] }),
    event(2, 'tool/call', { turn:1, step:1, name:'edit', callId:'edit-ui' }),
    toolResult(3,2,1,'edit-ui',{path:'ui.ts',diffs:[{path:'ui.ts',oldText:'before',newText:'after'}]}),
    event(4, 'workspace/changes', {turn:1}),
    event(5, 'turn/end', { turn:1, reason:{kind:'completed'} }),
  ]
  const original = task('running',{acceptedSeq:0})
  const matched = reconcileTask(original,events)
  assert.deepEqual(matched.evidence!.files.map(f=>f.path),['ui.ts'])
  // Older saved attempts may still contain whole-workspace references.
  matched.evidence!.files.unshift({kind:'changes',path:'other.ts',seq:4,index:0})
  assert.deepEqual(settlement(edit,matched).result?.references,[{kind:'changes',label:'Changes · ui.ts',reference:request+'#1'}])
  const saved = matched.evidence!.files.map((f,i)=>({kind:f.kind,label:f.path,reference:request+'#'+i}))
  assert.deepEqual(resolveHandoff([matched],saved,['changes']).map(item => item.file?.path),['ui.ts'])
  assert.throws(()=>resolveHandoff([matched],saved.slice(0,1),['changes']),/缺少所选交付/)
  assert.equal(settlement(edit,matched).status,'passed')
  assert.equal(settlement({...edit,expect:'file'},matched).status,'finished')
  const missing = reconcileTask(original,events.filter(e=>e.type!=='tool/call'))
  missing.evidence!.files.push({kind:'changes',path:'ui.ts',seq:3,index:0})
  assert.equal(settlement(edit,missing).status,'finished')
})

test('an existing draft cannot follow a retry into another Session', () => {
  const original = {...attempt('n','passed'), sessionId}
  const target = {sessionId,workspaceId:workspace}
  const pin = {workflowId:'group',nodeId:'n',attemptId:original.id}
  const {flows} = stateOf(graph('group',[node('n')]),[original])
  checkFollowUp(flows,pin,target)
  flows.runs[0].retries = ['n']
  assert.throws(()=>checkFollowUp(flows,pin,target), /已重试/)
  flows.runs[0].retries = []
  flows.runs[0].attempts.push({...original,id:'retry',sessionId:'new-session'})
  assert.throws(()=>checkFollowUp(flows,pin,{...target,sessionId:'new-session'}), /已重试/)
  assert.throws(()=>checkFollowUp(flows,pin,target), /已重试/)
})

test('a matched native shell call and its durable result still satisfy the configured test', () => {
  const command = 'printf fixture'
  const check = { ...node('check'), expect: 'test' as const, testCommand: command }
  const events = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { kind: 'user', rpcId: request }, content: [{ type: 'text', text: 'Run the fixture check' }] }),
    event(3, 'tool/call', { turn: 1, step: 1, name: 'bash', callId: 'owned-call', arguments: JSON.stringify({ command }) }),
    toolResult(4, 3, 1, 'owned-call'),
    event(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  // The hook runs before the result is appended, when the journal offset is 4.
  const evidence = { files: [], exits: [{ command, code: 0, seq: 4, callId: 'owned-call' }] }
  const reconciled = reconcileTask(task('running', { evidence }), events)
  assert.equal(settlement(check, reconciled).status, 'passed')
})

test('reply gates rely on the recipient reply, not incidental shell failures or unrequested test annotations', () => {
  const upstream=node('step')
  const wf=graph('root',[upstream,node('required'),node('alternative'),node('ended')])
  wf.edges=[
    newWorkflowEdge('one','step','required'),
    {...newWorkflowEdge('two','step','alternative'),condition:'any'},
    {...newWorkflowEdge('three','step','ended'),condition:'finish'},
  ]
  const exit={command:'sh check.sh',code:7,callId:'own',seq:4}
  for (const negative of ['exit','verdict','none']) {
    const active=attempt('step','running')
    const state=stateOf(wf,[active])
    state.tasks.push(task('completed',{id:active.id,acceptedSeq:1,evidence:{
      files:[],endSeq:7,replySeq:6,reason:'completed',review:negative==='verdict'?'failed':undefined,
      exits:negative==='exit'?[exit,{...exit,command:'pwd',code:0,seq:5,callId:'other'}]:[],
    }}))
    const claims=plan(state).map(claim=>claim.node.id)
    assert.deepEqual(claims,['required','alternative','ended'])
    assert.equal(active.status,'passed')
    assert.equal(active.result?.references?.[0]?.kind,'reply')
  }
})

test('recovery checks the matching native test result on pending dependencies without overriding confirmations or replaying accepted work', () => {
  const wf=graph('scope',[{...node('a'),expect:'test',testCommand:'sh check.sh'},node('b'),node('c')])
  wf.edges=[newWorkflowEdge('ab','a','b'),newWorkflowEdge('ac','a','c')]
  for (const mode of ['paused','claimed','confirmed','delivered']) {
    const up=attempt('a','passed')
    const sent=attempt('c','passed')
    const state=stateOf(wf,[up,sent])
    const run=state.flows.runs[0]
    run.status='paused'
    state.tasks.push(task('completed',{id:up.id,acceptedSeq:1,workflowId:wf.id,nodeId:up.nodeId,evidence:{
      endSeq:6,replySeq:5,reason:'completed',files:[],exits:[{command:'sh check.sh',seq:4,code:7,callId:'native'}],
    }}),task('completed',{id:sent.id,acceptedSeq:1}))
    if (mode==='claimed') run.attempts.push({...attempt('b','claimed'),handoffs:{ab:up.id}})
    if (mode==='confirmed') run.confirmations.push({nodeId:'a',attemptId:up.id,confirmed:true,at})
    if (mode==='delivered') run.attempts.push(attempt('b','passed'))
    const original=structuredClone(state)
    recheckReplyGates(state)
    recheckReplyGates(state)
    if (mode==='delivered'||mode==='confirmed') assert.deepEqual(state,original)
    else {
      assert.equal(up.status,'finished')
      assert.equal(sent.status,'passed')
      if (mode==='claimed') assert.equal(latestAttempt(run,'b')?.status,'blocked')
    }
    run.status='running'
    assert.deepEqual(plan(state).map(c=>c.node.id),mode==='confirmed'?['b']:[])
  }
})

test('an unconfirmed send blocks automated work competing for the same Session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-dispatch-review-'))
  const db = new Store(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const signal = new AbortController().signal
  db.change(state => Object.assign(state, stateOf(graph('root', [node('next')])), { tasks: [task('unknown')] }))
  let sends = 0
  const tasks = new Tasks({
    db, signal, ctx: { on() {}, agents: { get: () => undefined }, sessionController: { prompt() { sends++ } } },
    accessible: async () => true, assertTarget: async () => {},
  } as unknown as Catalog)
  const workflows = new Workflows(tasks)
  workflows.wake()
  await setImmediate()
  await Promise.all(tasks.running)
  assert.equal(sends, 0)
  assert.equal(db.read().tasks.length,1)
})

test('a failed workspace initialization closes both stores, preserving the existing file', async t => {
  const dir = mkdtempSync(join(tmpdir(),'kun-init-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(join(dir,'kun'))
  writeFileSync(join(dir,'kun','workspace'),'existing file')
  const closeState = t.mock.method(Store.prototype,'close')
  const closeMemory = t.mock.method(MemoryStore.prototype,'close')
  await assert.rejects(apply({profileContext:{dir}} as unknown as Context), /EEXIST|ENOTDIR/)
  assert.equal(closeState.mock.callCount(),1)
  assert.equal(closeMemory.mock.callCount(),1)
  assert.equal(readFileSync(join(dir,'kun','workspace'),'utf8'),'existing file')
})

test('a pause during the final workspace check does not create an orphan Session', async t => {
  const dir = mkdtempSync(join(tmpdir(),'kun-new-target-'))
  const db = new Store(dir)
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})})
  const flow = graph('new-target',[{...node('new'),target:{kind:'new'}}])
  db.change(s=>Object.assign(s,stateOf(flow)))
  let creates=0, checks=0
  const catalog=new Catalog({
    on(){},workspaceRegistry:{list:()=>[],archivedSessionIds:[],get:()=>({ id:workspace })},
    sessionController:{create(){creates++}},
  } as unknown as Context,db,dir,new AbortController().signal)
  catalog.accessible=async()=>{
    if (++checks===2) db.change(s=>{s.flows.runs[0].status='paused'})
    return true
  }
  const tasks=new Tasks(catalog)
  new Workflows(tasks).wake()
  await setImmediate()
  await Promise.all(tasks.running)
  assert.equal(checks,2)
  assert.equal(creates,0)
  assert.equal(db.read().flows.runs[0].attempts[0].status,'claimed')
})

test('a pause or upstream retry during final target validation blocks native submission', async t => {
  for (const operation of ['pause','retry']) {
    const dir = mkdtempSync(join(tmpdir(), 'kun-preflight-'))
    const db = new Store(dir)
    t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }) })
    const flow = graph('race',[node('a'),node('b')])
    flow.edges.push(newWorkflowEdge('input','a','b'))
    const upstream = attempt('a','passed')
    db.change(s=>Object.assign(s,stateOf(flow,[upstream])))
    let checks = 0
    const sent:string[] = []
    const tasks = new Tasks({
      db, signal:new AbortController().signal, accessible:async()=>true, owner:()=>({id:workspace}),
      list:async()=>({workspaces:[{id:workspace}],sessions:[{workspaceId:workspace,id:sessionId}]}),
      async assertTarget() {
        if (++checks === 2) db.change(state=>{
          if (operation==='pause') state.flows.runs[0].status='paused'
          else state.flows.runs[0].retries=['a']
        })
      },
      ctx:{ on(){}, agents:{get:()=>undefined}, sessionController:{
        async prompt({requestId}:{requestId:string}) { sent.push(requestId); throw Error('Missing reply') },
      } },
    } as unknown as Catalog)
    const runs = new Workflows(tasks)
    runs.wake()
    await setImmediate()
    await Promise.all(tasks.running)
    assert.equal(checks,2)
    assert.deepEqual(sent,[])
    assert.equal(db.read().tasks.length,0)
    const id=latestAttempt(db.read().flows.runs[0],'b')!.id
    if (operation==='pause') {
      db.change(s=>{s.flows.runs[0].status='running'})
      runs.wake()
      await setImmediate()
      await Promise.all(tasks.running)
      assert.deepEqual(sent,[id])
    }
  }
})

test('a live reply cannot advance an edge until the native journal flush succeeds', async t => {
  const dir = mkdtempSync(join(tmpdir(),'kun-flush-'))
  const db = new Store(dir)
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})})
  const flow = graph('flush',[node('a'),node('b')])
  flow.edges.push(newWorkflowEdge('input','a','b'))
  const baseline=stateOf(flow,[{...attempt('a','running'),id:request}])
  baseline.tasks.push(task('running',{workflowId:flow.id,nodeId:'a',unconfirmed:true}))
  db.change(s=>Object.assign(s,baseline))
  let durable=false
  const live={seq:5, readEvents:async()=>[
    event(1,'turn/start',{turn:1}),
    event(2,'user/message',{source:{kind:'user',rpcId:request},content:[]}),
    event(3,'assistant/message',{turn:1,message:{content:[{type:'text',text:'final answer'}]}}),
    event(4,'turn/end',{turn:1,reason:{kind:'completed'}}),
  ]}
  const tasks=new Tasks({db,signal:new AbortController().signal,ctx:{on(){},
    sessions:{get:()=>live,flush:async()=>durable},agents:{get:()=>undefined},
  }} as unknown as Catalog)
  await assert.rejects(tasks.reconcile(sessionId),/确认写入/)
  assert.equal(db.read().tasks[0].status,'running')
  assert.equal(db.change(plan).length,0)
  durable=true
  await tasks.reconcile(sessionId)
  assert.equal(db.read().tasks[0].status,'completed')
  assert.equal(db.read().tasks[0].unconfirmed,undefined)
  assert.deepEqual(db.change(plan).map(c=>c.node.id),['b'])
})

test('concurrent identical sends share one native attempt even when the receipt is lost', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-send-review-'))
  const db = new Store(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const signal = new AbortController().signal
  const directory: Directory = {
    workspaces: [{ id: workspace, name: 'Fixture', path: dir }],
    sessions: [{ id: sessionId, workspaceId: workspace, title: 'Target', updatedAt: 0, running: false, live: false, blank: true }],
  }
  let sends = 0
  const tasks = new Tasks({
    db, signal, list: async () => directory, ensureChat:async()=>{}, assertTarget: async () => {}, owner:()=>({id:workspace}),
    ctx: {
      on() {},
      sessionController: {
        async prompt(payload: { sessionId: string }) {
          assert.equal(payload.sessionId, db.read().active)
          sends++
          throw new Error('Fixture transport loss before a response')
        },
      },
    },
  } as unknown as Catalog)
  const input = {
    id: '00000000-0000-4000-8000-000000000001', chatId: db.read().active, text: 'Send fixture',
    mode: 'queue' as const, target: { sessionId, workspaceId: workspace },
  }
  await Promise.all([tasks.send(input), tasks.send(input)])
  assert.equal((await tasks.send(input)).status, 'unknown')
  assert.equal(sends, 1)
  assert.deepEqual(db.read().tasks[0].binding,input.target)
  assert.equal(db.read().tasks.length, 1)
  await assert.rejects(tasks.send({ ...input, text: 'Different text' }), /其他内容/)
  assert.equal(tasks.withdraw(input.id), false)
  const late = {...input,id:'00000000-0000-4000-8000-000000000002',text:'Withdraw this delayed dispatch'}
  const eventual = tasks.send(late)
  assert.equal(tasks.withdraw(late.id),true)
  await assert.rejects(eventual,/撤回/)
  assert.equal(sends,1)
  await assert.rejects(tasks.send({ ...late,id:crypto.randomUUID(), text:input.text+'  ',confirmedReceipts:[input.id] }), /相同委托/)
  const separate = { ...late, id:crypto.randomUUID() }
  await assert.rejects(tasks.send(separate), /待核对的回执/)
  await assert.rejects(tasks.send({ ...separate, confirmedReceipts:[late.id] }), /待核对的回执/)
  assert.equal(sends,1)
  await tasks.send({ ...separate, confirmedReceipts:[input.id] })
  assert.equal(sends,2)
})

test('a restored workflow cannot transfer a previously persisted whole-workspace change', async () => {
  const ref = { kind:'changes', seq:4, index:0, path:'unrelated.ts' } as const
  const catalog = {
    owner: () => ({ id:workspace }),
    assertTarget: async () => {},
    ctx: {
      sessions:{ get:()=>({readEvents:async()=>[event(4,'workspace/changes',{turn:1})]}) },
      get:()=>({ summary:()=>({files:[{path:ref.path}]}) }),
    },
  } as unknown as Catalog
  await assert.rejects(artifact(catalog, sessionId, ref, task('sending')), /工作区快照/)
})

test('the receiver cannot obtain a file receipt when either grant changes before EOF', async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'kun-eof-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,'note.txt'),'synthetic')
  const ref={seq:1,kind:'files',path:'note.txt'} as const
  const events=[{...event(1,'deliverables/presented',{turn:1,files:[{path:ref.path}]}),time:Date.now()+100}]
  for(const change of ['none','source','role','chat','workspace','chat-ok']) {
    let active='k', copying=false, issued=0, enabled=true
    const hidden=new Set<string>()
    const chat=['chat','workspace','chat-ok'].includes(change)
    const receiver=task('sending',{sessionId:chat?'k':'recipient',kind:chat?'chat':'dispatch',workspaceId:'other'})
    const catalog={
      signal:new AbortController().signal,
      owner:(id:string,check?:string)=>check==='current' && hidden.has(id) ? undefined :
        {id:id===sessionId?workspace:'other',path:dir},
      db:{read:()=>({active})},
      async accessible(){
        if(copying && change==='chat') active='different'
        if(copying && change==='workspace') enabled=false
        return true
      },
      currentWorkspace:()=>enabled ? {id:'other'} : undefined,
      async assertTarget(target:{sessionId:string}){
        if(!copying || target.sessionId!=='recipient') return
        if(change==='source') hidden.add(sessionId)
        if(change==='role') hidden.add('recipient')
      },
      ctx:{sessions:{get:()=>({readEvents:async()=>events})},fileUploads:{
        async uploadStream({data}:{data:AsyncIterable<Uint8Array>}){
          for await(const chunk of data) {
            assert.equal(Buffer.from(chunk).toString(),'synthetic')
            copying=true
          }
          issued++
          return {receiptId:'synthetic'}
        },
      }},
    } as unknown as Catalog
    const result=artifact(catalog,sessionId,ref,receiver)
    const allowed=change==='none' || change==='chat-ok'
    if(allowed) assert.equal((await result).receiptId,'synthetic',change)
    else await assert.rejects(result,/归档|变化|项目/,change)
    assert.ok(copying,change)
    assert.equal(issued,allowed?1:0,change)
  }
})

test('historical file evidence does not transfer replacement bytes as its original delivery', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kun-delivery-review-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'review.txt')
  writeFileSync(path, 'Original delivery')
  utimesSync(path, new Date('2029-12-31T23:59:59Z'), new Date('2029-12-31T23:59:59Z'))
  const events = [
    { ...event(1, 'deliverables/presented', { turn: 1, files: [{ path: 'review.txt' }] }), time: Date.parse('2030-01-01') },
  ]
  let uploads = 0
  let staged = 0
  let changeDuringRead = false
  const catalog = {
    owner: () => ({ id: workspace, path: dir }),
    assertTarget: async () => {},
    ctx: {
      sessions: { get: () => ({ readEvents: async () => events }) },
      fileUploads: {
        async uploadStream({ data }: { data: AsyncIterable<Uint8Array> }) {
          uploads++
          for await (const chunk of data) {
            assert.equal(Buffer.from(chunk).toString(), 'Original delivery')
            if (changeDuringRead) writeFileSync(path,'Rewritten')
          }
          staged++
          return { receiptId: 'fixture-receipt' }
        },
      },
    },
  } as unknown as Catalog
  const ref = { seq: 1, kind: 'files', path: 'review.txt' } as const
  const receiver = task('sending',{sessionId:'fixture-destination'})
  assert.equal((await artifact(catalog, sessionId, ref)).text, 'Original delivery')
  let checks = 0
  await assert.rejects(artifact(catalog, sessionId, ref, receiver, () => ++checks < 2), /暂停/)
  assert.equal(uploads,1)
  changeDuringRead = true
  await assert.rejects(artifact(catalog, sessionId, ref, receiver), /原文件/)
  assert.equal(uploads,2)
  writeFileSync(path, 'Later unrelated content')
  utimesSync(path, new Date('2031-01-01'), new Date('2031-01-01'))
  await assert.rejects(artifact(catalog, sessionId, ref, receiver), /原文件|失效|原件|历史/)
  assert.equal(uploads, 2)
  assert.equal(staged, 0)
})

const archivedId = 'fixture-archived' as SessionId
test('an archived kun rejects a newly submitted native generation retry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-client-review-'))
  const db = new Store(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  db.change(state => { state.chats.push({ id: archivedId, title: 'Archived fixture', createdAt: 1, archivedAt: 2 }) })
  const subscriptions = new Map<string, (...args: unknown[]) => unknown>()
  const catalog = {
    db, excluded: new Set([archivedId]),
    ctx: {
      on(key: string, listener: (...args: unknown[]) => unknown) { subscriptions.set(key, listener) },
      effect() {},
      agents: { list: () => [] },
    },
  } as unknown as Catalog
  await installAgent(catalog, {} as MemoryStore)
  const gate = subscriptions.get('agent/pre-step')!
  const message = { role: 'user', source: { kind: 'retry', rpcId: 'new-retry-from-another-window' }, content: [] }
  const agent = { id: archivedId, session: { readEvents: async () => [], surface: { nodes: [] } } }
  const decision = await gate({ agent, messages: [message], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [message] })) as { kind: string; messages?: unknown[] }
  assert.ok(decision.kind === 'reject' || decision.messages?.length === 0, 'New native retry escaped the archive gate.')
})

test('a Session moved into a native Superagent role is hidden and no longer accepts dispatch', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kun-client-review-')))
  const db = new Store(dir)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const movedId = 'fixture-repurposed' as SessionId
  const path = join(dir, 'project')
  mkdirSync(path)
  const workspace = { id: 'fixture-project', defaultEnvironmentId:'e', title: 'Fixture workspace',
    getSessionHeaders: () => [sessionId, movedId].map(id => ({ id, agentPreset: 'standard' })) }
  const projection = (id: string) => ({ kind: 'sequenced', values: { agentPreset: id === movedId ? 'dsh-superagent-worker' : 'standard' } })
  const ctx = {
    workspaceRegistry: { environments:{mainDirectory:()=>path,get:()=>({id:'e',resources:[{path}]})}, list: () => [workspace], get: () => workspace, archivedSessionIds: [] },
    sessions: {get: () => undefined},
    sessionProjections: { getProjectionsFromCache: (header: {id:string}) => projection(header.id) },
    sessionController: {
      list: async () => ({ items: [sessionId, movedId].map(id => ({ sessionId: id })) }),
      projections: async ({ sessionId }: { sessionId: SessionId }) => projection(sessionId),
    },
  } as unknown as Context
  const catalog = new Catalog(ctx, db, dir, new AbortController().signal)
  assert.deepEqual((await catalog.list()).sessions.map(row => row.id), [sessionId])
  await catalog.assertTarget({ sessionId, workspaceId: workspace.id })
  await assert.rejects(catalog.assertTarget({ sessionId: movedId, workspaceId: workspace.id }), /不可访问/)
})

test('native collaboration preserves the recipient reply, while a different untracked user RPC still conflicts', () => {
  const check = { ...node('review'), expect:'review' as const }
  for (const kind of ['agent-message', 'team-message', 'user']) {
    const result = reconcileTask(task('running'), [
      event(1,'turn/start',{turn:1}),
      event(2,'user/message',{source:{kind:'user',rpcId:request},content:[]}),
      event(3,'user/message',{source:{kind,rpcId:'other',senderSessionId:'other-agent'},content:[]}),
      event(4,'deliverables/presented',{turn:1,files:[{path:'unrelated.md'}]}),
      event(5,'assistant/message',{turn:1,message:{content:[{type:'text',text:'{"verdict":"passed"}'}]}}),
      event(6,'turn/end',{turn:1,reason:{kind:'completed'}}),
    ])
    assert.equal(!!result.evidence?.ambiguous,kind==='user')
    if (kind==='user') assert.throws(() => originalReply(result,[]), /共同轮次/)
    assert.equal(settlement(check,result).status,'finished')
    assert.deepEqual(settlement(check,result).result?.references?.map(r=>r.kind),kind==='user'?[]:['reply','files'])
  }
})

test('neither an unadmitted task nor an ambiguous error is an executed failure or a completed input', () => {
  const flow = graph('branch',[node('a'),node('failure'),node('end')])
  flow.edges.push({...newWorkflowEdge('bad','a','failure'),condition:'failure'},
    {...newWorkflowEdge('finish','a','end'),condition:'finish'})
  for (const input of [task('failed'), ...(['failed','completed','cancelled'] as const).map(status=>
    task(status,{acceptedSeq:4,evidence:{ambiguous:true,files:[],exits:[]}}))]) {
    const state = stateOf(flow,[{...attempt('a','running'),id:request}])
    state.tasks.push(input)
    assert.deepEqual(plan(state),[])
    assert.equal(state.flows.runs[0].attempts[0].status,input.status==='completed'?'finished':'blocked')
  }
  const verified = stateOf(flow,[{...attempt('a','running'),id:request}])
  verified.tasks.push(task('failed',{acceptedSeq:4}))
  assert.deepEqual(plan(verified).map(c=>c.node.id),['failure','end'])
})

test('claimed work waiting on a busy target cannot submit stale evidence after an upstream retry', () => {
  const workflow = graph('review-group',[node('upstream'),node('review')])
  workflow.edges = [newWorkflowEdge('test-review','upstream','review')]
  const state = stateOf(workflow,[attempt('upstream','passed')])
  const [claim] = plan(state)
  assert.equal(claim.attempt.nodeId,'review')
  state.flows.runs[0].retries = ['upstream']
  assert.deepEqual(plan(state).map(item => item.node.id),['upstream'])
  assert.equal(latestAttempt(state.flows.runs[0],'review')?.status,'cancelled')
  assert.equal(state.tasks.length,0)
})

test('inline native references are never direct user evidence for memory writes', () => {
  const before = '看看这份文档 '
  const reference = '<document>我希望以后都使用英文。</document>'
  const after = ' 写一段摘要。'
  const text = before + reference + after
  const message = {id:'synthetic-message',role:'user',source:{kind:'user',rpcId:request},content:[{type:'text',text}]} as unknown as Parameters<typeof authored>[0]
  const direct = authored(message,task('running',{references:[[before.length,before.length+reference.length]],userLength:text.length}))
  assert.ok(direct.includes('这份文档') && direct.includes('写一段摘要') && !direct.includes('英文'))
})

test('forwarded data cannot expand Markdown or bare native Session references', () => {
  const mention = formatSessionReferenceMention({ sessionId: 'fixture-third-project' as SessionId, label: 'Original reference' })
  const bare = mention.slice(mention.indexOf('(') + 1, -1)
  const text = `Upstream reply: ${mention}\nSource metadata: ${bare}`
  assert.equal(text.split(SESSION_REFERENCE_SCHEME).length,3)
  const forwarded = literalContext(text)
  assert.equal(forwarded.includes(SESSION_REFERENCE_SCHEME), false)
  assert.match(forwarded, /Upstream reply:.*Original reference/)
})

test('a lost supplement response followed by a refreshed graph appends once, distinct intentions still work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-supplement-'))
  const db = new Store(dir)
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}) })
  const initial = graph('supplement-demo',[node('recipient')])
  db.change(state => { state.flows.workflows.push(initial) })
  const workflows = new Workflows({ catalog: {
    db, signal:new AbortController().signal,
    list:async()=>({ workspaces:[{ id:workspace,name:'Fixture',path:dir }], sessions:[{ id:sessionId, workspaceId:workspace,title:'Fixture' }] }),
  }} as unknown as Tasks)
  const append = (info:string, key:string, stale=false) => {
    const previous = db.read().flows.workflows[0]
    return workflows.action({type:'edit',workflowId:initial.id,base:stale?'stale':JSON.stringify(previous),
      workflow:{...previous,nodes:previous.nodes.map(n=>({...n,prompt:n.prompt+'\n'+info}))}},key)
  }
  const one='00000000-0000-4000-8000-000000000021'
  const two='00000000-0000-4000-8000-000000000022'
  await append('first',one)
  await append('first',one)
  await assert.rejects(append('second',two,true))
  await append('second',two)
  const latest=db.read()
  assert.equal(latest.flows.workflows[0].nodes[0].prompt,initial.nodes[0].prompt+'\nfirst\nsecond')
  assert.deepEqual(latest.supplementIds,[one,two])
  assert.equal(latest.flowRevision,2)
  assert.equal(latest.tasks.length,0)
})
test('directory treats missing roles as unknown and isolates stale and unreadable preset cells without replay',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'kun-review-directory-')))
  const db=new Store(dir)
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})})
  const ids=['ptc','worker','old-worker','old-ptc','none','empty','error','fail','import','live','live-error']
  const w={id:'alpha',defaultEnvironmentId:'e',title:'Alpha',
    getSessionHeaders:()=>ids.map(id=>({id,...(id!=='import' && {agentPreset:'ptc'})}))}
  let replays=0
  const snapshot=(id:string)=>{
    if (id==='none') return undefined
    if (id==='empty') return {values:{}}
    if (id==='fail' || id==='live-error') throw Error('unreadable')
    if (id==='error') return {values:{agentPreset:'ptc'},meta:{agentPreset:{error:true}}}
    return {values:{agentPreset:id.endsWith('worker') ? 'dsh-superagent-worker':id==='import'?null:'ptc'}}
  }
  const ctx={
    workspaceRegistry:{environments:{mainDirectory:()=>dir,get:()=>({id:'e',resources:[{path:dir}]})},list:()=>[w],get:()=>w,archivedSessionIds:[]},
    sessions:{get:(id:string)=>id.startsWith('live')?{id}:undefined},
    sessionProjections:{
      getProjectionsFromCache:(h:{id:string},keys:string[],options?:{acceptLowerFormatVersion:boolean})=>{
        if (keys.includes('workingDirectory')) return {values:{workingDirectory:dir,workingDirectoryHost:null}}
        assert.deepEqual(keys,['agentPreset'])
        return h.id.startsWith('old-') && !options?.acceptLowerFormatVersion ? undefined:snapshot(h.id)
      },
      getProjections:({id}:{id:string})=>snapshot(id),
    },
    sessionController:{
      list:async()=>({items:ids.map(sessionId=>({sessionId}))}),
      projections:async({sessionId}:{sessionId:string})=>{replays++;return {kind:'sequenced',...snapshot(sessionId)}},
    },
  } as unknown as Context
  const catalog=new Catalog(ctx,db,dir,new AbortController().signal)
  const directory=await catalog.list()
  assert.equal(replays,0)
  assert.deepEqual(directory.sessions.map(s=>s.id),['ptc','old-ptc','import','live'])
  assert.deepEqual(directory.unverified,[{workspaceId:'alpha',count:5}])
  await assert.rejects(catalog.assertTarget({workspaceId:w.id,sessionId:'empty'}),/不可访问/)
  await catalog.assertTarget({workspaceId:w.id,sessionId:'import'})
  assert.equal(replays,2)
})
test('optional typed test evidence supplies details, but never replaces a matching durable exit',()=>{
  const command='node check.mjs'
  const details='期望 2，实际 1'
  const check={...node('verify'),expect:'test' as const,testCommand:command}
  const review={...node('review'),expect:'review' as const}
  function received(code:number|null,verdict?:'passed'|'failed') {
    return reconcileTask(task('running',{evidence:{files:[],exits:code==null?[]:[{seq:4,code,callId:'check',command}],
      ...(verdict && {test:{command,verdict,details}})}}),[
      event(1,'turn/start',{turn:1}),
      event(2,'user/message',{source:{kind:'user',rpcId:request},content:[]}),
      event(3,'tool/call',{turn:1,step:1,name:'bash',callId:'check',arguments:JSON.stringify({command})}),
      toolResult(5,3,1,'check'),
      event(6,'assistant/message',{turn:1,message:{content:[{type:'text',text:'检查结果已交付。'}]}}),
      event(7,'turn/end',{turn:1,reason:{kind:'completed'}}),
    ])
  }
  const actual=received(1,'failed')
  assert.equal(settlement(check,actual).status,'failed')
  assert.deepEqual(repairEvidence(check,actual.evidence),['核验命令 · '+command,'失败断言 · '+details])
  assert.equal(settlement(check,received(0,'failed')).status,'finished')
  assert.equal(settlement(check,received(null,'passed')).status,'finished')
  assert.equal(settlement(check,received(0)).status,'passed')
  assert.equal(settlement(check,received(3)).status,'failed')
  assert.equal(settlement(review,received(0,'passed')).status,'finished')
})

test('only the reviewer’s typed conclusion settles an independent review',()=>{
  const review={...node('review'),expect:'review' as const}
  const flow=graph('review-gate',[review,{...node('release'),delivery:true}])
  flow.edges=[newWorkflowEdge('success','review','release')]
  const evaluate=(text:string,conclusion?:'passed'|'failed')=>{
    const item=reconcileTask(task('running',{evidence:{files:[],exits:[],review:conclusion}}),[
      event(1,'turn/start',{turn:1}),
      event(2,'user/message',{source:{kind:'user',rpcId:request},content:[]}),
      event(3,'assistant/message',{turn:1,message:{content:[{type:'text',text}]}}),
      event(4,'turn/end',{turn:1,reason:{kind:'completed'}}),
    ])
    const verdict=settlement(review,item)
    const state=stateOf(flow,[{...attempt(review.id,verdict.status),...verdict}])
    return {status:verdict.status,planned:plan(state).map(c=>c.node.id)}
  }
  for (const text of ['{"verdict":"passed"}','> {"verdict":"failed"}','无需改动','通过'])
    assert.deepEqual(evaluate(text),{status:'finished',planned:[]})
  assert.deepEqual(evaluate('结算科目完整。','passed'),{status:'passed',planned:['release']})
  assert.deepEqual(evaluate('缺少凭证。','failed'),{status:'failed',planned:[]})
})

test('activity labels display native mention names before truncation and read legacy fragments without resolving links',()=>{
  const mention=formatSessionReferenceMention({sessionId:sessionId as SessionId,label:'A 需求] \\ 目录'})
  const original=mention+' 交付原件'
  assert.equal(readableTitle(original),'@A 需求] \\ 目录 交付原件')
  assert.equal(readableTitle(mention.slice(0,-5)),'@A 需求] \\ 目录')
  assert.equal(readableTitle('说明 '+mention.split('](').at(-1)!.slice(0,-1)),'说明 会话引用')
  assert.equal(readableTitle('Markdown [A](https://example.test)'),'Markdown [A](https://example.test)')
  assert.ok(original.includes(SESSION_REFERENCE_SCHEME))
  const start=mention.indexOf(SESSION_REFERENCE_SCHEME)
  for (let i=start;i<start+SESSION_REFERENCE_SCHEME.length+4;i++)
    assert.equal(readableTitle(mention.slice(0,i)),'@A 需求] \\ 目录')
  for (const label of ['@[A](dsh-other','@[A](desk','@[B](docs)','@[B](https://example.test)','dsh-ses'])
    assert.equal(readableTitle(label),label)
})
