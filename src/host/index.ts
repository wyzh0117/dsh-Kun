import { directory } from './profile.js'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { Snapshot, Send, FileRef, Target, Citation } from '../shared/protocol.js'
import { requireText } from '../shared/protocol.js'
import { handleMemoryRequest, memoryRewriteInstructions } from '../memory/host.js'
import { type WorkflowAction } from '../workflow/model.js'
import { recheckReplyGates, Workflows } from './workflows.js'
import { workflowAccess } from './workflow-access.js'
import { installAutomation, projectAutomation } from './automation.js'
import { installAgent, modelJSON } from './agent.js'
import { MemoryStore } from '../memory/store.js'
import { Catalog } from './directory.js'
import { WorkspaceAccess } from './workspace-access.js'
import { Store } from './store.js'
import { itemsFor, clearActivity } from './artifacts.js'
import { Sources, clearSourceEvents, type SourceGrant } from '../sources/host.js'
import { Tasks } from './tasks.js'
import { freezeHistory, historyLines, searchHistory, listReplies, referenceFile } from './references.js'

export const name = 'dsh-kun'
export const inject = ['profileContext','connection','sessionController','attachments','workspaceRegistry','sessionQuery','sessionProjections','sessions','agents','tools','fileUploads','llm','tokenMeter','systemPrompt']

export async function apply(ctx: Context, config: { sources?: SourceGrant[] } = {}) {
  const dataDir = directory(ctx.profileContext.dir,'kun')
  using opening = new DisposableStack()
  const db = opening.adopt(new Store(dataDir), store => store.close())
  const memory = opening.adopt(new MemoryStore(dataDir), store => store.close())
  const abort = new AbortController()
  const catalog = new Catalog(ctx, db, dataDir, abort.signal)
  const rights = new WorkspaceAccess(abort.signal,()=>db.notify())
  const sources = new Sources(ctx, db, config.sources)
  const tasks = new Tasks(catalog)
  ctx.effect(() => {
    const stores = opening.move()
    return async () => {
      abort.abort()
      db.notify()
      await Promise.allSettled(tasks.running)
      stores.dispose()
    }
  }, 'kun: release subscriptions and stores')
  const workflows = new Workflows(tasks)
  tasks.prepareReader = await installAgent(catalog, memory, tasks, workflows)
  await tasks.recover()
  db.change(recheckReplyGates)
  const automation = installAutomation(tasks, workflows)
  workflows.wake()

  async function api(input: Record<string, unknown>, signal: AbortSignal) {
    switch (input.action) {
      case 'identities':
        return db.read().chats.map(c => c.id)
      case 'snapshot': {
        const id = db.read().active
        await catalog.ensureChat(id)
        rights.sync(ctx.workspaceRegistry.list().flatMap(w=>ctx.workspaceRegistry.environments.get(w.defaultEnvironmentId)?.resources.map(r=>r.path)??[]).filter(path=>path!==catalog.neutral))
        const revision = db.revision
        const directory = await catalog.list()
        const state = db.read()
        const owners = new Map(directory.sessions.map(row => [row.id, row.workspaceId]))
        const access = workflowAccess(state, directory)
        const {stagedMaterials, materialVersions, ...visible}=state
        return { ...visible, ...directory, withdrawn:undefined, supplementIds:undefined, revision, sources: sources.list(),
          chats: state.chats.map(access.projectChat), flows: access.projectFlows(), tasks: state.tasks.flatMap(access.projectTask),
          flowChats: state.flowChats && Object.fromEntries(Object.entries(state.flowChats).filter(([id]) => access.workflowIds.has(id))),
          automation: projectAutomation(state,directory),
          activityThrough: undefined,
          activityItems: state.activityItems?.filter(item => !item.cleared && owners.get(item.sessionId) === item.workspaceId),
          history: state.history.filter(row => owners.get(row.id) === row.workspaceId),
          events: sources.events(directory.workspaces.map(w => w.id)) } satisfies Snapshot
      }
      case 'changes':
        await db.wait(String(input.revision), signal)
        if (!signal.aborted && input.revision===db.revision) rights.recheck()
        return { revision: db.revision }
      case 'index': {
        if (typeof input.enabled !== 'boolean') throw new Error('请选择是或否。')
        const history = input.enabled ? (await catalog.list()).sessions : []
        db.change(state => {
          if (state.index === undefined) {
            state.index = Boolean(input.enabled)
            state.history = history
          }
        })
        return true
      }
      case 'send': {
        const message = input.message as Send
        // A retry may arrive after the original project has become inaccessible.
        // A receipt never needs the original text, artifacts or tracking keys.
        const { id, status, acceptedSeq, actual, unconfirmed, error } = await tasks.send(message)
        return { id, status, acceptedSeq, actual, unconfirmed, error }
      }
      case 'withdraw':
        return tasks.withdraw(requireText(input.id, '请求标识'))
      case 'validate':
        await catalog.assertTarget(input.target as Target)
        return true
      case 'workflow':
        return workflows.action(input.operation as WorkflowAction, input.supplementId)
      case 'automation':
        return automation.request(input.request as Parameters<typeof automation.request>[0])
      case 'stage-material':
        return tasks.materials.stage(requireText(input.chatId,'对话'),requireText(input.receiptId,'上传回执'))
      case 'stop':
        return tasks.stop(requireText(input.id,'委托'))
      case 'download':
        return tasks.download(requireText(input.id,'会话'),input.ref as FileRef,requireText(input.taskId,'原委托'))
      case 'freeze-reference':
        return tasks.freezeReply(requireText(input.id, '会话'), input.workspaceId)
      case 'list-replies':
        return listReplies(catalog,requireText(input.id,'会话'),requireText(input.workspaceId,'原项目'),input.offset,input.limit)
      case 'freeze-history':
        return freezeHistory(catalog,requireText(input.id,'历史对话'),input.scope as Citation['scope'])
      case 'reference-file':
        return referenceFile(catalog,requireText(input.id,'会话'),input.workspaceId,requireText(input.path,'原路径'),input.citation as Citation | undefined)
      case 'read-reference':
        return tasks.readFrozenReply(input.citation as Citation)
      case 'items':
        return itemsFor(catalog, requireText(input.id, '会话'))
      case 'artifact':
        return tasks.openArtifact(requireText(input.id, '会话'), input.ref as FileRef, input.taskId)
      case 'record':
      case 'check':
      case 'result':
        return tasks.receipt(input.action,input.id,input.replySeq)
      case 'history': {
        const chat = db.read().chats.find(c => c.id === input.id)
        if (!chat) throw new Error('未找到此 Kun 对话。')
        return historyLines(catalog,chat.id)
      }
      case 'search':
        return searchHistory(catalog, String(input.query ?? ''), signal)
      case 'presets':
        return ctx.get('agentPresets')?.remoteExportList() ?? {presets:[]}
      case 'dismiss-greeting':
        db.change(state => {
          if (input.id !== state.active) throw new Error('当前对话已改变，请回到新的 Kun 对话。')
          const chat = state.chats.find(c => c.id === state.active)
          if (chat?.greeting === 'new') chat.greeting = 'dismissed'
        })
        return true
      case 'new':
        return catalog.replaceChat(input.id, input.preset === undefined ? undefined : requireText(input.preset,'预设'))
      case 'clear': {
        const directory = await catalog.list()
        db.change(s => {
          if (input.id !== undefined && input.id !== s.active) throw new Error('当前对话已改变，请重新核对。')
          clearActivity(s, directory)
          clearSourceEvents(s.events,input.events,directory.workspaces.map(w=>w.id))
        })
        return true
      }
      case 'memory': {
        const chat = db.read().active
        const refresh=async()=>(await catalog.list()).workspaces.map(w=>w.id)
        const result = await handleMemoryRequest(memory, input.request,
          { workspaceIds:await refresh(), refresh },
          (request,verify) => modelJSON(catalog, chat, memoryRewriteInstructions, request, signal, undefined,
            directory=>verify(directory.workspaces.map(w=>w.id))))
        if (result.kind==='preview' && chat!==db.read().active) throw new Error('当前对话已变化，未返回预览。')
        if (result.kind === 'changed') db.notify()
        return result
      }
      default: throw new Error('不支持的操作。')
    }
  }

  // Exact Connection routes are authenticated and restricted by DSH to owner peers.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/kun', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
          return new Response(null, { status: 415 })
        const input = await request.json()
        requireText(input?.action, '操作')
        const result = await tasks.track(api(input, request.signal))
        if (result instanceof Response) return result
        return Response.json({ result }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : '操作未完成。' }, { status: 400 })
      }
    },
  }), 'kun: owner API')
}
