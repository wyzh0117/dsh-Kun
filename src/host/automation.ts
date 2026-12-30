import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleService } from '@deepseek-ai/dsh-schedule'
import type { AutomationBinding, AutomationListing, AutomationReceipt, Directory, KunState, Snapshot } from '../shared/protocol.js'
import { allWorkflowGraphs, startScheduledRun, templateExecutionExpands, type WorkflowDefinition, type WorkflowNode, type WorkflowAttempt } from '../workflow/model.js'
import { candidateMatches, checkSource, parseSelection, review, scheduleOption, text, verifyTarget, type Selection } from './automation-grants.js'
import { businessReply, deliveries, fingerprint, knownReceipt, scheduleFingerprint, timedReceipts } from './automation-receipts.js'
import { readEvents } from './history.js'
import { currentModel, ModelError, selectedModel, verifyModel } from './models.js'
import { sameModel } from '../shared/models.js'
import { outstandingDelivery, settledPeriod } from './automation-outcome.js'
import type { Tasks } from './tasks.js'
import { workflowAccess } from './workflow-access.js'
import type { Workflows } from './workflows.js'

class UnavailableCatalog extends Error {
  constructor() { super('原生计划暂不可读，未启动。请稍后核对。') }
}

const authorized = (state: KunState) => state.automation ?? { bindings: [], receipts: [] }
const reason = (error: unknown) => error instanceof Error ? error.message : '暂时无法核对原生自动化。'
const catalogUnavailable = '原生计划暂不可读，请稍后核对。'
const reviewNeeded = '旧绑定的执行范围待核对，请重新授权。'
const findRun = (state: KunState, row: AutomationReceipt) => state.flows.runs.find(run =>
  run.workflowId === row.workflowId && run.id === row.runId)

function outcome(state: KunState, row: AutomationReceipt) {
  if (row.outcome !== 'started') return { outcome: row.outcome }
  const run = findRun(state, row)
  if (run?.status === 'stopped') return { outcome: 'stopped' as const }
  return run && settledPeriod(state, run) || { outcome: 'started' as const }
}

export function projectAutomation(state: KunState, directory: Directory): Snapshot['automation'] {
  if (!state.automation) return
  const access = workflowAccess(state, directory)
  return {
    bindings: state.automation.bindings.filter(item => access.workspace(item.workspaceId) &&
      item.projects?.every(access.workspace) !== false &&
      (item.workflowId ? access.workflowIds.has(item.workflowId) : !!item.templateId && access.templateIds.has(item.templateId)))
      .map(({ scheduleId, templateId, workflowId, version, workspaceId, mode, blocked, parallel, inputNodeId, snapshot, candidates, targets }) => {
        let candidatesUnavailable = false
        const visible = candidates && Object.fromEntries(Object.entries(candidates).map(([key, ids]) => {
          const selected = ids.filter(id => directory.sessions.some(session => session.id === id &&
            targets.some(t => t.sessionId === id && t.workspaceId === session.workspaceId)))
          if (selected.length !== ids.length) candidatesUnavailable = true
          return [key, selected]
        }))
        return { scheduleId, templateId, workflowId, version, workspaceId, mode, blocked: snapshot ? blocked : reviewNeeded,
          parallel, inputNodeId, ...(visible && { candidates: visible, candidatesUnavailable }) }
      }),
    receipts: state.automation.receipts.filter(row => {
      if (!access.workspace(row.workspaceId) || !row.targets.every(target=>access.workspace(target.workspaceId))) return false
      // Deleting the editable definition does not delete a readable historical run.
      if (row.runId || row.previousRunId) {
        const run = findRun(state, row.runId ? row : { ...row, runId:row.previousRunId })
        return !!run && access.canReadRun(run)
      }
      return access.workflowIds.has(row.workflowId) || state.automation?.bindings.some(binding =>
        binding.id===row.bindingId && binding.templateId && access.templateIds.has(binding.templateId))
    })
      .map(({ targets, ...row }) => ({ ...row, ...outcome(state, { ...row, targets }) })),
  }
}

function automationFor(state: KunState, workflowId: string, runId?: string) {
  return state.automation?.receipts.find(row => row.workflowId === workflowId &&
    row.mode === 'run' && row.runId === runId && (!row.outcome || row.outcome === 'started'))
}

function chooseCandidate(node: WorkflowNode, targets: AutomationReceipt['targets'], directory: Directory, valid: Set<string>) {
  const eligible = directory.sessions.flatMap(session => {
    if (session.workspaceId !== node.workspaceId || !valid.has(session.id)) return []
    const target = targets.find(item => item.sessionId === session.id && item.candidateFor?.includes(node.id))
    return target?.route && candidateMatches(node, target.route) ? [{sessionId: session.id, model: target.route, running: session.running}] : []
  })
  return eligible.find(item => !item.running) ?? eligible[0]
}

async function eligibleCandidates(tasks: Tasks, targets: AutomationReceipt['targets'], workspaceId: string) {
  const valid = new Set<string>()
  await Promise.all(targets.filter(item => item.candidateFor?.length).map(async target => {
    try {
      await verifyTarget(tasks, target, workspaceId)
      valid.add(target.sessionId)
    } catch {
      // A changed or inaccessible candidate must never make a different
      // candidate eligible. Re-evaluate the complete grant next period.
      tasks.catalog.signal.throwIfAborted()
    }
  }))
  return valid
}

export async function prepareAutomationTarget(tasks: Tasks, workflowId: string, runId: string | undefined,
  node: WorkflowNode, attempt: WorkflowAttempt) {
  const state = tasks.catalog.db.read()
  const row = automationFor(state, workflowId, runId)
  if (!row) return
  const assignment = findRun(state, row)?.assignments?.[node.id]
  if (node.target.kind === 'auto') {
    // The first claim records that none qualified at the trigger. Only an
    // explicit retry may reconsider this ticket, using its own saved scope.
    if (attempt.number > 1) {
      const prior = findRun(state, row)?.attempts.findLast(a => a.nodeId === node.id && a.receiptId && a.sessionId)
      if (assignment?.modelIssue) throw new ModelError(assignment.modelIssue)
      const scope = row.targets.filter(t => t.candidateFor?.includes(node.id) && (!prior || prior.sessionId === t.sessionId) &&
        (!assignment?.model || t.route && sameModel(t.route, assignment.model)))
      const valid = await eligibleCandidates(tasks, scope, row.workspaceId)
      const selected = chooseCandidate(node, scope, await tasks.catalog.list(), valid)
      if (selected) return selected
    }
    throw new ModelError(node.title + ' · 暂无权限、模型和档位均符合授权的候选会话。')
  }
  const model = assignment?.model ?? node.model
  if (!model) throw new ModelError(node.title + ' · 缺少本期获准的模型配置。')
  await verifyModel(tasks.catalog, model)
  if (node.target.kind === 'existing') await assertAutomationTarget(tasks, workflowId, node.target.sessionId, runId, node.id)
}

export async function assertAutomationTarget(tasks: Tasks, workflowId: string, sessionId: string, runId?: string, nodeId?: string) {
  const state = tasks.catalog.db.read()
  const row = automationFor(state, workflowId, runId)
  if (!row) return
  const run = findRun(state, row)
  const nodes = run?.workflow && allWorkflowGraphs(run.workflow).flatMap(graph => graph.nodes)
  const leaf = nodeId && nodes?.find(node => node.id === nodeId)
  if (nodeId && !leaf) throw Error('找不到本期获准的任务。')
  const target = row.targets.find(item => item.sessionId === sessionId)
  // An explicit user reassignment affects this ticket only. The Agent switch
  // occurs during admission, so both earlier checks expect its prior route.
  const assignment = nodeId ? run?.assignments?.[nodeId] : undefined
  const before = assignment?.switchFrom ?? assignment?.model
  // A user-authorized switch away from a retired model still needs an
  // exact identity check. The old route need not accept a new request.
  const readSelection = assignment?.switchFrom ? selectedModel : currentModel
  if (leaf && target && !(leaf.target.kind === 'existing' && leaf.target.sessionId === sessionId ||
      leaf.target.kind === 'auto' && target.candidateFor?.includes(leaf.id) && target.route && candidateMatches(leaf, target.route)))
    throw Error('目标不在本期任务的授权范围内。')
  if (!target) {
    const node = nodes?.find(node => (!nodeId || node.id === nodeId) &&
      node.target.kind === 'new' && run?.attempts.some(a => a.nodeId === node.id && a.sessionId === sessionId))
    if (!node) throw Error('目标不在本期自动化授权范围内。')
    if (node.agentPreset) {
      const { ctx, signal } = tasks.catalog
      const projection = await ctx.sessionController.projections({ sessionId: sessionId as SessionId }, signal)
      if (projection?.kind !== 'sequenced' || node.agentPreset !== projection.values.agentPreset)
        throw Error('指定预设未生效，已停止投递。')
    }
    const expected = before ?? node.model
    if (!expected || !sameModel(await readSelection(tasks.catalog, sessionId), expected))
      throw new ModelError('指定模型或推理档位未生效，已停止投递。')
    return
  }
  await verifyTarget(tasks, target, row.workspaceId, !before)
  if (before && !sameModel(await readSelection(tasks.catalog, sessionId), before))
    throw new ModelError('原 Session 的实际选择已变化，未执行本期改选。')
  await tasks.catalog.assertTarget({ sessionId, workspaceId: target.workspaceId ?? row.workspaceId })
}

export function assertAutomationWorkflow(state: KunState, workflow: WorkflowDefinition, runId?: string) {
  const row = automationFor(state, workflow.id, runId)
  if (!row) return
  const run = findRun(state, row)
  if (!run?.workflow || templateExecutionExpands(run.workflow, workflow))
    throw Error('只能运行已授权的流程版本，请重新核对。')
}

function overlapping(state: KunState, binding: AutomationBinding) {
  if (binding.parallel || binding.mode !== 'run') return
  return authorized(state).receipts.findLast(row => {
    if (row.scheduleId !== binding.scheduleId) return false
    if (row.outcome === 'waiting') return true
    if (row.outcome !== 'started') return false
    const run = findRun(state, row)
    return run?.status === 'stopped' ? outstandingDelivery(state, run) : outcome(state, row).outcome === 'started'
  })
}

function skipNotice(state: KunState, prior: AutomationReceipt, task: ScheduleCatalogEntry, at: string) {
  const run = findRun(state, prior)
  const status = prior.outcome === 'waiting' ? '仍在等待业务输入' : run?.status === 'paused' ? '仍在暂停' :
    run?.status === 'stopped' ? '已停止，仍有在途请求或回执待核对' :
    run?.attempts.some(a => a.rework && ['claimed','running'].includes(a.status)) ? '仍在返工' : '尚未结束'
  const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false, timeZoneName: 'short' })
  const next = task.status === 'active' ? ' 下次计划 ' + time(task.scheduledAt) + '。' : ''
  return task.title + ' ' + time(at) + ' 已跳过，' + (prior.scheduledAt ? time(prior.scheduledAt) : '上期') + ' 的任务' + status + '。' + next
}

function instantiate(state: KunState, binding: AutomationBinding, directory: Directory, row: AutomationReceipt,
  valid: Set<string>, reply?: ReturnType<typeof businessReply>) {
  const workflow = structuredClone(checkSource(state, directory, binding))
  for (const graph of allWorkflowGraphs(workflow)) for (const node of graph.nodes) {
    if (node.target.kind !== 'auto') continue
    if (binding.mode === 'draft') {
      const candidates = binding.candidates?.[node.id] ?? []
      const visible = directory.sessions.filter(item => candidates.includes(item.id) && item.workspaceId === node.workspaceId)
      const chosen = visible.find(item => !item.running) ?? visible[0]
      if (!chosen) throw Error('授权范围内的候选会话不可用。')
      node.target = { kind: 'existing', sessionId: chosen.id }
    } else {
      const chosen = chooseCandidate(node, binding.targets, directory, valid)
      if (!chosen) continue
      node.target = { kind: 'existing', sessionId: chosen.sessionId }
      node.model = chosen.model
    }
  }
  if (binding.mode === 'draft' || binding.templateId) {
    workflow.id = randomUUID()
    // A reusable definition must never inherit the winner of this period.
    state.flows.workflows.push(binding.mode === 'draft' ? workflow : { ...structuredClone(binding.snapshot!), id: workflow.id })
    ;(state.flowChats ??= {})[workflow.id] = binding.chatId
  }
  row.workflowId = workflow.id
  if (binding.mode === 'run') {
    const run = startScheduledRun(state, workflow, directory, binding.chatId, { ...binding.snapshot!, id: workflow.id })
    if (!run.id) throw Error('未取得新运行的标识。')
    if (reply && binding.inputNodeId) {
      run.inputs = { [binding.inputNodeId]: reply.text }
      run.inputSource = { sessionId: binding.sessionId!, workspaceId: directory.sessions.find(s => s.id === binding.sessionId)?.workspaceId }
      row.inputSeq = reply.seq
    }
    row.runId = run.id
    row.startedAt = new Date().toISOString()
    row.outcome = 'started'
  } else {
    row.outcome = 'draft'
    state.flowRevision++
  }
}

async function pauseOwned(service: ScheduleService, id: string, owned: string) {
  const task = (await service.catalog()).find(item => item.id === id)
  if (!task || task.status !== 'active') return 'inactive'
  if (scheduleFingerprint(task) !== owned) return 'modified'
  const result = await service.edit({ id: task.id, action: 'update', expectedUpdatedAt: task.updatedAt ?? null, patch: { active: false } })
  return 'status' in result && result.status === 'paused' ? 'paused' : 'modified'
}

export function installAutomation(tasks: Tasks, workflows: Workflows) {
  const { catalog } = tasks
  const { ctx, db, signal } = catalog
  const previews = new Map<string, { selection: Selection; key: string }>()
  let nativeRevision = 0
  let scanning = false
  let dirty = false
  let retries = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function retry() {
    if (timer || signal.aborted || retries >= 3) return
    timer = setTimeout(() => { timer = undefined; changed(false) }, [250, 1200, 5000][retries++])
    timer.unref()
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  function block(id: string, message?: string) {
    db.change(state => {
      const binding = state.automation?.bindings.find(item => item.id === id)
      if (binding) binding.blocked = message
    })
  }

  async function checkAccess(service: ScheduleService, binding: AutomationBinding, task: ScheduleCatalogEntry, bindingNow = false) {
    if (task.target.kind !== 'session' || task.target.sessionId !== binding.sessionId || scheduleFingerprint(task) !== binding.scheduleFingerprint)
      throw Error('原生自动化规则或目标已变化，请重新核对。')
    if (!db.read().chats.some(chat => chat.id === binding.sessionId)) {
      const session = (await catalog.list()).sessions.find(row => row.id === binding.sessionId)
      if (!session || !binding.projects?.includes(session.workspaceId)) throw Error('原生提醒目标不可访问。')
      await catalog.assertTarget({ sessionId: session.id, workspaceId: session.workspaceId })
    }
    if (!binding.snapshot || binding.mode === 'run' && binding.targets.some(target => !target.fingerprint || !target.route)) throw Error(reviewNeeded)
    const fixed = allWorkflowGraphs(binding.snapshot).flatMap(graph => graph.nodes.flatMap(node =>
      node.target.kind === 'existing' ? [node.target.sessionId] : []))
    const required = binding.targets.filter(t => bindingNow || !t.candidateFor || fixed.includes(t.sessionId))
    for (const target of required) await verifyTarget(tasks, target, binding.workspaceId, bindingNow?'grant':false)
    const native = await service.catalog().catch(() => { throw new UnavailableCatalog() })
    const latest = native.find(item => item.id === binding.scheduleId)
    if (!latest || scheduleFingerprint(latest) !== binding.scheduleFingerprint || latest.status !== task.status ||
      latest.scheduledAt !== task.scheduledAt || latest.lastDelivery?.messageId !== task.lastDelivery?.messageId)
      throw Error('原生自动化已变化，请重新核对。')
    const directory = await catalog.list()
    const state = db.read()
    checkSource(state, directory, binding)
    if (!scheduleOption(latest, state, directory) || required.some(t =>
      !directory.sessions.some(s => s.id === t.sessionId && s.workspaceId === t.workspaceId)))
      throw Error('原生自动化目标不可访问。')
    return directory
  }

  async function consume(service: ScheduleService, task: ScheduleCatalogEntry, binding: AutomationBinding,
    record: ScheduleDeliveryRecord, manual = false, earlier: ScheduleDeliveryRecord[] = [],
    rechecks = 0): Promise<AutomationReceipt['outcome']> {
    const epoch = nativeRevision
    let directory: Directory | undefined
    let valid = new Set<string>()
    let reply: ReturnType<typeof businessReply>
    let failure: string | undefined
    try {
      if (binding.inputNodeId) {
        const directory = await catalog.list()
        if (!scheduleOption(task, db.read(), directory)) throw Error('原生提醒目标不可访问。')
        const events = await readEvents(ctx, record.targetSessionId).catch(() => undefined)
        if (events) reply = businessReply(events, record.messageId)
      }
      valid = await eligibleCandidates(tasks, binding.targets, binding.workspaceId)
      directory = await checkAccess(service, binding, task)
    } catch (error) {
      // Re-read transient failures without committing this occurrence as consumed.
      if (error instanceof UnavailableCatalog && !manual) throw error
      failure = reason(error)
    }
    signal.throwIfAborted()
    if (nativeRevision !== epoch) {
      if (!manual) { retry(); return }
      // DSH also emits schedule/changed when the reminder becomes idle.
      // An immediate run never advances the timed cursor. Recheck this
      // exact receipt and its grants here, without issuing another run.
      if (rechecks < 3) return consume(service, task, binding, record, true, earlier, rechecks + 1)
      failure = '核对期间原生计划持续变化，未启动。请核对本次提醒和授权。'
    }
    const run = db.change(state => {
      const current = authorized(state)
      const saved = current.bindings.find(item => item.id === binding.id)
      if (!saved) return
      const existing = current.receipts.find(item => item.scheduleId === task.id &&
        (item.messageId === record.messageId || !manual && !item.manual && item.scheduledAt === record.scheduledAt))
      if (existing && (existing.bindingId !== saved.id || existing.outcome !== 'waiting')) return
      const row: AutomationReceipt = existing ?? {
        scheduleId: task.id, messageId: record.messageId, title: task.title, version: saved.version,
        workflowId: saved.workflowId ?? saved.snapshot!.id, workspaceId: saved.workspaceId, targets: saved.targets,
        bindingId: saved.id, mode: saved.mode, manual, scheduledAt: record.scheduledAt, deliveredAt: record.deliveredAt,
      }
      const previous = !manual && !existing && overlapping(state, saved)
      if (previous && !failure && directory && earlier.length) {
        // Record only proven overlaps. Commit their notices and the new
        // cursor together, never launching an older occurrence on replay.
        const seen = new Set(current.receipts.filter(r=>r.scheduleId===task.id && !r.manual).map(r=>r.scheduledAt))
        for (const item of earlier.toReversed()) {
          if (item.scheduledAt >= record.scheduledAt || seen.has(item.scheduledAt) ||
              !previous.deliveredAt || previous.deliveredAt > item.scheduledAt) continue
          current.receipts.push({...row,messageId:item.messageId,scheduledAt:item.scheduledAt,deliveredAt:item.deliveredAt,
            outcome:'skipped',previousRunId:previous.runId,workflowId:previous.workflowId,
            notice:skipNotice(state,previous,task,item.scheduledAt)})
          seen.add(item.scheduledAt)
        }
      }
      if (!existing) current.receipts.push(row)
      if (!manual && !existing) {
        saved.nextAt = task.scheduledAt
        saved.scheduleRevision = task.updatedAt
        saved.baselineMessageId = record.messageId
      }
      saved.blocked = failure
      row.notice = failure
      if (failure || !directory) row.outcome = 'blocked'
      else if (previous) {
        row.outcome = 'skipped'
        row.previousRunId = previous.runId
        row.workflowId = previous.workflowId
        row.notice = skipNotice(state, previous, task, record.scheduledAt)
      } else if (saved.inputNodeId && !reply) row.outcome = 'waiting'
      else instantiate(state, saved, directory, row, valid, reply)
      return row.outcome
    })
    if (run === 'started') workflows.wake()
    if (run === 'waiting') {
      if (retries >= 3) block(binding.id, '提醒已送达，尚未取得对应业务结果。请核对原生会话。')
      else retry()
    }
    return run
  }

  async function processBinding(service: ScheduleService, binding: AutomationBinding, native: ScheduleCatalogEntry[]) {
    if (!binding.snapshot || !binding.sessionId) return
    const task = native.find(item => item.id === binding.scheduleId)
    if (!task || scheduleFingerprint(task) !== binding.scheduleFingerprint)
      return block(binding.id, '原生自动化规则或目标已变化、移除或失权，请重新核对。')
    if (task.status === 'paused') return
    const waiting = authorized(db.read()).receipts.filter(row => row.bindingId === binding.id && row.outcome === 'waiting')
    for (const row of waiting) {
      if (task.target.kind !== 'session' || !row.scheduledAt || !row.deliveredAt) continue
      await consume(service, task, binding, { messageId: row.messageId as ScheduleDeliveryRecord['messageId'],
        targetSessionId: task.target.sessionId, scheduledAt: row.scheduledAt, deliveredAt: row.deliveredAt }, row.manual)
    }
    if (!task.lastDelivery || task.lastDelivery.messageId === binding.baselineMessageId ||
      task.status !== 'ended' && task.scheduledAt <= binding.nextAt) return
    const records = await deliveries(service, task, binding)
    let events
    if (records.some(item => item.scheduledAt > binding.nextAt && knownReceipt(binding, item))) {
      const directory = await catalog.list()
      if (!scheduleOption(task, db.read(), directory)) throw Error('原生提醒目标不可访问。')
      events = await readEvents(ctx, binding.sessionId)
    }
    const [record,...earlier] = timedReceipts(binding, task, records, events)
    if (!record) {
      block(binding.id, '暂时无法核对定时回执，未启动。')
      retry()
      return
    }
    await consume(service, task, binding, record, false, earlier)
  }

  function changed(reset = true) {
    if (reset) { retries = 0; clearTimeout(timer); timer = undefined }
    dirty = true
    if (signal.aborted || scanning || !authorized(db.read()).bindings.length) return
    scanning = true
    async function observe() {
      do {
        dirty = false
        const service = ctx.get('schedule')
        if (!service || signal.aborted) return
        const native = await service.catalog().catch(() => undefined)
        if (!native) {
          if (retries >= 3 && !signal.aborted) {
            db.change(state => {
              for (const binding of authorized(state).bindings) if (!binding.blocked) binding.blocked = catalogUnavailable
            })
          }
          retry()
          return
        }
        for (const binding of authorized(db.read()).bindings) {
          if (signal.aborted) return
          if (binding.blocked === catalogUnavailable) block(binding.id)
          try { await processBinding(service, binding, native) }
          catch (error) {
            if (signal.aborted) return
            block(binding.id, reason(error))
            retry()
          }
        }
      } while (dirty)
    }
    tasks.track(observe()).catch(retry).finally(() => {
      scanning = false
      if (dirty && !signal.aborted) changed(false)
    })
  }

  ctx.on('schedule/changed', () => { nativeRevision++; changed() }, { global: true })
  ctx.on('workspace/session-archived', () => changed())
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' && !signal.aborted && authorized(db.read()).bindings.some(item =>
      item.inputNodeId && item.sessionId === session.id)) changed()
  }, { global: true })
  changed()

  return {
    async request(input: unknown): Promise<unknown> {
      if (!input || typeof input !== 'object') throw Error('自动化请求无效。')
      const value = input as Record<string, unknown>
      const service = ctx.get('schedule')
      const observed = nativeRevision
      const checkNative = () => {
        signal.throwIfAborted()
        if (observed !== nativeRevision) throw Error('原生自动化已变化，请刷新并重新核对。')
      }
      if (value.action === 'list') {
        if (service) changed()
        const native = await service?.catalog() ?? []
        const directory = await catalog.list()
        const state = db.read()
        return {
          available: !!service,
          schedules: native.flatMap(task => {
            const option = scheduleOption(task, state, directory)
            return option && (option.workspaceId || option.sessionId === state.active ||
              state.automation?.bindings.some(item => item.scheduleId === option.id && item.sessionId === option.sessionId)) ? [option] : []
          }),
          bindings: projectAutomation(state, directory)?.bindings ?? [],
        } satisfies AutomationListing
      }
      if (value.action === 'unbind') {
        const id = text(value.scheduleId)
        const binding = db.change(state => {
          const automation = authorized(state)
          const binding = automation.bindings.find(item => item.scheduleId === id)
          if (!binding) return
          automation.bindings = automation.bindings.filter(item => item.id !== binding.id)
          for (const row of automation.receipts) if (row.bindingId === binding.id && row.outcome === 'waiting') row.outcome = 'stopped'
          return binding
        })
        if (!binding?.ownedFingerprint) return { native: 'unchanged' }
        const native = service ? await pauseOwned(service, id, binding.ownedFingerprint).catch(() => 'unknown') : 'unknown'
        return { native }
      }
      if (!service) throw Error('当前宿主未启用原生自动化。')
      if (value.action === 'run') {
        const id = text(value.scheduleId)
        const binding = authorized(db.read()).bindings.find(item => item.scheduleId === id)
        const task = (await service.catalog()).find(item => item.id === id)
        if (!binding || !task || task.status !== 'active') throw Error('请选择仍有效的绑定。')
        await checkAccess(service, binding, task)
        checkNative()
        if (!authorized(db.read()).bindings.some(item => item.id === binding.id)) throw Error('绑定已解除。')
        const result = await service.run({ id: task.id }, signal)
        if ('code' in result && result.code === 'schedule_execution_pending') {
          const floor = task.deliveryFloorEndsAt && new Date(task.deliveryFloorEndsAt).toLocaleString('zh-CN', { hour12: false })
          throw Error(floor ? '原生计划仍在投递间隔内，请在 ' + floor + ' 之后核对。' : '原生计划仍有排队或执行中的提醒，本次未启动。')
        }
        if ('code' in result || !result.lastDelivery) throw Error('原生计划不可用，未启动。')
        const receipt = { ...result.lastDelivery, prompt: result.prompt }
        if (!knownReceipt(binding, receipt)) throw Error('无法核对手动执行的回执。')
        const status = await consume(service, result, binding, receipt, true)
        if (!status || status === 'blocked') {
          const row = authorized(db.read()).receipts.find(item => item.bindingId === binding.id && item.messageId === receipt.messageId)
          throw Error('原生提醒已送达，流程未启动。' + (row?.notice ?? '绑定已改变或回执待核对，请核对原计划。'))
        }
        return status
      }
      if (value.action === 'preview') {
        const selection = parseSelection(value)
        const checked = await review(tasks, service, selection)
        checkNative()
        if (previews.size >= 32) previews.delete(previews.keys().next().value!)
        previews.set(checked.preview.token, { selection, key: checked.key })
        return checked.preview
      }
      if (value.action !== 'bind' || value.confirmed !== true) throw Error('请确认自动化授权。')
      const token = text(value.token)
      const preview = previews.get(token)
      if (!preview) throw Error('核对已失效，请重新打开。')
      previews.delete(token)
      const { selection } = preview
      const checked = await review(tasks, service, selection)
      checkNative()
      if (preview.key !== checked.key) throw Error('规则、工作流或授权已变化，请重新核对。')
      const task = checked.native ?? await service.create(selection.create!, undefined, signal)
      try {
        const { workspaceId, version, projects } = checked.preview
        const binding: AutomationBinding = {
          id: randomUUID(), scheduleId: task.id, version, workspaceId, projects, chatId: checked.chatId,
          workflowId: selection.workflowId, templateId: selection.templateId, snapshot: checked.snapshot,
          parallel: selection.parallel, candidates: selection.candidates, inputNodeId: selection.inputNodeId, mode: selection.mode,
          sessionId: checked.preview.schedule.sessionId, authorizedAt: Date.now(), scheduleFingerprint: scheduleFingerprint(task),
          ownedFingerprint: selection.create ? scheduleFingerprint(task) : checked.old?.ownedFingerprint,
          promptFingerprint: fingerprint(task.prompt), nextAt: task.scheduledAt, scheduleRevision: task.updatedAt,
          baselineMessageId: task.lastDelivery?.messageId, targets: checked.targets,
        }
        const directory = await checkAccess(service, binding, task, true)
        signal.throwIfAborted()
        db.change(state => {
          const current = authorized(state)
          checkSource(state, directory, binding)
          if (state.active !== checked.chatId || current.bindings.find(item => item.scheduleId === task.id)?.id !== checked.old?.id)
            throw Error('对话或授权已变化，请重新核对。')
          for (const row of current.receipts)
            if (row.scheduleId === task.id && row.outcome === 'waiting') row.outcome = 'stopped'
          state.automation = { ...current, bindings: [...current.bindings.filter(item => item.scheduleId !== task.id), binding] }
        })
        return true
      } catch (error) {
        if (selection.create) {
          const status = await pauseOwned(service, task.id, scheduleFingerprint(task)).catch(() => 'unknown')
          if (status !== 'paused' && status !== 'inactive') throw Error('未完成绑定，请在原生自动化中核对并暂停刚创建的提醒。')
        }
        throw error
      }
    },
  }
}
