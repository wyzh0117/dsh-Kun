import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord } from '@deepseek-ai/dsh-schedule'
import { assertAutomationTarget, assertAutomationWorkflow, installAutomation, prepareAutomationTarget, projectAutomation } from '../src/host/automation.js'
import type { AutomationPreview, Task } from '../src/shared/protocol.js'
import { modelContext } from './model-fixture.js'
import { plan, Workflows } from '../src/host/workflows.js'
import { Store } from '../src/host/store.js'
import type { Tasks } from '../src/host/tasks.js'
import { applyWorkflowAction, emptyWorkflow, newWorkflowNode, type WorkflowDefinition } from '../src/workflow/model.js'

const projectId = 'fixture-project'
const targetId = 'fixture-session'
const scheduleId = 'fixture-schedule' as ScheduleCatalogEntry['id']
const startAt = Date.parse('2030-01-01T00:00:00.000Z')
const date = (seconds: number) => new Date(startAt + seconds * 1000).toISOString()

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'kun-automation-test-'))
  const db = new Store(directory)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const controller = new AbortController()
  t.after(() => controller.abort())
  let clock = startAt
  t.mock.method(Date, 'now', () => clock)
  const kun = db.read().active as ScheduleDeliveryRecord['targetSessionId']
  const schedule: ScheduleCatalogEntry = {
    id: scheduleId, title: 'Native fixture', prompt: 'Original provider prompt', kind: 'every',
    everySeconds: 60, scheduledAt: date(60), updatedAt: date(0), status: 'active',
    target: { kind: 'session', sessionId: kun }, involvedSessionIds: [kun],
  }
  const graph: WorkflowDefinition = {
    ...emptyWorkflow('template-graph', 'Template graph', projectId),
    nodes: [{ ...newWorkflowNode('node', 0, 0, projectId), title: 'Inspect fixture', prompt: 'Do original work',
      target: { kind: 'existing', sessionId: targetId } }],
  }
  db.change(state => {
    state.flows.templates.push({ id: 'template', name: 'Fixture template', versions: [{ version: 1, at: date(0), workflow: graph }] })
  })
  let native: ScheduleCatalogEntry = schedule
  let permission = 'workspace-write'
  let model = 'chosen'
  const selections = new Map<string, string>()
  const efforts = new Map<string, string>()
  const unavailable = new Set<string>()
  let available=true
  let approval = 'on-request'
  let composition = 'fixture-plugins'
  const records: ScheduleDeliveryRecord[] = []
  let events: unknown[] = []
  let missingHistory = 0
  let missingCatalogAt = 0
  const handlers = new Map<string, () => void>()
  let pending: Promise<unknown> | undefined
  let wakes = 0
  let visible = true
  const ordinarySession = { id: targetId, workspaceId: projectId, title: 'Fixture Session', updatedAt: 0, running: false, live: true, blank: false }
  const selectable = [ordinarySession, { ...ordinarySession, id: 'other-fixture-session', title: 'Other Fixture Session' }]
  const sessions=new Map([kun,...selectable.map(s=>s.id)].map(id=>[id,{
    get seq(){return events.length},readEvents:async()=>structuredClone(events),
  }]))
  const tasks = {
    catalog: {
      db, signal: controller.signal,
      list: async () => ({ workspaces: [{ id: projectId, name: 'Fixture', path: directory }], sessions: visible ? selectable : [] }),
      assertTarget: async () => { if (!visible) throw new Error('目标已失权。') },
      ctx: {
        agents:{ get:(id:string)=>({session:sessions.get(id),
          model:{current:()=>({provider:'fixture',model:selections.get(id)??model,reasoningEffort:efforts.get(id)})}}) },
        llm: {...modelContext({provider:'fixture',model:'chosen'}).llm,isModelInCatalog:async(_provider:string,id:string)=>available && !unavailable.has(id)},
        sessions: { get: () => ({ readEvents: () => events }) },
        on: (event: string, listener: () => void) => handlers.set(event, listener),
        get(name: string) {
          if (name === 'agentPresets') return { readDocument: async () => ({content:composition}) }
          if (name === 'schedule') return {
            catalog: async () => {
              if (missingCatalogAt>0 && --missingCatalogAt===0) throw Error('原生计划短暂不可读')
              return [native]
            },
            history: async () => {
              if (missingHistory > 0) { missingHistory--; throw Error('回执短暂不可读') }
              return { id: scheduleId, records: records.toReversed() }
            },
          }
          if (name === 'permissionPresets') return {
            resolve: (sandbox: string) => ({ name: sandbox === 'full' ? 'Full Access' : 'Workspace Write', sandbox, approval }),
          }
        },
        sessionController: { projections: async ({sessionId}:{sessionId:string}) => ({
          kind: 'sequenced', values: {modelSelection:{next:{provider:'fixture',model:selections.get(sessionId) ?? model}}, permissions: { currentValue: permission }, agentPreset: 'standard' },
        }) },
      },
    },
    track<T>(operation: Promise<T>) { pending = operation; return operation },
  } as unknown as Tasks
  const workflows = { wake() { wakes++ } } as unknown as Workflows
  let api = installAutomation(tasks, workflows)
  const settled = async () => { await pending; await setImmediate() }
  const flush = async () => {
    handlers.get('schedule/changed')!()
    await settled()
  }
  return {
    db, tasks, schedule, get wakes() { return wakes },
    request: (input: object) => api.request(input),
    failCatalogAt(count:number) { missingCatalogAt=count },
    failReads(count: number) { missingHistory = count },
    select(route:string) {model=route}, selections, selectable, efforts, unavailable,
    available(value:boolean) {available=value},
    businessEvents(input: unknown[]) { events = input },
    permission(value: string) { permission = value },
    approval(value: string) { approval = value },
    composition(value: string) { composition = value },
    denyTarget() { visible = false },
    restart(seconds: number) { clock = startAt + seconds * 1000; api = installAutomation(tasks, workflows) },
    async authorize(mode: 'draft' | 'run' = 'draft', options:object={}) {
      const preview = await api.request({ action: 'preview', templateId: 'template', scheduleId, mode, ...options }) as AutomationPreview
      await api.request({ action: 'bind', token: preview.token, confirmed: true })
      return preview
    },
    changeTemplate(changes: Partial<WorkflowDefinition['nodes'][number]>) {
      db.change(state => {
        const template = state.flows.templates[0]
        const current = template.versions.at(-1)!
        template.versions.push({ version: current.version + 1, at: new Date(clock).toISOString(),
          workflow: { ...current.workflow, nodes: current.workflow.nodes.map(node => ({ ...node, ...changes })) } })
      })
    },
    async edit(patch: Partial<ScheduleCatalogEntry>) {
      native = { ...native, ...patch } as ScheduleCatalogEntry
      await flush()
    },
    async deliver(options: { id: string; occurrence: number; acknowledged: number; next?: number; prompt?: string; notify?: false }) {
      const receipt = {
        messageId: options.id as ScheduleDeliveryRecord['messageId'],
        targetSessionId: kun,
        scheduledAt: date(options.occurrence),
        deliveredAt: date(options.acknowledged),
        prompt: options.prompt ?? schedule.prompt,
      }
      records.push(receipt)
      if (options.next) events.push({ type:'agent/inbox/spliced', data:{ inserted:[{
        source:{kind:'schedule'}, id:options.id, content:[{type:'text',text:'reminders_json: '+JSON.stringify([{
          schedule_id:scheduleId, occurrence_at:receipt.scheduledAt, reminder_prompt:receipt.prompt,
        }])}],
      }] } })
      native = { ...native, lastDelivery: receipt, updatedAt: receipt.deliveredAt,
        scheduledAt: options.next === undefined ? native.scheduledAt : date(options.next) }
      if (options.notify !== false) await flush()
    },
    flush, settled,
    unbind: () => api.request({ action: 'unbind', scheduleId }),
  }
}

test('an authorized native Kun receipt launches one same-project instance and keeps its authorized version even after display changes', async t => {
  const app = fixture(t)
  await app.deliver({ id: 'pre-bind', occurrence: 5, acknowledged: 6 })
  assert.equal(app.db.read().flows.workflows.length, 0)
  const preview = await app.authorize('run')
  assert.equal(preview.schedule.target, '当前 Kun 对话')
  assert.equal(preview.nodes[0].permission, 'Workspace Write')
  app.changeTemplate({ title: 'Layout-compatible title', x: 10 })
  await app.deliver({ id: 'timed-1', occurrence: 60, acknowledged: 61, next: 120 })
  await app.flush()
  const state = app.db.read()
  assert.equal(state.flows.workflows.length, 1)
  assert.equal(state.flows.workflows[0].template?.version, 1)
  assert.equal(state.flows.workflows[0].nodes[0].target.kind, 'existing')
  assert.equal(state.flows.runs[0].status, 'running')
  assert.equal(state.automation?.receipts.length, 1)
  assert.ok(app.wakes > 0)
  const workflow = state.flows.workflows[0]
  const runId=state.flows.runs[0].id
  assert.ok(runId)
  const leaf = workflow.nodes[0]
  assert.doesNotThrow(() => assertAutomationWorkflow(state, { ...workflow, nodes: [{ ...leaf, x: 20 }] }, runId))
  assert.throws(() => assertAutomationWorkflow(state, { ...workflow, nodes: [{ ...leaf, prompt: 'Unapproved prompt' }] }, runId), /已授权/)
  assert.throws(() => assertAutomationWorkflow(state, { ...workflow, nodes: [{ ...leaf, target: { kind: 'new' } }] }, runId), /已授权/)
  assert.doesNotThrow(() => assertAutomationWorkflow(state, { ...workflow, id: 'manual-copy', nodes: [{ ...leaf, prompt: 'Manual edit' }] }, runId))
  await assertAutomationTarget(app.tasks, state.flows.workflows[0].id, targetId,runId)
  app.permission('full')
  await assert.rejects(assertAutomationTarget(app.tasks, state.flows.workflows[0].id, targetId,runId), /权限已变化/)
  await app.deliver({ id: 'timed-2', occurrence: 120, acknowledged: 121, next: 180 })
  assert.equal(app.db.read().flows.workflows.length, 1)
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /权限/)
})

test('a same-name preset cannot change the approval policy of an authorized recipient', async t => {
  const app = fixture(t)
  await app.authorize('run')
  app.approval('never')
  await app.deliver({ id: 'changed', occurrence: 60, acknowledged: 61, next: 120 })
  assert.equal(app.db.read().flows.runs.length, 0)
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /权限/)
})

test('a changed Agent configuration with the same ID requires a new grant', async t => {
  const app = fixture(t)
  await app.authorize('run')
  app.composition('fixture-plugins-with-added-tools')
  await app.deliver({ id: 'changed', occurrence: 60, acknowledged: 61, next: 120 })
  assert.equal(app.db.read().flows.runs.length, 0)
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /权限/)
})

test('two schedules sharing a native message have separate receipts', async t => {
  const app = fixture(t)
  await app.authorize()
  app.db.change(s => {
    s.automation!.receipts.push({ scheduleId:'other', messageId:'group', mode:'draft', version:1,
      workflowId:'other-draft',workspaceId:projectId, targets:[] })
  })
  await app.deliver({ id:'group', occurrence:60, acknowledged:61, next:120 })
  await app.flush()
  assert.deepEqual(app.db.read().automation?.receipts.map(row => row.scheduleId), ['other', scheduleId])
  assert.equal(app.db.read().flows.workflows.length, 1)
})

test('draft-only grants preserve the approved instructions until rebound', async t => {
  const app = fixture(t)
  await app.authorize()
  await app.deliver({ id: 'before-edit', occurrence: 60, acknowledged: 61, next: 120 })
  app.changeTemplate({ prompt: 'Changed instructions' })
  await app.deliver({ id: 'after-edit', occurrence: 120, acknowledged: 121, next: 180 })
  assert.equal(app.db.read().flows.workflows.length, 2)
  assert.equal(app.db.read().flows.runs.length, 0)
  assert.equal(app.db.read().flows.workflows[1].nodes[0].prompt, 'Do original work')
  assert.equal(app.db.read().flows.workflows[0].template?.version, 1)
  await app.authorize()
  await app.deliver({ id: 'after-reauthorization', occurrence: 180, acknowledged: 181, next: 240 })
  assert.deepEqual(app.db.read().flows.workflows.map(workflow => workflow.template?.version), [1, 1, 2])
  await app.unbind()
  await app.deliver({ id: 'after-unbind', occurrence: 240, acknowledged: 241, next: 300 })
  assert.equal(app.db.read().flows.workflows.length, 3)
})

test('unidentified manual receipts do not trigger, offline and online native occurrences both do', async t => {
  const app = fixture(t)
  await app.authorize()
  await app.deliver({ id: 'manual', occurrence: 25, acknowledged: 26 })
  assert.equal(app.db.read().flows.workflows.length, 0)
  app.restart(70)
  await app.deliver({ id: 'offline-occurrence', occurrence: 60, acknowledged: 71, next: 120 })
  assert.equal(app.db.read().flows.workflows.length, 1)
  await app.deliver({ id: 'new-online-occurrence', occurrence: 120, acknowledged: 121, next: 180 })
  assert.deepEqual(app.db.read().automation?.receipts.map(receipt => receipt.messageId), ['offline-occurrence','new-online-occurrence'])
})

test('startup catches up an offline native receipt already in the journal without waiting for an event', async t => {
  const app = fixture(t)
  await app.authorize()
  await app.deliver({ id: 'offline', occurrence: 60, acknowledged: 65, next: 120, notify: false })
  app.restart(70)
  await app.settled()
  assert.equal(app.db.read().automation?.bindings[0].nextAt, date(120))
  assert.equal(app.db.read().flows.workflows.length, 1)
  await app.deliver({ id: 'online', occurrence: 120, acknowledged: 121, next: 180 })
  assert.deepEqual(app.db.read().automation?.receipts.map(receipt => receipt.messageId), ['offline','online'])
})

test('startup uses only the latest confirmed native batch after multiple missed intervals', async t => {
  const app = fixture(t)
  await app.authorize()
  await app.deliver({ id: 'offline', occurrence: 60, acknowledged: 65, next: 120, notify: false })
  await app.deliver({ id: 'unsynced-online', occurrence: 120, acknowledged: 121, next: 180, notify: false })
  app.restart(70)
  await app.settled()
  const state = app.db.read()
  assert.equal(state.automation?.bindings[0].blocked, undefined)
  assert.equal(state.automation?.bindings[0].nextAt, date(180))
  assert.equal(state.flows.workflows.length, 1)
  await app.deliver({ id: 'verified-online', occurrence: 180, acknowledged: 181, next: 240 })
  assert.deepEqual(app.db.read().automation?.receipts.map(receipt => receipt.messageId), ['unsynced-online','verified-online'])
})

test('native edits and invalid historical prompt snapshots fail closed', async t => {
  const app = fixture(t)
  await app.authorize()
  await app.edit({ prompt: 'New native instruction', updatedAt: date(10) })
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /规则或目标/)
  await app.authorize()
  await app.deliver({ id: 'wrong-snapshot', occurrence: 60, acknowledged: 61, next: 120, prompt: 'Wrong native instruction' })
  assert.equal(app.db.read().flows.workflows.length, 0)
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /无法核对/)
})

test('an accessible new recipient cannot inherit an existing automatic grant', async t => {
  const app = fixture(t)
  await app.authorize('run')
  app.changeTemplate({ target: { kind: 'existing', sessionId: 'other-fixture-session' } })
  await app.deliver({ id: 'new-receiver', occurrence: 60, acknowledged: 61, next: 120 })
  assert.equal(app.db.read().flows.runs.length, 1)
  assert.deepEqual(app.db.read().flows.runs[0].workflow?.nodes[0].target, {kind:'existing',sessionId:targetId})
  await app.authorize('run')
  app.denyTarget()
  await app.deliver({ id: 'lost-access', occurrence: 120, acknowledged: 121, next: 180 })
  assert.equal(app.db.read().flows.runs.length, 1)
  assert.match(app.db.read().automation?.bindings[0].blocked ?? '', /失权|可访问/)
})

test('a transient history error does not advance the cursor and a later notification recovers once', async t => {
  const app=fixture(t)
  await app.authorize('run')
  app.failReads(1)
  await app.deliver({id:'first',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().automation?.bindings[0].nextAt,date(60))
  assert.equal(app.db.read().flows.runs.length,0)
  await app.flush()
  await app.flush()
  await app.deliver({id:'second-copy',occurrence:60,acknowledged:70,next:120})
  const state=app.db.read()
  assert.equal(state.flows.runs.length,1)
  assert.equal(state.automation?.bindings[0].blocked,undefined)
  assert.equal(state.automation?.receipts[0].messageId,'first')
})

test('overlap notifies every skipped period, including a paused run, until a stop or completion',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  app.db.change(s=>{s.flows.runs[0].status='paused'})
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180})
  await app.deliver({id:'three',occurrence:180,acknowledged:181,next:240})
  const state=app.db.read()
  const rows=state.automation!.receipts
  assert.deepEqual(rows.map(r=>r.outcome),['started','skipped','skipped'])
  for(const row of rows.slice(1)) {
    assert.match(row.notice!,/Native fixture.*已跳过.*暂停.*下次计划/)
    assert.equal(row.previousRunId,state.flows.runs[0].id)
  }
  assert.notEqual(rows[1].notice,rows[2].notice)
  app.db.change(s=>{s.flows.runs[0].status='stopped'})
  await app.deliver({id:'four',occurrence:240,acknowledged:241,next:300})
  assert.equal(app.db.read().flows.runs.length,2)
})

test('S04 a missed scan records every confirmed skip during a paused period, without filling gaps',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  app.db.change(s=>{s.flows.runs[0].status='paused'})
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180,notify:false})
  await app.deliver({id:'manual',occurrence:150,acknowledged:151,notify:false})
  await app.deliver({id:'four',occurrence:240,acknowledged:241,next:300})
  await app.flush()
  const {flows,automation}=app.db.read()
  assert.equal(flows.runs.length,1)
  assert.deepEqual(automation!.receipts.map(r=>[r.messageId,r.outcome]),
    [['one','started'],['two','skipped'],['four','skipped']])
  for (const row of automation!.receipts.slice(1)) {
    assert.equal(row.previousRunId,flows.runs[0].id)
    assert.match(row.notice!,/已跳过.*暂停/)
  }
  assert.notEqual(automation!.receipts[1].notice,automation!.receipts[2].notice)
  assert.equal(automation!.bindings[0].nextAt,date(300))
})

test('S04 stopping a ticket does not release a serial plan until its unknown delivery is settled',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'first',occurrence:60,acknowledged:61,next:120})
  const [claim]=app.db.change(plan)
  app.db.change(s=>{
    s.tasks.push({id:claim.attempt.id,sessionId:targetId,chatId:s.active,kind:'workflow',ticketId:claim.runId,
      workflowId:claim.workflowId,nodeId:'node',workspaceId:projectId,title:'prior',status:'unknown',unconfirmed:true,createdAt:startAt})
    s.flows=applyWorkflowAction(s.flows,{type:'stop',workflowId:claim.workflowId,runId:claim.runId})
  })
  await app.deliver({id:'next',occurrence:120,acknowledged:121,next:180})
  const rows=projectAutomation(app.db.read(),await app.tasks.catalog.list())!.receipts
  assert.deepEqual(rows.map(r=>r.outcome),['stopped','skipped'])
  assert.match(rows[1].notice!,/回执/)
  app.db.change(s=>{
    delete s.tasks[0].unconfirmed
    s.tasks[0].status='cancelled'
  })
  await app.deliver({id:'later',occurrence:180,acknowledged:181,next:240})
  assert.deepEqual(app.db.read().automation!.receipts.map(r=>r.outcome),['started','skipped','started'])
})

test('authorized parallel periods get distinct tickets and honor fresh or scoped targets',async t=>{
  const app=fixture(t)
  const flow=app.db.read().flows.templates[0].versions[0].workflow
  flow.nodes[0].target={kind:'auto'}
  app.db.change(s=>s.flows.workflows.push(flow))
  await app.authorize('run',{workflowId:flow.id,parallel:true})
  app.db.change(s=>{s.flows.workflows[0].nodes[0].prompt='Unapproved change'})
  for(const occurrence of [60,120]) await app.deliver({id:String(occurrence),occurrence,acknowledged:occurrence+1,next:occurrence+60})
  const runs=app.db.read().flows.runs
  assert.equal(runs.length,2)
  assert.notEqual(runs[0].id,runs[1].id)
  assert.ok(runs.every(run=>run.workflow?.nodes[0].target.kind==='new' && run.workflow.nodes[0].prompt==='Do original work'))
  await app.authorize('run',{workflowId:flow.id,parallel:true,candidates:{node:[targetId]}})
  await app.deliver({id:'third',occurrence:180,acknowledged:181,next:240})
  assert.deepEqual(app.db.read().flows.runs[0].workflow?.nodes[0].target,{kind:'existing',sessionId:targetId})
})

test('each unauthorized period remains visible and only restored permissions authorize later work',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.permission('full')
  for(const occurrence of [60,120]) await app.deliver({id:String(occurrence),occurrence,acknowledged:occurrence+1,next:occurrence+60})
  assert.deepEqual(app.db.read().automation?.receipts.map(r=>r.outcome),['blocked','blocked'])
  assert.equal(app.wakes,0)
  app.permission('workspace-write')
  await app.deliver({id:'approved',occurrence:180,acknowledged:181,next:240})
  assert.equal(app.db.read().automation?.bindings[0].blocked,undefined)
  assert.equal(app.db.read().flows.runs.length,1)
})

test('a normal user message and an unrelated later turn cannot supply scheduled business input',async t=>{
  const app=fixture(t)
  await app.authorize('run',{inputNodeId:'node'})
  await app.deliver({id:'biz',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().automation?.receipts[0].outcome,'waiting')
  const response=[
    {type:'turn/start'},
    {type:'user/message',data:{id:'biz',source:{kind:'user'}}},
    {type:'assistant/message',seq:10,data:{message:{content:[{type:'text',text:'Other turn'}]}}},
    {type:'turn/end',data:{reason:{kind:'completed'}}},
  ]
  app.businessEvents(response)
  await app.flush()
  assert.equal(app.db.read().flows.runs.length,0)
  app.businessEvents([
    {type:'turn/start'},
    {type:'user/message',data:{id:'biz',source:{kind:'schedule'}}},
    {type:'assistant/message',seq:7,data:{message:{content:[{type:'text',text:'Current data'}]}}},
    {type:'turn/end',data:{reason:{kind:'completed'}}},
    ...response,
  ])
  await app.flush()
  const state=app.db.read()
  assert.deepEqual(state.flows.runs[0].inputs,{node:'Current data'})
  assert.equal(state.automation?.receipts[0].inputSeq,7)
  assert.equal(state.automation?.receipts.length,1)
})

for (const order of ['before','after','batch','context']) test('S04 business input excludes unrelated messages but allows native context · '+order,async t=>{
  const app=fixture(t)
  await app.authorize('run',{inputNodeId:'node'})
  await app.deliver({id:'biz',occurrence:60,acknowledged:61,next:120})
  const rows=[{schedule_id:scheduleId,occurrence_at:date(60),reminder_prompt:app.schedule.prompt}]
  const content=[{type:'text',text:'reminders_json: '+JSON.stringify(order==='batch'?[...rows,{...rows[0],schedule_id:'another'}]:rows)}]
  const reminder={type:'user/message',data:{id:'biz',source:{kind:'schedule'},content}}
  const extra={type:'user/message',data:{id:'extra',source:{kind:order==='context'?'runtime-context':'user'}}}
  app.businessEvents([
    {type:'turn/start',data:{turn:3}},
    ...order==='batch'?[reminder]:order==='before'?[extra,reminder]:[reminder,extra],
    {type:'assistant/message',seq:17,data:{turn:3,message:{content:[{type:'text',text:'answer'}]}}},
    {type:'turn/end',data:{turn:3,reason:{kind:'completed'}}},
  ])
  await app.flush()
  const state=app.db.read()
  if (order==='context') assert.deepEqual(state.flows.runs[0].inputs,{node:'answer'})
  else {
    assert.equal(state.flows.runs.length,0)
    assert.equal(state.automation!.receipts[0].outcome,'blocked')
    assert.match(state.automation!.receipts[0].notice!,/归属/)
  }
})

test('a source delivery between occurrences cannot masquerade as an offline native batch',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'external',occurrence:90,acknowledged:91,next:120,notify:false})
  app.businessEvents([{type:'user/message',data:{id:'external',source:{kind:'schedule'},
    content:[{type:'text',text:'[SCHEDULE REMINDER]\nsource_input_json: "extra"'}]}}])
  await app.flush()
  assert.equal(app.db.read().flows.runs.length,0)
  assert.equal(app.db.read().automation?.bindings[0].nextAt,date(60))
  await app.deliver({id:'batch',occurrence:120,acknowledged:121,next:180})
  assert.deepEqual(app.db.read().automation?.receipts.map(r=>r.messageId),['batch'])
})

test('an unreviewed legacy binding remains inert and can be removed without affecting the native plan', async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.db.change(s=>{delete s.automation!.bindings[0].snapshot})
  await app.deliver({id:'old',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().flows.runs.length,0)
  assert.deepEqual(await app.unbind(),{native:'unchanged'})
})

// Drive just the same claim and model preflight as Workflows.dispatch, keeping
// the blocked attempt in the Store. Web tests also cover the actual dispatch.
async function blockedClaim(app: ReturnType<typeof fixture>, reason: RegExp) {
  const [claim]=app.db.change(plan)
  assert.ok(claim)
  const {workflowId,runId,node,attempt}=claim
  await assert.rejects(prepareAutomationTarget(app.tasks,workflowId,runId,node,attempt),{modelBlocked:true,message:reason})
  app.db.change(s=>{
    const saved=s.flows.runs.find(r=>r.id===runId)!.attempts.find(a=>a.id===attempt.id)!
    saved.status='blocked'
    saved.result={modelBlocked:true,summary:'不可用'}
  })
  const state=app.db.read()
  const projected=projectAutomation(state,await app.tasks.catalog.list())!.receipts.at(-1)!
  assert.equal(projected.outcome,'obstructed')
  assert.match(projected.notice!,/Inspect fixture/)
}

test('changing the recorded model blocks just this task and never changes its grant',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.select('different')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  await blockedClaim(app,/模型不匹配/)
  app.select('chosen')
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180})
  assert.equal(app.wakes,2)
  app.select('different')
  const run=app.db.read().flows.runs[0]
  await assert.rejects(assertAutomationTarget(app.tasks,run.workflowId,targetId,run.id),/模型不匹配/)
})

test('a pinned model must be available before creation and still be selected on each new recipient',async t=>{
  const app=fixture(t)
  app.changeTemplate({target:{kind:'new'},model:{provider:'fixture',model:'chosen'},agentPreset:'standard'})
  await app.authorize('run')
  app.available(false)
  for(const occurrence of [60,120]) {
    await app.deliver({id:String(occurrence),occurrence,acknowledged:occurrence+1,next:occurrence+60})
    await blockedClaim(app,/可用目录/)
  }
  assert.equal(app.db.read().tasks.length,0)
  app.available(true)
  await app.deliver({id:'restored',occurrence:180,acknowledged:181,next:240})
  app.db.change(s=>{s.flows.runs[0].attempts.push({nodeId:'node',id:'one',status:'claimed',number:1,startedAt:date(181),sessionId:'new'})})
  const run=app.db.read().flows.runs[0]
  assert.equal(app.wakes,3)
  await assertAutomationTarget(app.tasks,run.workflowId,'new',run.id)
  app.select('different')
  await assert.rejects(assertAutomationTarget(app.tasks,run.workflowId,'new',run.id),/模型或推理/)
})

test('a paused plan cannot consume a new receipt and display edits do not expand or invalidate the grant',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.edit({status:'paused',title:'Revised label',updatedAt:date(1)})
  assert.equal(app.wakes,0)
  await app.edit({status:'active',updatedAt:date(20)})
  await app.deliver({id:'later',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.wakes,1)
  assert.equal(app.db.read().automation!.receipts[0].title,'Revised label')
})

test('a chat switch never moves an existing reminder or its run to the new Kun chat',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  const previous=app.db.read().active
  app.db.change(s=>{
    s.chats[0].archivedAt=startAt+4000
    s.chats.push({id:'chat-two',title:'New chat',createdAt:startAt+4000})
    s.active='chat-two'
  })
  await app.deliver({id:'old-chat',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().flows.runs[0].chatId,previous)
  assert.equal(app.db.read().automation?.bindings[0].sessionId,previous)
})

for (const phase of [1,2]) test('transient catalog read '+phase+' leaves the same native occurrence recoverable',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.failCatalogAt(phase)
  await app.deliver({id:'recover',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().automation!.bindings[0].nextAt,date(60))
  assert.equal(app.db.read().automation!.receipts.length,0)
  await app.flush()
  await app.flush()
  assert.equal(app.db.read().flows.runs.length,1)
  assert.equal(app.db.read().automation!.receipts[0].messageId,'recover')
  assert.equal(app.db.read().automation!.bindings[0].blocked,undefined)
})

test('an unbound stopped period remains visible only through a readable historical run',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'record',occurrence:60,acknowledged:61,next:120})
  await app.unbind()
  app.db.change(s=>{
    s.flows.workflows=[]
    s.flows.runs[0].status='stopped'
  })
  const directory=await app.tasks.catalog.list()
  assert.equal(projectAutomation(app.db.read(),directory)?.receipts[0].outcome,'stopped')
  assert.deepEqual(projectAutomation(app.db.read(),{sessions:[],workspaces:[]})?.receipts,[])
  app.db.change(s=>{s.flows.runs[0].inputSource={sessionId:'hidden',workspaceId:'revoked'}})
  assert.deepEqual(projectAutomation(app.db.read(),directory)?.receipts,[])
})

test('S01 a scheduled grant freezes its own route, leaves the draft untouched and respects a manual first run',async t=>{
  const app=fixture(t)
  const flow=app.db.read().flows.templates[0].versions[0].workflow
  flow.nodes[0].target={kind:'new'}
  app.db.change(s=>s.flows.workflows.push(flow))
  const chat=app.db.read().active
  app.selections.set(chat,'scheduled')
  const preview=await app.authorize('run',{workflowId:flow.id})
  assert.match(preview.nodes[0].model!,/fixture.*scheduled/)
  assert.equal(app.db.read().flows.workflows[0].nodes[0].model,undefined)
  app.db.change(s=>{
    s.flows.workflows[0].nodes[0].model={provider:'fixture',model:'manual'}
    s.active='other-chat'
    s.chats.push({id:s.active,title:'Other',createdAt:startAt})
  })
  await app.deliver({id:'timed',occurrence:60,acknowledged:61,next:120})
  const {workflows,runs}=app.db.read().flows
  assert.equal(workflows[0].nodes[0].model?.model,'manual')
  assert.equal(runs[0].workflow?.nodes[0].model?.model,'scheduled')
  assert.equal(runs[0].chatId,chat)
})

test('S02 scheduled first run fills the baseline once and replay cannot start another ticket',async t=>{
  const app=fixture(t)
  const flow=app.db.read().flows.templates[0].versions[0].workflow
  flow.nodes[0].target={kind:'new'}
  app.db.change(s=>s.flows.workflows.push(flow))
  await app.authorize('run',{workflowId:flow.id})
  app.select('later')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  await app.deliver({id:'two',occurrence:60,acknowledged:62,next:120})
  const {workflows,runs}=app.db.read().flows
  assert.equal(runs.length,1)
  assert.equal(workflows[0].nodes[0].model?.model,'chosen')
  assert.equal(runs[0].workflow?.nodes[0].model?.model,'chosen')
})

for(const pool of [true,false]) test('S05 authorization never captures a different ticket’s temporary picker value '+(pool?'pool':'fixed'),async t=>{
  const app=fixture(t)
  const permanent={provider:'fixture',model:'chosen'},temporary={provider:'fixture',model:'temporary'}
  const [first,second]=app.selectable
  if (pool) app.changeTemplate({target:{kind:'auto'}})
  app.selections.set(first.id,temporary.model)
  app.selections.set(second.id,'alternate')
  app.businessEvents([{type:'model/selection',seq:0,data:temporary}])
  app.db.change(s=>s.tasks.push({id:'other-task',chatId:s.active,workspaceId:projectId,sessionId:first.id,
    createdAt:Date.now(),kind:'dispatch',title:'Separate one-off',status:'running',model:temporary,acceptedSeq:1,
    modelSwitch:{from:permanent,original:permanent,selectedSeq:0,temporary:true,phase:'submitting'}}))
  const preview=await app.authorize('run',{...(pool && {candidates:{node:[first.id,second.id]}}),parallel:true})
  assert.match(preview.nodes[0].model!,/chosen/)
  assert.doesNotMatch(preview.nodes[0].model!,/temporary/)
  const grant=app.db.read().automation!.bindings[0]
  assert.deepEqual(grant.targets.find(t=>t.sessionId===first.id)!.route,permanent)
  if(pool) {
    await app.deliver({id:'during',occurrence:60,acknowledged:61,next:120})
    assert.deepEqual(app.db.read().flows.runs[0].workflow!.nodes[0].target,{kind:'existing',sessionId:second.id})
  }
  app.selections.set(first.id,'chosen')
  app.db.change(s=>{
    const one=s.tasks.find(t=>t.id==='other-task')!
    one.status='completed'
    one.modelSwitch!.restored=true
  })
  await app.deliver({id:'after',occurrence:120,acknowledged:121,next:180})
  const authorized=app.db.read().flows.runs[0].workflow!.nodes[0]
  assert.deepEqual(authorized.target,{kind:'existing',sessionId:first.id})
  assert.deepEqual(authorized.model,permanent)
})

test('S05 candidates keep their own grants across periods and constrained selection filters before idle preference',async t=>{
  const app=fixture(t)
  const [first,second]=app.selectable
  app.selections.set(second.id,'alternate')
  const scope={candidates:{node:[first.id,second.id]},parallel:true}
  app.changeTemplate({target:{kind:'auto'}})
  const preview=await app.authorize('run',scope)
  assert.match(preview.nodes[0].model!,/Fixture Session.*chosen.*Other Fixture Session.*alternate/)
  first.running=true
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  first.running=false
  second.running=true
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180})
  const chosen=()=>app.db.read().flows.runs.map(run=>run.workflow!.nodes[0])
  assert.deepEqual(chosen().map(n=>n.model?.model),['chosen','alternate'])
  assert.deepEqual(chosen().map(n=>n.target),[first,second].map(s=>({kind:'existing',sessionId:s.id})))
  app.changeTemplate({modelRequest:{provider:'fixture',model:'chosen'}})
  await app.authorize('run',scope)
  first.running=true
  second.running=false
  await app.deliver({id:'three',occurrence:180,acknowledged:181,next:240})
  assert.deepEqual(chosen()[0].target,{kind:'existing',sessionId:first.id})
  app.selections.set(first.id,'unauthorized')
  await app.deliver({id:'four',occurrence:240,acknowledged:241,next:300})
  assert.equal(chosen()[0].target.kind,'auto')
  assert.equal(app.db.read().automation?.bindings[0].targets.length,2)
})

test('S03 and S04 only a model obstruction finishes a period, while unknown, approval, pause and retry remain busy',async t=>{
  const app=fixture(t)
  const flow=app.db.read().flows.templates[0].versions[0].workflow
  const extra=['independent','any','required','on-failure']
  for (const id of extra) flow.nodes.push({...flow.nodes[0],id,title:id,target:{kind:'new'}})
  flow.edges=[
    {id:'a',from:'node',to:'any',condition:'any',transfer:[]},
    {id:'b',from:'independent',to:'any',condition:'any',transfer:[]},
    {id:'c',from:'node',to:'required',condition:'success',transfer:[]},
    {id:'d',from:'node',to:'on-failure',condition:'failure',transfer:[]},
  ]
  app.db.change(s=>s.flows.workflows.push(flow))
  await app.authorize('run',{workflowId:flow.id})
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  const [a,b]=app.db.change(plan)
  const directory=await app.tasks.catalog.list()
  const first=()=>projectAutomation(app.db.read(),directory)!.receipts[0]
  app.db.change(s=>{
    const [lost,ok]=s.flows.runs[0].attempts
    assert.equal(lost.id,a.attempt.id)
    assert.equal(ok.id,b.attempt.id)
    lost.status='blocked'
    lost.result={modelBlocked:true,summary:'缺模型'}
    ok.status='passed'
  })
  assert.equal(first().outcome,'started')
  const claims=app.db.change(plan)
  assert.deepEqual(claims.map(c=>c.node.id),['any'])
  for (const [i,status] of (['unknown','finished','claimed','running'] as const).entries()) {
    app.db.change(s=>{s.flows.runs[0].attempts[2].status=status})
    assert.equal(first().outcome,'started')
    const occurrence=120+i*60
    await app.deliver({id:status,occurrence,acknowledged:occurrence+1,next:occurrence+60})
    assert.equal(app.db.read().automation!.receipts.at(-1)!.outcome,'skipped')
  }
  app.db.change(s=>{
    const run=s.flows.runs[0]
    run.attempts[2].status='passed'
    run.status='paused'
  })
  assert.equal(first().outcome,'started')
  app.db.change(s=>{
    const run=s.flows.runs[0]
    run.status='running'
    run.retries=['node']
  })
  assert.equal(first().outcome,'started')
  app.db.change(s=>{
    const run=s.flows.runs[0]
    delete run.retries
    s.tasks.push({id:'inflight',ticketId:run.id,kind:'dispatch',chatId:s.active,sessionId:targetId,title:'follow-up',
      createdAt:startAt,status:'unknown',unconfirmed:true})
  })
  assert.equal(first().outcome,'started')
  app.db.change(s=>{
    s.tasks[0].status='completed'
    delete s.tasks[0].unconfirmed
    delete s.flows.runs[0].attempts[0].result?.modelBlocked
  })
  assert.equal(first().outcome,'started')
  app.db.change(s=>{s.flows.runs[0].attempts[0].result!.modelBlocked=true})
  assert.equal(first().outcome,'partial')
  assert.match(first().notice!,/已交付.*independent.*any.*未完成.*缺模型.*required.*on-failure/)
  await app.deliver({id:'new-period',occurrence:360,acknowledged:361,next:420})
  assert.equal(app.db.read().flows.runs.length,2)
  assert.equal(first().outcome,'partial')
  assert.equal(app.db.read().flows.runs[1].attempts.length,3)
})

test('S05 revoking one candidate cannot select it or widen the scope, even for an explicit old-period retry',async t=>{
  const app=fixture(t)
  const [a,b]=app.selectable
  app.changeTemplate({target:{kind:'auto'}})
  await app.authorize('run',{candidates:{node:[a.id]}})
  app.selectable.shift()
  await app.deliver({id:'first',occurrence:60,acknowledged:61,next:120})
  await blockedClaim(app,/候选会话/)
  const original=app.db.read().flows.runs[0]
  const node=original.workflow!.nodes[0], second={...original.attempts[0],number:2}
  await app.authorize('run',{candidates:{node:[b.id]}})
  await assert.rejects(prepareAutomationTarget(app.tasks,original.workflowId,original.id,node,second),/候选会话/)
  app.selectable.push(a)
  const restored=await prepareAutomationTarget(app.tasks,original.workflowId,original.id,node,second)
  assert.equal(restored?.sessionId,a.id)
})

for (const outage of [false,true]) test('S04/S05 a candidate can continue accepted work on another model '+
    (outage?'after recovery':'when chosen at launch'),async t=>{
  const app=fixture(t)
  const {db,tasks}=app
  const flows=new Workflows(tasks)
  flows.wake=()=>{}
  const [first,second]=app.selectable
  app.changeTemplate({target:{kind:'auto'}})
  await app.authorize('run',{candidates:{node:[first.id,second.id]},parallel:true})
  const original=db.read().automation!.bindings[0]
  if (outage) app.unavailable.add('chosen')
  const project={id:projectId,path:tmpdir()}
  Object.assign(tasks.catalog,{accessible:async()=>true,owner:()=>project,currentWorkspace:()=>project})
  Object.assign(tasks.catalog.ctx.llm,{listModels:async()=>['chosen','new'].map(id=>({id,name:id,provider:'fixture'}))})
  const calls:Task[]=[]
  tasks.admit=async(task,_,__,___,commit)=>{
    assert.ok(commit?.())
    calls.push(task)
    return task
  }
  await app.deliver({id:'test',occurrence:60,acknowledged:61,next:120})
  const active=()=>db.read().flows.runs[0]
  const key={workflowId:active().workflowId,runId:active().id,nodeId:'node'}
  const send=async()=>{
    const [claim]=db.change(plan)
    assert.ok(claim)
    await flows['dispatch'](claim)
  }
  await send()
  if (outage) {
    assert.ok(active().attempts[0].result?.modelBlocked)
    app.unavailable.clear()
    await flows.action({...key,type:'retry',attemptId:active().attempts[0].id})
    await send()
  }
  assert.equal(calls.length,1)
  const origin:Task={id:'chat-turn',kind:'chat',status:'running',chatId:db.read().active,
    sessionId:db.read().active,createdAt:startAt,title:'continue'}
  db.change(s=>{
    const task=s.tasks.find(t=>t.id===calls[0].id)!
    delete task.unconfirmed
    task.status='completed'
    task.acceptedSeq=3
    task.evidence={files:[],exits:[],endSeq:6,replySeq:5,reason:'completed'}
    s.tasks.push(origin)
    plan(s)
  })
  assert.equal(active().attempts.at(-1)?.status,'passed')
  first.running=true
  await flows.action({...key,type:'retry',attemptId:calls[0].id,input:'remaining',
    model:{model:'new',authorization:'use new'}},undefined,origin,'use new')
  await send()
  assert.equal(calls.length,2)
  assert.equal(calls[1].sessionId,first.id)
  assert.equal(calls[1].continues,calls[0].id)
  assert.equal(calls[1].model?.model,'new')
  assert.equal(calls[1].ticketId,key.runId)
  assert.equal(active().workflow!.nodes[0].model?.model,'chosen')
  assert.deepEqual(active().workflow!.nodes[0].target,{kind:'existing',sessionId:first.id})
  assert.equal(db.read().flows.workflows[0].nodes[0].target.kind,'auto')
  assert.deepEqual(db.read().automation!.bindings[0].snapshot,original.snapshot)
  assert.deepEqual(db.read().automation!.bindings[0].targets,original.targets)
  await app.deliver({id:'next',occurrence:120,acknowledged:121,next:180})
  assert.deepEqual(active().workflow!.nodes[0].target,{kind:'existing',sessionId:second.id})
})

test('S01 changing the initiating model after preview requires a new review and does not write a draft baseline',async t=>{
  const app=fixture(t)
  app.changeTemplate({target:{kind:'new'}})
  const preview=await app.request({action:'preview',templateId:'template',scheduleId,mode:'run'}) as AutomationPreview
  app.select('changed')
  await assert.rejects(app.request({action:'bind',token:preview.token,confirmed:true}),/已变化/)
  assert.equal(app.db.read().automation,undefined)
  await app.authorize('draft')
  await app.deliver({id:'draft',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().flows.workflows[0].nodes[0].model,undefined)
  assert.equal(app.db.read().flows.runs.length,0)
})

test('S05 inherited route does not constrain candidates, explicit effort does, and an unavailable candidate is absent from reauthorization',async t=>{
  const app=fixture(t)
  const [a,b]=app.selectable
  app.selections.set(b.id,'other')
  app.efforts.set(a.id,'max')
  app.efforts.set(b.id,'high')
  a.running=true
  app.changeTemplate({target:{kind:'auto'},model:{provider:'fixture',model:'chosen'}})
  const scope={candidates:{node:[a.id,b.id]},parallel:true}
  await app.authorize('run',scope)
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  assert.deepEqual(app.db.read().flows.runs[0].workflow!.nodes[0].target,{kind:'existing',sessionId:b.id})
  app.changeTemplate({modelRequest:{reasoningEffort:'max'}})
  const preview=await app.authorize('run',scope)
  assert.match(preview.nodes[0].model!,/指定 max.*other.*不符合指定要求/)
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180})
  assert.deepEqual(app.db.read().flows.runs[0].workflow!.nodes[0].target,{kind:'existing',sessionId:a.id})
  app.efforts.set(b.id,'max')
  app.efforts.set(a.id,'high')
  await app.deliver({id:'three',occurrence:180,acknowledged:181,next:240})
  assert.equal(app.db.read().flows.runs[0].workflow!.nodes[0].target.kind,'auto')
  app.selectable.shift()
  const visible=projectAutomation(app.db.read(),await app.tasks.catalog.list())!
  assert.deepEqual(visible.bindings[0].candidates,{node:[b.id]})
  assert.equal(visible.bindings[0].candidatesUnavailable,true)
  assert.ok(!JSON.stringify(visible).includes(JSON.stringify(a.id)))
})

test('S04 stopping a model-blocked ticket never resurrects it and the next occurrence is independent',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.select('unauthorized')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  await blockedClaim(app,/模型不匹配/)
  const old=app.db.read().flows.runs[0]
  const key={workflowId:old.workflowId,runId:old.id}
  app.db.change(s=>{s.flows=applyWorkflowAction(s.flows,{...key,type:'stop'})})
  app.select('chosen')
  app.restart(100)
  await app.settled()
  assert.throws(()=>applyWorkflowAction(app.db.read().flows,{...key,type:'retry',nodeId:'node',attemptId:old.attempts[0].id}),/已停止/)
  await app.deliver({id:'two',occurrence:120,acknowledged:121,next:180})
  const rows=projectAutomation(app.db.read(),await app.tasks.catalog.list())!.receipts
  assert.deepEqual(rows.map(row=>row.outcome),['stopped','started'])
  assert.notEqual(rows[0].runId,rows[1].runId)
  assert.deepEqual(app.db.change(plan).map(c=>c.runId),[rows[1].runId])
})

test('S04 authorized ticket-only assignment verifies the old selection even when retired and does not rewrite the grant',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  app.unavailable.add('chosen')
  await app.deliver({id:'one',occurrence:60,acknowledged:61,next:120})
  await blockedClaim(app,/可用目录/)
  const prior={provider:'fixture',model:'chosen'}, alternate={provider:'fixture',model:'new'}
  app.db.change(s=>{s.flows.runs[0].assignments={node:{model:alternate,switchFrom:prior}}})
  const run=app.db.read().flows.runs[0]
  await prepareAutomationTarget(app.tasks,run.workflowId,run.id,run.workflow!.nodes[0],run.attempts[0])
  app.select('user-edited')
  await assert.rejects(assertAutomationTarget(app.tasks,run.workflowId,targetId,run.id,'node'),/实际选择已变化/)
  assert.deepEqual(app.db.read().automation!.bindings[0].targets[0].route,prior)
})

test('S02 missing authorized version cannot run the current version instead',async t=>{
  const app=fixture(t)
  const flow=app.db.read().flows.templates[0].versions[0].workflow
  app.db.change(s=>s.flows.workflows.push(flow))
  await app.authorize('run',{workflowId:flow.id})
  app.db.change(s=>{s.flows.workflows[0].version=2})
  await app.deliver({id:'missing',occurrence:60,acknowledged:61,next:120})
  assert.equal(app.db.read().automation!.receipts[0].outcome,'blocked')
  assert.equal(app.db.read().flows.runs.length,0)
})

test('S04 a follow-up with unknown acceptance keeps an otherwise passed ticket busy',async t=>{
  const app=fixture(t)
  await app.authorize('run')
  await app.deliver({id:'first',occurrence:60,acknowledged:61,next:120})
  app.db.change(plan)
  app.db.change(s=>{
    const run=s.flows.runs[0]
    run.attempts[0].status='passed'
    s.tasks.push({id:'later',chatId:s.active,sessionId:targetId,title:'follow-up',createdAt:startAt,status:'unknown',
      kind:'dispatch',followUp:{workflowId:run.workflowId,nodeId:'node',attemptId:run.attempts[0].id}})
  })
  await app.deliver({id:'second',occurrence:120,acknowledged:121,next:180})
  assert.equal(app.db.read().automation!.receipts[1].outcome,'skipped')
  app.db.change(s=>{s.tasks[0].status='completed'})
  await app.deliver({id:'third',occurrence:180,acknowledged:181,next:240})
  assert.equal(app.db.read().automation!.receipts[2].outcome,'started')
})

for (const [name,target,kind,extra,expected] of [
  ['native schedule notice before delivery','next-step','schedule',false,true],
  ['second delivery in the same turn','next-turn','schedule',false,false],
  ['schedule without a known lane',undefined,'schedule',false,false],
  ['ordinary steering remains input','next-step','user',false,false],
  ['unrecognized context producer','next-step','unknown',false,false],
  ['native change and a separate human input','next-step','schedule',true,false],
  ['follow-up moved into the step queue','moved','schedule',false,false],
] as const) test('S04 DSH 0.4 clock and skill contexts · '+name,async t=>{
  const app=fixture(t)
  await app.authorize('run',{inputNodeId:'node'})
  await app.deliver({id:'biz',occurrence:60,acknowledged:61,next:120})
  const note={id:'change',source:{kind},content:[{type:'text',text:'[SCHEDULE CHANGE]'}]}
  const business={id:'biz',source:{kind:'schedule'}}
  const push=(item:unknown,lane:string)=>({type:'agent/inbox/spliced',data:{target:lane,inserted:[item]}})
  app.businessEvents([
    ...target==='moved'?[push(note,'next-turn'),push(note,'next-step')]:target?[push(note,target)]:[],
    push(business,'next-turn'),{type:'turn/start',data:{turn:1}},
    {type:'user/message',data:note},{type:'user/message',data:business},
    {type:'user/message',data:{id:'runtime',source:{kind:'runtime-context',form:'snapshot'}}},
    {type:'user/message',data:{id:'catalog',source:{kind:'skill-catalog',form:'catalog'}}},
    {type:'user/message',data:{id:'clock',source:{kind:'time-context',form:'snapshot'}}},
    ...extra?[{type:'user/message',data:{id:'u',source:{kind:'user'}}}]:[],
    {type:'assistant/message',seq:22,data:{turn:1,message:{content:[{type:'text',text:'current'}]}}},
    {type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
  ])
  await app.flush()
  const state=app.db.read()
  if (expected) assert.deepEqual(state.flows.runs[0]?.inputs,{node:'current'})
  else {
    assert.equal(state.flows.runs.length,0)
    assert.equal(state.automation!.receipts[0].outcome,'blocked')
    assert.match(state.automation!.receipts[0].notice!,/归属/)
  }
})
