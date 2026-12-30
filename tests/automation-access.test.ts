import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { modelContext } from './model-fixture.js'
import { installAutomation } from '../src/host/automation.js'
import { Store } from '../src/host/store.js'
import type { Tasks } from '../src/host/tasks.js'
import type { Workflows } from '../src/host/workflows.js'
import type { AutomationListing, AutomationPreview } from '../src/shared/protocol.js'
import { emptyWorkflow, newWorkflowNode, type WorkflowDefinition } from '../src/workflow/model.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'kun-automation-access-'))
  const db = new Store(root)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const workspaceId = 'project'
  const leaf: WorkflowDefinition = {
    ...emptyWorkflow('nested', 'nested', workspaceId),
    nodes: [{ ...newWorkflowNode('leaf', 0, 0, workspaceId), title: 'leaf', prompt: 'restricted prompt',
      target: { kind: 'existing', sessionId: 'worker' } }],
  }
  const workflow: WorkflowDefinition = {
    ...emptyWorkflow('root', 'root', workspaceId),
    nodes: [{ ...newWorkflowNode('group', 0, 0, workspaceId), title: 'group', prompt: 'group',
      target: { kind: 'subflow', workflow: leaf } }],
  }
  const now = Date.now()
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString()
  db.change(state => state.flows.templates.push({ id: 'template', name: 'nested template',
    versions: [{ version: 1, at: at(0), workflow }] }))
  const schedule = { id: 'schedule', kind: 'every', everySeconds: 60, title: 'schedule', prompt: 'native',
    status: 'active', target: { kind: 'session', sessionId: 'native' }, updatedAt: at(0), scheduledAt: at(60) }
  const receipt = { messageId: 'message', scheduledAt: at(60), deliveredAt: at(61), targetSessionId: 'native', prompt: 'native' }
  const access = { project: true, worker: true, native: true, prior: true, permission: 'workspace-write' }
  const hooks: { catalog?: () => Promise<void>; document?: () => void; history?: () => void; target?: () => void; afterRun?: () => void } = {}
  let manualRuns=0
  let changed!: () => void
  let pending!: Promise<void>
  const services = {
    schedule: {
      catalog: async () => { await hooks.catalog?.(); return [structuredClone(schedule)] },
      run: async () => {
        manualRuns++
        Object.assign(schedule,{lastDelivery:{...receipt,scheduledAt:at(10),deliveredAt:at(11)},executionActive:true})
        changed()
        return structuredClone(schedule)
      },
      history: async () => { hooks.history?.(); return { records: [receipt] } },
    },
    permissionPresets: { resolve: (sandbox: string) => ({ sandbox, approval: 'on-request' }) },
    agentPresets: { readDocument: async () => { hooks.document?.(); return { content: 'fixture' } } },
  }
  const tasks = {
    catalog: {
      db, signal: new AbortController().signal,
      list: async () => {
        if (manualRuns && hooks.afterRun) {
          const notify=hooks.afterRun
          delete hooks.afterRun
          notify()
          changed()
        }
        return {
          workspaces: [access.project && { id: workspaceId }, access.prior && { id: 'prior' }].filter(Boolean),
          sessions: (['worker','native'] as const).filter(id => access[id] && access.project)
            .map(id => ({ id, workspaceId, title: id })),
        }
      },
      assertTarget: async ({ sessionId }: { sessionId: 'worker'|'native' }) => {
        if (!access.project || !access[sessionId]) throw Error('目标不可访问')
        hooks.target?.()
      },
      ctx: {
        ...modelContext(),
        get: (name: keyof typeof services) => services[name],
        on: (event: string, fn: () => void) => { if (event === 'schedule/changed') changed = fn },
        sessionController: { projections: async () => ({ kind: 'sequenced', values: {
          permissions: { currentValue: access.permission }, agentPreset: 'standard',
        } }) },
      },
    },
    track: (operation: Promise<void>) => (pending = operation),
  } as unknown as Tasks
  const api = installAutomation(tasks, { wake() {} } as Workflows)
  return {
    db, access, hooks, schedule, notify: () => changed(),
    run: () => api.request({action:'run',scheduleId:schedule.id}),
    get manualRuns() {return manualRuns},
    list: () => api.request({ action: 'list' }) as Promise<AutomationListing>,
    preview: (mode = 'run') => api.request({ action: 'preview', templateId: 'template', scheduleId: 'schedule', mode }) as Promise<AutomationPreview>,
    bind: (token: string) => api.request({ action: 'bind', token, confirmed: true }),
    deliver: async () => {
      Object.assign(schedule, { lastDelivery: receipt, scheduledAt: at(120), updatedAt: receipt.deliveredAt })
      changed()
      await pending
    },
  }
}

for (const change of ['idle','permission','rule'] as const) {
  test('S02 manual receipt survives a schedule notification during validation · '+change,async t=>{
    const app=fixture(t)
    await app.bind((await app.preview()).token)
    const next=app.schedule.scheduledAt
    app.hooks.afterRun=()=>{
      // DSH watchExecution emits schedule/changed at the idle boundary.
      Reflect.deleteProperty(app.schedule,'executionActive')
      if (change==='permission') app.access.permission='full'
      if (change==='rule') app.schedule.prompt='revised'
    }
    if (change==='idle') assert.equal(await app.run(),'started')
    else await assert.rejects(app.run(),/未启动/)
    const state=app.db.read()
    assert.equal(app.manualRuns,1)
    assert.equal(state.automation!.bindings[0].nextAt,next)
    assert.equal(state.automation!.receipts.length,1)
    const [row]=state.automation!.receipts
    assert.equal(row.manual,true)
    assert.equal(row.messageId,'message')
    assert.equal(row.outcome,change==='idle'?'started':'blocked')
    assert.equal(state.flows.runs.length,change==='idle'?1:0)
    if (change!=='idle') assert.match(row.notice!,change==='permission'?/权限/:/变化/)
  })
}

for (const action of ['preview','bind','deliver']) {
  for (const loss of ['project','worker','native','permission','template','schedule'] as const) {
    test(`${action} rechecks ${loss} after the pending native read`, async t => {
      const app = fixture(t)
      const token = action === 'preview' ? '' : (await app.preview()).token
      if (action === 'deliver') await app.bind(token)
      app.hooks[action === 'deliver' ? 'history' : 'document'] = () => {
        if (loss === 'template') app.db.change(s => { s.flows.templates[0].versions[0].version = 2 })
        else if (loss === 'schedule') app.schedule.prompt = 'edited prompt'
        else if (loss === 'permission') app.access.permission = 'full'
        else app.access[loss] = false
      }
      if (action === 'deliver') {
        await app.deliver()
        const state = app.db.read()
        assert.ok(state.automation?.bindings[0].blocked)
        assert.equal(state.automation?.receipts.length, 1)
        assert.equal(state.automation?.receipts[0].outcome, 'blocked')
        assert.equal(state.automation?.receipts[0].runId, undefined)
        assert.equal(state.flows.workflows.length, 0)
        assert.equal(state.flows.runs.length, 0)
      } else {
        await assert.rejects(action === 'preview' ? app.preview() : app.bind(token), /不可访问|变化/)
        assert.equal(app.db.read().automation?.bindings.length ?? 0, 0)
      }
    })
  }
}

test('a hidden previous version invalidates a preview even when the latest graph remains usable', async t => {
  const app = fixture(t)
  app.db.change(s => {
    const versions = s.flows.templates[0].versions
    versions.push({ ...structuredClone(versions[0]), version: 2 })
    const target = versions[0].workflow.nodes[0].target
    assert.equal(target.kind, 'subflow')
    target.workflow.workspaceId = 'prior'
  })
  const { token } = await app.preview('draft')
  app.hooks.target = () => { app.access.prior = false }
  await assert.rejects(app.bind(token), /不可访问/)
  assert.equal(app.db.read().automation, undefined)
})

for (const mode of ['run','draft']) {
  test(`an accessible nested template still supports ${mode}`, async t => {
    const app = fixture(t)
    const preview = await app.preview(mode)
    assert.equal(preview.schedule.sessionId, 'native')
    assert.equal(preview.templateId, 'template')
    assert.equal(preview.nodes[1].prompt, 'restricted prompt')
    await app.bind(preview.token)
    await app.deliver()
    const state = app.db.read()
    assert.equal(state.automation?.receipts.length, 1)
    assert.equal(state.flows.workflows.length, 1)
    assert.equal(state.flows.runs.length, mode === 'run' ? 1 : 0)
  })
}

test('the first list omits a native schedule archived while its catalog was pending', async t => {
  const app = fixture(t)
  assert.equal((await app.list()).schedules[0].sessionId, 'native')
  app.hooks.catalog = async () => { await Promise.resolve(); app.access.native = false }
  assert.deepEqual((await app.list()).schedules, [])
  app.hooks.catalog = undefined
  app.access.native = true
  assert.equal((await app.list()).schedules[0].target, 'native')
})

test('listing filters grants whose project is no longer visible', async t => {
  const app = fixture(t)
  await app.bind((await app.preview('draft')).token)
  app.access.project = false
  const result = await app.list()
  assert.deepEqual(result.schedules, [])
  assert.deepEqual(result.bindings, [])
})

for(const phase of ['preview','bind'] as const) {
  test(phase+' rejects schedule edits announced after the last catalog read',async t=>{
    const app=fixture(t)
    const token=phase==='bind' ? (await app.preview()).token : ''
    let probes=0
    app.hooks.target=()=>{
      if (++probes!==3) return
      app.schedule.prompt='updated'
      app.notify()
    }
    await assert.rejects(phase==='preview' ? app.preview() : app.bind(token),/原生自动化已变化/)
    assert.equal(app.db.read().automation?.bindings.length??0,0)
    app.hooks.target=undefined
    const current=await app.preview()
    await app.list()
    await app.bind(current.token)
    assert.equal(app.db.read().automation?.bindings.length,1)
  })
}
