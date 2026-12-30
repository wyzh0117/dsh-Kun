import { randomUUID } from 'node:crypto'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { ScheduleCatalogEntry, ScheduleCreateRequest, ScheduleService } from '@deepseek-ai/dsh-schedule'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  AutomationBinding, AutomationMode, AutomationPreview, AutomationScheduleOption, AutomationTarget, Directory, KunState,
} from '../shared/protocol.js'
import { allWorkflowGraphs, graphProjects, validateWorkflow, workflowVersion, type WorkflowNode } from '../workflow/model.js'
import { sameModel, type ModelRoute } from '../shared/models.js'
import { currentModel, modelLabel, ModelError, regularSelection, temporarySelection, verifyModel } from './models.js'
import { prepareWorkflowModels } from './workflow-models.js'
import { fingerprint, rule, scheduleFingerprint } from './automation-receipts.js'
import type { Tasks } from './tasks.js'
import { workflowAccess } from './workflow-access.js'

export type Selection = {
  scheduleId?: string; workflowId?: string; templateId?: string; mode: AutomationMode
  create?: ScheduleCreateRequest; inputNodeId?: string; parallel?: boolean; crossProject?: boolean
  candidates?: Record<string, string[]>
}

export function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw Error('请填写有效的计划或目标。')
  return value.trim()
}

export function parseSelection(value: Record<string, unknown>): Selection {
  const mode = value.mode
  if (mode !== 'draft' && mode !== 'run') throw Error('请选择触发后的行为。')
  const selection: Selection = {
    ...(value.workflowId ? { workflowId: text(value.workflowId) } : { templateId: text(value.templateId) }),
    mode, parallel: mode === 'run' && value.parallel === true, crossProject: value.crossProject === true,
  }
  if (value.inputNodeId) {
    if (mode !== 'run' || value.create) throw Error('请选择能返回业务结果的已有原生计划，并授权运行。')
    selection.inputNodeId = text(value.inputNodeId)
  }
  if (value.candidates !== undefined) {
    if (!value.candidates || typeof value.candidates !== 'object' || Array.isArray(value.candidates))
      throw Error('候选会话应按节点列出。')
    selection.candidates = Object.fromEntries(Object.entries(value.candidates).map(([key, ids]) => {
      if (!Array.isArray(ids)) throw Error('候选 Session 列表无效。')
      return [key, [...new Set(ids.map(text))]]
    }))
  }
  if (value.create) {
    const request = value.create as Record<string, unknown>
    const title = text(request.title)
    if (title.length > 120) throw Error('计划名称最多 120 个字符。')
    const timing = request.at ? { kind: 'at' as const, at: text(request.at) } :
      { kind: 'every' as const, every_seconds: Number(request.minutes) * 60 }
    if (timing.kind === 'at' ? !(Date.parse(timing.at) > Date.now()) :
      !Number.isSafeInteger(timing.every_seconds) || timing.every_seconds < 60) throw Error('请选择未来时间或至少一分钟的间隔。')
    selection.create = {
      title, timing, target: { kind: 'session', sessionId: text(request.sessionId) as SessionId },
      prompt: '这是 Kun 工作流的定时触发提醒。无需执行任务、调用工具或转发，工作流由 Kun 单独处理。',
    }
  } else selection.scheduleId = text(value.scheduleId)
  return selection
}

export function scheduleOption(task: ScheduleCatalogEntry, state: KunState, directory: Directory): AutomationScheduleOption | undefined {
  if (task.target.kind !== 'session') return
  const id = task.target.sessionId
  const session = directory.sessions.find(row => row.id === id)
  if (!session && !state.chats.some(chat => chat.id === id)) return
  return {
    id: task.id, title: task.title, status: task.status, nextAt: task.scheduledAt, rule: rule(task).join(' · '),
    sessionId: id, target: session?.title ?? (id === state.active ? '当前 Kun 对话' : '原 Kun 对话'), workspaceId: session?.workspaceId,
  }
}

export async function permission(tasks: Tasks, sessionId: string): Promise<AutomationTarget> {
  const { ctx, signal } = tasks.catalog
  const projection = await ctx.sessionController.projections({ sessionId: sessionId as SessionId }, signal)
  const value = projection?.kind === 'sequenced' ? projection.values : undefined
  const selection = value?.permissions
  const current = selection && typeof selection === 'object' && !Array.isArray(selection) ? selection.currentValue : undefined
  if (typeof current !== 'string' || current === 'custom')
    throw Error('原 Session 权限无法固定。请选择明确的原生权限预设，或仅创建草稿。')
  const definition = ctx.get('permissionPresets')?.resolve(current)
  if (!definition?.sandbox || !definition.approval) throw Error('原 Session 的权限预设已失效。')
  const agents = ctx.get('agentPresets')
  const preset = value?.agentPreset ?? agents?.defaultId
  if (typeof preset !== 'string' || !agents) throw Error('无法核对原 Session 的 Agent 预设，请仅创建草稿。')
  const composition = await agents.readDocument(preset)
  return { sessionId, permission: definition.name ?? current,
    fingerprint: fingerprint([current, definition.sandbox, definition.approval, preset, composition.content]) }
}

// A schedule authorizes the recipient's regular route. A live, unrelated
// one-off selection must never become a binding or an eligible substitute.
async function grantRoute(tasks:Tasks,sessionId:string) {
  return verifyModel(tasks.catalog,await regularSelection(tasks.catalog,sessionId))
}

export async function verifyTarget(tasks: Tasks, target: AutomationTarget, workspaceId: string, checkModel:boolean|'grant' = true) {
  await tasks.catalog.assertTarget({ sessionId: target.sessionId, workspaceId: target.workspaceId ?? workspaceId })
  if (!target.fingerprint) return
  const current = await permission(tasks, target.sessionId)
  if (current.fingerprint !== target.fingerprint) throw Error('原 Session 权限已变化，请重新核对。')
  if (!checkModel) return
  if (checkModel!=='grant' && temporarySelection(tasks.catalog.db.read().tasks,target.sessionId))
    throw new ModelError('原 Session 有尚未恢复的临时选择，不能用于本期投递。')
  const route=checkModel==='grant'?await grantRoute(tasks,target.sessionId):await currentModel(tasks.catalog,target.sessionId)
  if (!target.route || !sameModel(route, target.route))
    throw new ModelError('原 Session 模型不匹配，请核对原授权与当前配置。')
}

// A scheduled candidate can keep its own effective effort when only the
// model is constrained. Never select a different model on that Session.
export function candidateMatches(node: WorkflowNode, route: ModelRoute) {
  const request = node.modelRequest
  // A formal model inherited by a previous non-scheduled start isn't a
  // user constraint on the newly authorized candidate pool.
  if (!request) return true
  if (request.reasoningEffort && route.reasoningEffort !== request.reasoningEffort) return false
  return !request.model || !!node.model && node.model.provider === route.provider && node.model.model === route.model
}

export function checkSource(state: KunState, directory: Directory, binding: AutomationBinding) {
  const access = workflowAccess(state, directory)
  if (!binding.snapshot || !binding.sessionId) throw Error('旧绑定的执行范围待核对，请重新授权。')
  if (!binding.projects?.every(access.workspace) || !access.canReadGraph(binding.snapshot) ||
    binding.workflowId && (!access.workflowIds.has(binding.workflowId) || !workflowVersion(state.flows,binding.workflowId,binding.version)) ||
    binding.templateId && (!access.templateIds.has(binding.templateId) ||
      !state.flows.templates.find(row => row.id === binding.templateId)?.versions.some(row => row.version === binding.version)))
    throw Error('原授权工作流或项目已不可访问，请重新核对。')
  return binding.snapshot
}

export async function review(tasks: Tasks, service: ScheduleService, selection: Selection) {
  const { catalog } = tasks
  const { db, signal } = catalog
  const native = selection.create ? undefined : (await service.catalog()).find(item => item.id === selection.scheduleId)
  const directory = await catalog.list()
  const state = db.read()
  const access = workflowAccess(state, directory)
  const template = state.flows.templates.find(item => item.id === selection.templateId && access.templateIds.has(item.id))
  const latest = template?.versions.at(-1)
  const workflow = state.flows.workflows.find(item => item.id === selection.workflowId && access.workflowIds.has(item.id))
  const source = workflow ?? latest?.workflow
  if (!source) throw Error('工作流不可访问。')
  const projects = graphProjects(source)
  const workspaceId = source.workspaceId ?? (projects.size === 1 ? [...projects][0] : undefined)
  if (!workspaceId) throw Error('请先为工作流指定项目。')
  const version = latest?.version ?? source.version ?? 1
  const snapshot = structuredClone(source)
  if (template) snapshot.template = { id: template.id, version }
  snapshot.workspaceId = workspaceId
  const graphs = allWorkflowGraphs(snapshot)
  const nodes = graphs.flatMap(graph => graph.nodes)
  const leaves = nodes.filter(node => node.target.kind !== 'subflow')
  if (!leaves.length) throw Error('请先添加可执行的任务。')
  if (selection.inputNodeId && !leaves.some(node => node.id === selection.inputNodeId)) throw Error('接收业务输入的节点不可用。')
  let schedule = native && native.status === 'active' && scheduleOption(native, state, directory) || undefined
  const create = selection.create
  if (create?.target?.kind === 'session') {
    const sessionId = create.target.sessionId
    const session = directory.sessions.find(row => row.id === sessionId)
    if (!session && sessionId !== state.active) throw Error('原生提醒目标不可访问。')
    const timing = create.timing
    schedule = { id: '', sessionId, title: create.title, target: session?.title ?? '当前 Kun 对话', workspaceId: session?.workspaceId,
      nextAt: timing.kind === 'at' ? String(timing.at) : '',
      rule: timing.kind === 'every' ? '每隔 ' + timing.every_seconds / 60 + ' 分钟' : '单次定时' }
  }
  if (!schedule || !schedule.workspaceId && schedule.sessionId !== state.active &&
    !state.automation?.bindings.some(item => item.scheduleId === schedule.id && item.sessionId === schedule.sessionId)) throw Error('请选择有效且目标固定的原生自动化。')
  if (schedule.workspaceId) {
    projects.add(schedule.workspaceId)
    await catalog.assertTarget({ sessionId: schedule.sessionId, workspaceId: schedule.workspaceId })
  }
  for (const node of leaves) for (const material of node.materials ?? []) {
    const project = 'workspaceId' in material ? material.workspaceId :
      state.tasks.find(task => task.id === material.taskId)?.workspaceId
    if (project) projects.add(project)
  }
  if (projects.size > 1 && !selection.crossProject) throw Error('涉及多个项目，请明确确认跨项目范围。')
  const recipients = new Map<string, string>()
  function add(sessionId: string, project: string) {
    if (recipients.has(sessionId) && recipients.get(sessionId) !== project) throw Error('同一接收者不能同时属于两个项目。')
    recipients.set(sessionId, project)
  }
  for (const [id, ids] of Object.entries(selection.candidates ?? {})) {
    if (ids.length && !leaves.some(node => node.id === id && node.target.kind === 'auto'))
      throw Error('候选会话须对应可自动选择接收者的任务。')
  }
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      if (node.target.kind === 'subflow') continue
      const project = node.workspaceId ?? graph.workspaceId ?? workspaceId
      node.workspaceId = project
      if (node.target.kind === 'existing') add(node.target.sessionId, project)
      if (node.target.kind !== 'auto') continue
      const ids = selection.candidates?.[node.id]
      if (Array.isArray(ids) && ids.length) {
        if (node.agentPreset) throw Error('已指定预设的节点须新建会话。')
        for (const id of ids) add(id, project)
      } else node.target = { kind: 'new' }
    }
  }
  validateWorkflow(snapshot)
  if (selection.mode === 'run') {
    if (graphs.some(graph => !graph.nodes.length) || leaves.some(node => !node.prompt.trim())) throw Error('请补充空流程与任务要求后再授权运行。')
    await prepareWorkflowModels(catalog, snapshot, state.active, { skipCandidates: true })
    for (const node of leaves) {
      if (node.modelIssue) throw Error(node.title + ' · ' + node.modelIssue)
      if (node.model && node.target.kind === 'new') node.model = await verifyModel(catalog, node.model)
      if (!node.model && (node.target.kind !== 'auto' || node.modelRequest?.model)) throw Error(node.title + ' · 无法固定模型，请重新核对。')
    }
  }
  const targets = await Promise.all([...recipients].map(async ([sessionId, workspaceId]) => {
    await catalog.assertTarget({ sessionId, workspaceId })
    const target: AutomationTarget = selection.mode === 'run' ? await permission(tasks, sessionId) : { sessionId }
    if (selection.mode === 'run') {
      target.route = await grantRoute(tasks,sessionId)
      const candidateFor = leaves.filter(node => node.target.kind === 'auto' && selection.candidates?.[node.id]?.includes(sessionId))
      if (candidateFor.length) target.candidateFor = candidateFor.map(node => node.id)
      for (const node of leaves) {
        if (node.target.kind === 'existing' && node.target.sessionId === sessionId &&
            node.model && !sameModel(node.model, target.route))
          throw Error(node.title + ' · 原 Session 模型不匹配，请先核对。')
      }
    }
    return { workspaceId, ...target }
  }))
  const old = state.automation?.bindings.find(item => item.scheduleId === selection.scheduleId)
  const nativeKey = native && scheduleFingerprint(native)
  await Promise.all(targets.map(target => verifyTarget(tasks, target, workspaceId,'grant')))
  if (native) {
    const actual = (await service.catalog()).find(item => item.id === native.id)
    if (!actual || actual.status !== 'active' || scheduleFingerprint(actual) !== nativeKey ||
        actual.scheduledAt !== native.scheduledAt || actual.lastDelivery?.messageId !== native.lastDelivery?.messageId)
      throw Error('原生自动化已变化，请刷新并重新核对。')
  }
  if (schedule.workspaceId) await catalog.assertTarget({ sessionId: schedule.sessionId, workspaceId: schedule.workspaceId })
  const fresh = await catalog.list()
  signal.throwIfAborted()
  const current = db.read()
  const latestAccess = workflowAccess(current, fresh)
  const actual = template ? current.flows.templates.find(item => item.id === template.id && latestAccess.templateIds.has(item.id)) :
    current.flows.workflows.find(item => item.id === source.id && latestAccess.workflowIds.has(item.id))
  if (!actual || fingerprint(actual) !== fingerprint(template ?? source) ||
    current.active !== state.active || ![...projects].every(latestAccess.workspace) ||
    targets.some(t => !fresh.sessions.some(row => row.id === t.sessionId && row.workspaceId === t.workspaceId)))
    throw Error('工作流、对话或授权已变化或不可访问。')
  const key = fingerprint([selection, state.active, old?.id, nativeKey, native?.scheduledAt, native?.lastDelivery?.messageId,
    snapshot, targets, version])
  const preview: AutomationPreview = {
    token: randomUUID(), schedule, templateId: template?.id, workflowId: workflow?.id, template: template?.name ?? source.name,
    sessionIds: [...recipients.keys()], projects: [...projects], workspaceId, version, mode: selection.mode, parallel: selection.parallel,
    nativePrompt: native?.prompt ?? create?.prompt, created: !!create, inputNodeId: selection.inputNodeId,
    nodes: nodes.map(node => {
      const ids = node.target.kind === 'existing' ? [node.target.sessionId] :
        node.target.kind === 'auto' ? selection.candidates?.[node.id] ?? [] : []
      const selected = targets.filter(row => ids.includes(row.sessionId))
      const label = (row: AutomationTarget) => {
        const title = fresh.sessions.find(s => s.id === row.sessionId)!.title
        return fresh.sessions.filter(s => s.title === title && s.workspaceId === row.workspaceId).length > 1 ?
          title + ' (' + row.sessionId + ')' : title
      }
      const constraint = node.target.kind === 'auto' && node.modelRequest ?
        [node.modelRequest.provider,node.modelRequest.model,node.modelRequest.reasoningEffort].filter(Boolean).join(' / ') : ''
      const routes = selected.map(row => {
        const excluded = row.route && node.target.kind === 'auto' && !candidateMatches(node, row.route)
        return { title:label(row), model:row.route ? modelLabel(row.route) : undefined, excluded }
      })
      return {
        project: [fresh.workspaces.find(row => row.id === node.workspaceId)?.name, node.cwd].filter(Boolean).join(' · '),
        materials: node.materials?.map(item => item.kind === 'upload' ? '上传附件 ' + (item.index + 1) :
          item.kind === 'delivery' ? '历史原件 · ' + item.path :
            [item.kind === 'latest' ? '执行时最新' : '文件路径', item.followPrimary ? '跟随主目录' : item.root, item.path].filter(Boolean).join(' · ')),
        title: node.title, prompt: node.prompt, testCommand: node.testCommand, input: selection.inputNodeId === node.id,
        targetIsLabel: !ids.length,
        materialLabels: node.materials?.map(item => {
          if (item.kind === 'upload') return { key:'上传附件 {0}', value:String(item.index+1) }
          if (item.kind === 'delivery') return { key:'历史原件 · {0}', value:item.path }
          const key = item.kind === 'latest'
            ? item.followPrimary ? '执行时最新 · 跟随主目录 · {0}' : '执行时最新 · {0}'
            : item.followPrimary ? '文件路径 · 跟随主目录 · {0}' : '文件路径 · {0}'
          return { key, value:item.followPrimary ? item.path : [item.root,item.path].filter(Boolean).join(' · ') }
        }),
        modelDisplay: ids.length ? {kind:'routes' as const, constraint, routes} :
          !node.model && node.target.kind==='new' ? {kind:'inherit' as const, preset:node.agentPreset} : undefined,
        target: ids.length ? selected.map(label).join(' / ') :
          node.target.kind === 'subflow' ? '子工作流' : '每期新建 Session',
        permission: selected.map(row => row.permission && (selected.length > 1 ? label(row) + ' · ' : '') + row.permission)
          .filter(Boolean).join('；'),
        model: ids.length ? (constraint ? '指定 ' + constraint + '。' : '') + routes.map(row =>
          row.title + ' · ' + (row.model ?? '会话当前模型') + (row.excluded ? '（不符合指定要求）' : '')).join('；') : node.model ? [node.agentPreset, modelLabel(node.model)].filter(Boolean).join(' · ') :
          node.target.kind === 'new' ? (node.agentPreset ?? '宿主默认预设') + ' · 首跑时继承' : undefined,
      }
    }),
    edges: graphs.flatMap(graph => graph.edges.map(edge => ({
      from: graph.nodes.find(node => node.id === edge.from)!.title, to: graph.nodes.find(node => node.id === edge.to)!.title,
      condition: edge.condition, rule: edge.rule, transfer: edge.transfer,
    }))),
  }
  return { key, preview, native, snapshot, targets, old, chatId: state.active }
}
