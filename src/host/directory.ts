import { realpathSync } from 'node:fs'
import { accessibleDirectory } from './workspace-access.js'
import { requireDirectory } from './files.js'
import type {} from '@deepseek-ai/dsh-working-directory'
import { directory } from './profile.js'
import { choice, ModelError, verifyModel } from './models.js'
import { sameModel, type ModelRoute } from '../shared/models.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-session-title/types'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-app-boot'
import type { Directory, SessionRow, Target } from '../shared/protocol.js'
import type { Store } from './store.js'
import { newChat } from './store.js'

function managed(preset: unknown) {
  return typeof preset === 'string' && /^(?:dsh-)?superagent(?:[-_.:/]|$)/i.test(preset)
}

// null is a valid projection for an import without a recorded preset.
// An absent cell, on the other hand, cannot attest to the current role.
function ordinaryRole(preset:unknown) {
  if (preset===null) return true
  if (typeof preset!=='string' || !preset.trim()) return undefined
  return !managed(preset)
}

export function isOrdinary(header: SessionHeader) {
  return header.origin !== 'subagent' && header.origin !== 'side' && !header.delegationDepth
    && !managed(header.agentPreset)
}

export class Catalog {
  readonly neutral: string
  readonly excluded = new Set<string>()
  private readonly opening = new Map<string, Promise<void>>()
  private changing = false

  constructor(readonly ctx: Context, readonly db: Store, readonly dir: string, readonly signal: AbortSignal) {
    this.neutral = directory(dir,'workspace')
    for (const chat of db.read().chats) this.excluded.add(chat.id)
  }

  async replaceChat(previous: unknown, preset?: string) {
    if (this.changing || previous !== this.db.read().active) throw new Error('当前对话已改变，请刷新后核对。')
    this.changing = true
    try {
      const next = newChat()
      await this.open(next.id, preset)
      this.db.change(state => {
        if (state.active !== previous) throw new Error('对话已切换。')
        state.chats.find(c => c.id === previous)!.archivedAt = Date.now()
        state.chats.push(next)
        state.active = next.id
      })
      return next
    } finally {
      this.changing = false
    }
  }

  async ensureChat(id: string) {
    if (this.db.read().active !== id) throw new Error('此对话已归档，请返回当前对话。')
    if (this.ctx.sessions.get(id as SessionId)) return
    const current = this.opening.get(id)
    if (current) return current
    const opening = this.open(id).finally(() => this.opening.delete(id))
    this.opening.set(id, opening)
    await opening
  }

  private async open(id: string, preset?: string) {
    this.excluded.add(id)
    const sessionId = id as SessionId
    const existing = (await this.ctx.sessionQuery.listSessions(this.signal)).find(s => s.header.id === id)
    if (existing) {
      if (existing.header.cwd !== realpathSync(this.neutral)) throw new Error('Kun 会话目录不匹配，已停止。')
      const opened = await this.ctx.sessionController.resolveAgent(sessionId)
      if ('error' in opened) throw opened.error
    } else {
      // Omission delegates the saved preference and fallback to the Host registry.
      // Never take the staged choice of the ordinary New Session screen.
      const chat = await this.ctx.sessionController.create({ sessionId, cwd: this.neutral, ...(preset && { agentPreset: preset }) })
      if (preset && chat.agentPreset !== preset) throw new Error('宿主未能应用所选预设，未切换对话。')
      if (chat.sessionId !== sessionId) throw new Error('新会话标识不符，请检查原会话。')
      await this.ctx.sessionController.rename({sessionId,title:'Kun'})
      const live = this.ctx.sessions.get(sessionId)
      if (live) await this.ctx.sessions.flush(live)
    }
  }

  owner(id:string, check:'header'|'current'='header') {
    const registry=this.ctx.workspaceRegistry
    if (this.excluded.has(id) || registry.archivedSessionIds.includes(id as SessionId)) return
    for (const w of registry.list()) {
      if (registry.get(w.id)!==w) continue
      const header=w.getSessionHeaders().find(h=>h.id===id && isOrdinary(h))
      if (!header) continue
      // Use after async grants have been checked. Another target may have
      // changed role, been removed or lost path access while awaiting a peer.
      if (check==='current' && this.cachedOrdinary(header)!==true) return
      const project=this.project(w)
      if (project) return {...project,title:w.title,...this.location(header)}
    }
  }

  async assertTarget(target: Target) {
    const workspace = this.owner(target.sessionId)
    if (!workspace || workspace.id !== target.workspaceId
      || !await this.ordinaryPreset(target.sessionId)
      || this.owner(target.sessionId,'current')?.id !== workspace.id) {
      throw new Error('会话已归档、不可访问或项目已改变，未发送。')
    }
  }

  private async ordinaryPreset(id: string) {
    const projection = await this.ctx.sessionController.projections({sessionId:id as SessionId},this.signal)
    return projection?.kind === 'sequenced' && ordinaryRole(projection.values.agentPreset)===true
  }

  private cachedOrdinary(header:SessionHeader) {
    // Creation headers never change when a new role is selected. Like the
    // native directory, keep reads local to a row and never replay a cold log.
    try {
      const live = this.ctx.sessions.get(header.id)
      const registry = this.ctx.sessionProjections
      const projection = live ? registry.getProjections(live,['agentPreset']) :
        registry.getProjectionsFromCache(header,['agentPreset'],{acceptLowerFormatVersion:true})
      if (!projection || 'error' in projection || projection.meta?.agentPreset?.error) return undefined
      return ordinaryRole(projection.values.agentPreset)
    } catch {
      this.signal.throwIfAborted()
      return undefined
    }
  }

  private location(header:SessionHeader):Pick<SessionRow,'cwd'|'remote'|'startDirectory'> {
    const startDirectory=header.cwd
    const live=this.ctx.sessions.get(header.id)
    const registry=this.ctx.sessionProjections
    try {
      const keys=['workingDirectory','workingDirectoryHost'] as const
      const view=live ? registry.getProjections(live,keys) :
        registry.getProjectionsFromCache(header,keys,{acceptLowerFormatVersion:true})
      if (view && !('error' in view) && !view.meta?.workingDirectory?.error && !view.meta?.workingDirectoryHost?.error) {
        const host=view.values.workingDirectoryHost
        return {startDirectory,cwd:host?.cwd ?? view.values.workingDirectory ?? startDirectory,...(host && {remote:true})}
      }
    } catch { this.signal.throwIfAborted() }
    return {startDirectory}
  }

  private project(workspace:Workspace) {
    const store=this.ctx.workspaceRegistry.environments
    const env=store.get(workspace.defaultEnvironmentId)
    if (!env) return
    const path=store.mainDirectory(env.id)
    const paths=env.resources.map(r=>r.path).filter(p=>p!==this.neutral && accessibleDirectory(p))
    if (paths.length) return {id:workspace.id,name:workspace.title,path,paths}
  }

  currentWorkspace(id:string) {
    const workspace=this.ctx.workspaceRegistry.get(id as WorkspaceId)
    return workspace && this.project(workspace)
  }

  async accessible(id:string) {
    return !!this.currentWorkspace(id)
  }

  async create(workspaceId: string, id: string, title: string, stillNeeded: () => boolean, options?: {cwd?:string;agentPreset?:string;model?:ModelRoute}) {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId as WorkspaceId)
    if (!workspace || !await this.accessible(workspaceId))
      throw new Error('目标工作区不可用。')
    this.signal.throwIfAborted()
    if (!stillNeeded()) return false
    const project=this.currentWorkspace(workspaceId)
    const cwd=requireDirectory(project,options?.cwd ?? project?.path)
    // DSH create accepts either cwd or workspaceId. For an explicit secondary
    // directory, attach before the first turn so DSH follows this environment.
    const secondary=cwd!==project?.path
    const created = await this.ctx.sessionController.create({ ...(secondary ? {cwd} : {workspaceId: workspace.id}), sessionId: id as SessionId,
      ...(options?.agentPreset && {agentPreset:options.agentPreset}) })
    if (created.sessionId !== id) throw new Error('新建 Session 身份不符，已停止投递。')
    const initial=this.ctx.sessions.get(created.sessionId)
    if (initial?.header.cwd!==cwd) throw new Error('新会话的实际起始目录不符，未投递。')
    const fresh=options?.model && this.ctx.agents.get(created.sessionId)
    const checkpoint=initial.seq
    requireDirectory(this.currentWorkspace(workspaceId),cwd)
    if (secondary) await workspace.attachSession(created.sessionId)
    if (options?.agentPreset && created.agentPreset!==options.agentPreset)
      throw new Error('指定预设未生效，已停止投递。')
    if (options?.model) {
      if (!stillNeeded()) return false
      // The public controller also saves a profile default. Only change the
      // new Agent and verify the actual recorded choice before admission.
      const selected=await verifyModel(this,options.model)
      this.signal.throwIfAborted()
      if (!stillNeeded()) return false
      const agent=this.ctx.agents.get(created.sessionId)
      if (!agent || agent!==fresh || agent.session!==initial || initial.seq!==checkpoint ||
          agent.status!=='idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length ||
          this.owner(id,'current')?.id!==workspaceId)
        throw new ModelError('新会话已有活动、选择或归属变化，未覆盖也未派发。')
      requireDirectory(this.currentWorkspace(workspaceId),cwd)
      agent.model.select(choice(selected))
      const actual=agent.model.current()
      if (!actual || !sameModel(actual,selected)) throw new ModelError('指定模型或推理档位未生效，已停止投递。')
    }
    await this.ctx.sessionController.rename({ sessionId: created.sessionId, title })
    const session = this.ctx.sessions.get(created.sessionId)
    if (session) await this.ctx.sessions.flush(session)
    return true
  }

  async list(): Promise<Directory> {
    const rows = await this.ctx.sessionController.list({}, this.signal)
    const byId = new Map(rows.items.map(row => [row.sessionId, row]))
    const sessions: SessionRow[] = []
    const unverified: NonNullable<Directory['unverified']> = []
    this.signal.throwIfAborted()
    const registry=this.ctx.workspaceRegistry
    const archived = new Set(registry.archivedSessionIds)
    const workspaces = registry.list().flatMap(w => {
      const project=this.project(w)
      if (!project) return []
      let count = 0
      for (const header of w.getSessionHeaders()) {
        const row = byId.get(header.id)
        if (!row || !isOrdinary(header) || archived.has(header.id) || this.excluded.has(header.id)) continue
        const ordinary = this.cachedOrdinary(header)
        if (ordinary === undefined) count++
        if (!ordinary) continue
        const title = row.projections?.values.title
        const continuedQuestions=row.projections?.values.userQuestions?.active.filter(q=>q.state==='continued').length
        sessions.push({ ...this.location(header), ...(!(typeof title==='string' && title) && {defaultTitle:true as const}), id: header.id, workspaceId: w.id, title: typeof title === 'string' && title || (row.blank ? '新会话' : '未命名会话'),
          updatedAt: row.updatedAt, running: row.running, live: row.agentAvailable, blank: row.blank,
          ...(continuedQuestions!==undefined && {continuedQuestions}) })
      }
      if (count) unverified.push({workspaceId:w.id,count})
      return [{...project,...(w.title === 'default-workspace' ? {name:'默认工作区',defaultName:true as const} : {name:w.title})}]
    })
    return { workspaces, sessions, ...(unverified.length && { unverified }) }
  }
}
