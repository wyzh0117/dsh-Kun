import type { ModelRequest, ModelRoute } from './models.js'
import type { WorkflowState } from '../workflow/model.js'
import type { MemoryReceipt } from '../memory/contract.js'

export type Project = { defaultName?: true; id: string; name: string; path: string; paths?:string[] }
export type SessionRow = { defaultTitle?: true; startDirectory?:string; cwd?:string; remote?:boolean; id: string; workspaceId: string; title: string; updatedAt: number; running: boolean; live: boolean; blank: boolean; continuedQuestions?: number }
export type Directory = {
  workspaces: Project[]
  sessions: SessionRow[]
  /** Counts only. Never expose an unclassified Session as an address. */
  unverified?: {workspaceId:string;count:number}[]
}

export function unverifiedCount(directory:Directory, workspaceId?:string) {
  return directory.unverified?.reduce((n,group) =>
    n + (!workspaceId || workspaceId===group.workspaceId ? group.count : 0),0) ?? 0
}
export type Chat = { defaultTitle?: true; id: string; createdAt: number; title: string; archivedAt?: number; unavailable?: true; receiptsUnavailable?: true; greeting?: 'first' | 'new' | 'dismissed' }
export type Mode = 'steer' | 'queue'
export type Target = { sessionId: string; workspaceId: string }
export type NodePin = { workflowId:string; nodeId:string; attemptId:string }
export type Citation = { kind: 'session' | 'history' | 'task' | 'file'; id: string; label: string; path?: string; seq?: number
  workspaceId?: string; version?: string; time?: number; taskId?:string; workflowId?:string; sessionId?:string
  scope?: { workspaceId?: string; workflow?: true; seqs?: number[] }
}
export type Material =
  | { kind:'upload'; taskId:string; index:number; name?:string }
  | { kind:'delivery'; taskId:string; seq:number; path:string }
  | { kind:'path'|'latest'; workspaceId:string; path:string; root?:string; followPrimary?:boolean }
export type MaterialRecord = { root?:string; source:Material; name:string; digest:string; size:number; at:number }
export type Send = {
  flowId?:string
  id: string; chatId: string; text: string; mode: Mode; target?: Target; workspaceId?: string
  files?: string[]; citations?: Citation[]; source?: { id: string; intent: string }
  summary?: boolean
  nativeReference?: boolean
  references?: [number, number][]
  followUp?: NodePin
  confirmedReceipts?: string[]
}
export type FileRef = { root?:string; remote?:boolean; digest?:string; size?:number; storedName?:string; unavailable?:string; path: string; seq: number; kind: 'files' | 'changes' | 'sources'; index?: number; tool?: 'write' | 'edit' | 'apply_patch' }
export type ProjectItem = FileRef & { sessionId: string; workspaceId?: string; turn: number; title: string; recordedAt: number }
export type ActivityItem = ProjectItem & { workspaceId: string; ended?: true; cleared?: true; version?: string }
export type Evidence = {
  resumes?:number[]
  test?: { command: string; verdict: 'passed' | 'failed'; details?: string }
  filesChecked?: string[]; fileIndexes?: number[]; fileTimes?: number[]
  replySeq?: number; endSeq?: number; reason?: string; testFiles?: {path:string;digest:string}[]; exits: { cwd?:string; testFiles?:{path:string;digest:string}[]; output?:string; code: number; seq: number; command: string; callId?: string; finishedAt?: number }[]
  files: FileRef[]; ambiguous?: boolean; goalId?: string; review?: 'passed' | 'failed'; replyTurn?: number
}
export type Task = {
  model?:ModelRoute; modelRequest?:Omit<ModelRequest,'authorization'>; modelBlocked?:true; modelMismatch?:true; noSession?:true
  modelConflicts?:string[]
  modelSwitch?:{from:ModelRoute; temporary?:boolean; original?:ModelRoute; phase?:'selecting'|'selected'|'submitting'; selectedSeq?:number; restored?:boolean; retained?:string}
  modelCalls?:{seq:number; turn?:number; route:ModelRoute; time:number; attempt?:true}[]
  followUp?:NodePin
  ticketId?:string; ticketTitle?:string; originId?:string; continues?:string; binding?:Target; flowId?:string
  updates?:{seq:number;time:number;messageId:string;turn?:number;requestId?:string;pending?:boolean;via?:'user'|'relay'}[]
  impact?:'pending'
  updateNotice?:'active'|'completed'
  priorResults?: {turn?:number; endedAt?:number; evidence:Evidence}[]
  actionKey?:string; dispatchDigest?:string; externalAction?:string; goalKey?:string
  materialRecords?:MaterialRecord[]; preparation?:string; stoppedAt?:number; stopReason?:string
  cwd?:string; writeFiles?:string[]
  testFiles?:string[]
  id: string; chatId: string; sessionId: string; workspaceId?: string; title: string; createdAt: number
  kind: 'chat' | 'dispatch' | 'workflow' | 'observed'; status: 'sending' | 'unknown' | 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled'
  digest?: string; requested?: Mode; actual?: Mode; acceptedSeq?: number; messageSeq?: number; messageId?: string; turn?: number; endedAt?: number
  unconfirmed?: true; intentKey?: string; unavailable?: true
  workflowId?: string; nodeId?: string; evidence?: Evidence; error?: string; cleared?: boolean
  citations?: Citation[]; memory?: MemoryReceipt[]; sourceKey?: string; userLength?: number; historySummary?: true
  references?: [number, number][]
  monitoring?: { subject: string; reason: string }; proposal?: { target: Target; text: string }
  suggestedFlow?: string; recall?: { tokens: number; records: string[] }
}
export type SourceEvent = {
  id: string; source: string; version: string; title: string; body: string; url?: string
  kind: 'notice' | 'alert' | 'decision'; workspaceId?: string; at: number; cleared?: boolean
}
export type SourceInfo = { id: string; title: string; health: string; url?: string; events: boolean; errors?: string[] }
export type AutomationMode = 'draft' | 'run'
export type AutomationTarget = {
  sessionId: string; workspaceId?: string; permission?: string; fingerprint?: string
  route?: ModelRoute; candidateFor?: string[]
}
export type AutomationBinding = {
  id: string; scheduleId: string; templateId?: string; workflowId?: string; version: number; workspaceId: string; chatId: string
  mode: AutomationMode; authorizedAt: number; scheduleFingerprint: string; promptFingerprint: string
  nextAt: string; scheduleRevision?: string; baselineMessageId?: string; blocked?: string; targets: AutomationTarget[]
  // Bindings saved before explicit scope review lack a snapshot and must be reviewed again.
  snapshot?: WorkflowState['workflows'][number]; sessionId?: string; ownedFingerprint?: string
  parallel?: boolean; inputNodeId?: string; candidates?: Record<string, string[]>; projects?: string[]
}
export type AutomationReceipt = {
  messageId: string; scheduleId: string; workflowId: string; version: number
  workspaceId: string; mode: AutomationMode; targets: AutomationTarget[]
  scheduledAt?: string; deliveredAt?: string; title?: string; runId?: string; previousRunId?: string
  outcome?: 'started' | 'draft' | 'skipped' | 'waiting' | 'blocked' | 'completed' | 'stopped' | 'partial' | 'obstructed'
  notice?: string; manual?: boolean; bindingId?: string; inputSeq?: number; startedAt?: string
}
export type AutomationState = { bindings: AutomationBinding[]; receipts: AutomationReceipt[] }
export type AutomationScheduleOption = {
  id: string; title: string; target: string; sessionId: string; workspaceId?: string; nextAt: string; rule: string
  status?: 'active' | 'paused' | 'ended'
}
export type AutomationPreview = {
  token: string; schedule: AutomationScheduleOption; template: string; templateId?: string; workflowId?: string
  sessionIds: string[]; version: number; mode: AutomationMode; projects?: string[]
  nativePrompt?: string; parallel?: boolean; inputNodeId?: string; created?: boolean
  workspaceId: string
  nodes: {
    title: string; prompt: string; target?: string; permission?: string; testCommand?: string
    model?: string; input?: boolean; materials?: string[]; project?: string
    // Display metadata only. Older hosts supply the preformatted fields above.
    targetIsLabel?: boolean
    modelDisplay?:
      | { kind:'routes'; constraint:string; routes:{ title:string; model?:string; excluded?:boolean }[] }
      | { kind:'inherit'; preset?:string }
    materialLabels?: { key: string; value: string }[]
  }[]
  edges: { from: string; to: string; condition: string; rule?: string; transfer: string[] }[]
}
export type AutomationListing = {
  available: boolean; schedules: AutomationScheduleOption[]
  bindings: (Pick<AutomationBinding, 'scheduleId' | 'templateId' | 'workflowId' | 'version' | 'workspaceId' | 'mode' | 'blocked' | 'parallel' | 'inputNodeId' | 'candidates'> & { candidatesUnavailable?: boolean })[]
}
export type KunState = {
  active: string; chats: Chat[]; index?: boolean; history: SessionRow[]
  activityItems?: ActivityItem[]
  activityThrough?: Record<string, number>
  stagedMaterials?: Record<string,{chatId:string; file:{name:string;bytes:number;attachmentId:string};image?:import('@deepseek-ai/dsh-attachment/types').ImageAttachmentRef}>
  materialVersions?: Record<string,MaterialRecord>
  withdrawn?: string[]
  supplementIds?: string[]
  tasks: Task[]; flows: WorkflowState; flowRevision: number; events: SourceEvent[]
  flowChats?: Record<string, string>
  automation?: AutomationState
}
export type Snapshot = Omit<KunState, 'automation'|'materialVersions'|'stagedMaterials'> & Directory & {
  revision: string; sources: SourceInfo[]
  automation?: { bindings: AutomationListing['bindings']; receipts: Omit<AutomationReceipt, 'targets'>[] }
}
export type TranscriptLine = { role: 'user' | 'assistant'; text: string; time: number; seq: number; turn?: number; requestId?: string; messageId?: string }
export const closed = (task: Task) => !task.unconfirmed && ['completed','failed','cancelled'].includes(task.status)
export function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label + '不能为空')
  return value.trim()
}
export function findTarget(directory: Directory, target: Target) {
  return directory.sessions.find(s => s.id === target.sessionId && s.workspaceId === target.workspaceId)
}

export function scheduleVisible(item:AutomationScheduleOption,directory:Directory & Partial<Pick<Snapshot,'automation'|'chats'>>,active:string) {
  if (!item.workspaceId) return item.sessionId===active || !!directory.chats?.some(chat=>chat.id===item.sessionId) &&
    !!directory.automation?.bindings.some(binding=>binding.scheduleId===item.id)
  return directory.workspaces.some(w=>w.id===item.workspaceId) &&
    !!findTarget(directory,{workspaceId:item.workspaceId,sessionId:item.sessionId})
}

export function previewVisible(preview:AutomationPreview,state:Pick<Snapshot,'sessions'|'workspaces'|'active'|'flows'>) {
  if (!scheduleVisible(preview.schedule,state,state.active)) return false
  const current = preview.workflowId ? state.flows.workflows.find(item=>item.id===preview.workflowId) :
    state.flows.templates.find(item=>item.id===preview.templateId)?.versions.at(-1)?.workflow
  const version = preview.workflowId ? current?.version ?? 1 :
    state.flows.templates.find(item=>item.id===preview.templateId)?.versions.at(-1)?.version
  const projects = preview.projects ?? [preview.workspaceId]
  return !!current && version===preview.version && projects.every(id=>state.workspaces.some(w=>w.id===id)) &&
    preview.sessionIds.every(id=>state.sessions.some(row=>row.id===id && projects.includes(row.workspaceId)))
}

export function targetOf(directory: Directory, target: Target) {
  const row = findTarget(directory,target)
  if (!row) throw new Error('目标已归档、不可访问或已移出项目，请重新选择。')
  return row
}

export function taskStatus(task: Task, state: Pick<KunState, 'flows'>) {
  const run = task.workflowId ? state.flows.runs.find(run => run.workflowId === task.workflowId && run.attempts.some(a=>a.id===task.id)) : undefined
  const attempt = run?.attempts.find(a => a.id === task.id)
  // Stopping coordination need not interrupt a shared or unconfirmed native turn.
  if (task.stoppedAt && !closed(task)) return '已停止协调 · 原轮次待核对'
  if (task.unconfirmed || task.unavailable || task.evidence?.ambiguous || task.modelMismatch) return '待核对'
  if (task.modelBlocked) return '模型受阻'
  if (attempt && (attempt.status === 'finished' || attempt.status === 'unknown')) return '待核对'
  if (attempt?.needsRetest) return run?.attempts.findLast(a=>a.nodeId===attempt.nodeId && !a.superseded)===attempt ? '当前版本待复验' : '历史版本已通过'
  if (attempt && attempt.waitingUpdate) return '等待新依据'
  if (attempt && attempt.status === 'passed') return attempt.result?.receiptOnly ? '已返回' : '已验证通过'
  if (attempt && attempt.status === 'blocked') return '等待条件'
  if (attempt && attempt.status === 'failed') return '验证失败'
  if (task.status === 'completed' && task.evidence?.replySeq === undefined) {
    // References and workspace-wide snapshots do not establish a delivery by this task.
    const returned = task.evidence?.files.some(f => f.path &&
      (f.kind === 'files' || (f.kind === 'changes' && f.tool && f.index === undefined)))
    if (!returned) return '待核对'
  }
  if (task.stoppedAt && task.status==='completed') return '已停止协调 · 原轮次已返回'
  return {
    sending:'正在投递', unknown:'待核对', accepted:'已接收', running:'运行中',
    completed:'已返回', failed:'失败', cancelled:'已取消',
  }[task.status]
}

export function needsAttention(label:ReturnType<typeof taskStatus>) {
  return label==='已停止协调 · 原轮次待核对' || label==='模型受阻' || label==='待核对' || label==='当前版本待复验' || label==='等待新依据' || label==='等待条件'
}
