import { t as tr, connectLocale, localeTag, uiMessage } from './i18n.js'
import { useMemo, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConversationStore } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { availability, useSessionEntry } from './catalog.js'
import { Hint } from './hint.js'
import { deliveryLinks } from './deliveries.js'
import { MarkdownHost } from './markdown.js'
import { KunDrops } from './drop.js'
import { ComposerTools, ConversationFeed, createPlaces, type Place } from './places.js'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-agent-preset/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import { sessionModes } from './modes.js'
import { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
import { useRequests } from '../requests/index.js'
import { call, createHost, useSaved } from './api.js'
import { address } from '../shared/routing.js'
import { closed, findTarget, type Task, type Snapshot } from '../shared/protocol.js'

import { hasArchivedDraft, useComposer, type ArchivedDraft } from './composer.js'
import { Dialog, History, Icon, Original, Activity, Environment, FrozenReply, TargetList, errorText, originalHandler, projectName, sessionLabel, type Detail } from './panel.js'
import { checkReceipt, feed, taskRows, requestMemory, resultProps, Completed } from './feed.js'
import { WorkflowEditor, WorkflowPreview, WorkflowTrajectory, WorkflowSummary, type WorkflowSelection } from '../workflow/WorkflowEditor.js'
import { AutomationDialog } from './automation.js'
import { type WorkflowAction } from '../workflow/model.js'
import { MemoryPanel } from '../memory/ui.js'
import type { ModelMemorySource } from '../memory/contract.js'
import { MonitoringOptions, SourceNotices, SourcePanel } from '../sources/ui.js'

declare const KUN_CSS: string
const panel = 'kun' as MainPanelId
export const inject = ['slots','sessions','layout','uiWorkspace','uiSession','uiConversation','contextMenus','sidebarRight','conversation','connection','configForms','fileUpload','remote','remote.session','locale','remoteAccess']

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { kun: unknown }
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap { 'kun.dialogs': { kind:'single'; scope:'session'; owner:{content:ReactNode} } }
}

declare const KUN_PATH: string
function Mark({size}: PropsRuntime<'sidebar.panellist'>) {
  return <svg aria-hidden="true" data-kun-mark="" width={size} height={size} viewBox="0 0 1280 1280" stroke="none">
    <path fill="currentColor" fillRule="evenodd" transform="translate(12 0)" d={KUN_PATH}/>
  </svg>
}

const welcome = 'kun-welcome'
const workflowTab = 'kun-workflows'
type MainProps = PropsRuntime<'conversation.session.header.utilities'> & PropsRenderSlots<'kun.dialogs'>
  & PropsRenderFactories & PropsStore<ConversationStore>
type AppProps = { ctx:Context; state:Snapshot; slots:MainProps; offline:string; session:SessionReference;
  archivedDrafts: ArchivedDraft[]; forgetDraft: (id:SessionId) => void; places:ReturnType<typeof createPlaces> }
function App({ctx, state:raw, slots, offline, session, archivedDrafts, forgetDraft, places}: AppProps) {
  const language = localeTag()
  // Preserve literal user names even when identical to a built-in fallback.
  const state = useMemo(() => language==='zh-CN' ? raw : ({
    ...raw,
    workspaces:raw.workspaces.map(w => w.defaultName ? {...w,name:tr(w.name)} : w),
    sessions:raw.sessions.map(s => s.defaultTitle ? {...s,title:tr(s.title)} : s),
    chats:raw.chats.map(c => c.defaultTitle ? {...c,title:tr(c.title)} : c),
  }),[raw,language])
  const { SessionProvider, renderSlot, renderFactorySlot } = slots
  const tab = slots.useStore(s => s.view)
  const [detail, setDetail] = useState<Detail>()
  const [chosen, choose] = useState('')
  const [available, options] = useState<AgentPresetRoster>({presets:[]})
  const tools = ctx.configForms.get<{enabled:boolean}>('ui-settings')
  const coding = useSyncExternalStore(listener=>tools.subscribe(listener),()=>tools.getSnapshot().value?.enabled)
  const modeSettings = ctx.configForms.get<{chatEnabled?:boolean}>('ui-agent-preset')
  const modes = useSyncExternalStore(listener=>modeSettings.subscribe(listener),()=>modeSettings.getSnapshot())
  const registry = ctx.configForms.get('agent-preset-registry')
  const revision = useSyncExternalStore(listener=>registry.subscribe(listener),()=>registry.getSnapshot().revision)
  const {modern,choices:roster} = sessionModes(available,modes,coding)
  const modeLabel = (row:AgentPresetRoster['presets'][number]) => modern
    ? presetDisplayText(row,ctx.locale.bind('settings.agentPreset')).name : row.name || row.id
  const defaultMode = roster.find(row=>row.isDefault)
  const unavailable = !!chosen && !roster.some(row=>row.id===chosen)
  useEffect(() => {
    if (detail?.type !== 'new') {
      choose('')
      options({presets:[]})
      return
    }
    let live = true
    void call<AgentPresetRoster>('presets').then(data => {
      if (live) options(data)
    }).catch(e=>{ if(live) { options({presets:[]}); fail(errorText(e)) } })
    return () => { live=false }
  },[detail?.type,revision])
  const [error, fail] = useState('')
  const [saving,busy] = useState<'saving'|'opening'|null>(null)
  const [workflowId, select] = useSaved<string | undefined>(state.active + '/workflow',undefined)
  const [hidden, hide] = useSaved<string | undefined>(state.active + '/hiddenPreview',undefined)
  const [selection, selected] = useState<WorkflowSelection | null>(null)
  const dev = ctx.configForms.developerTools.enabled
  const diagnostics = useSyncExternalStore(dev.subscribe,dev.getSnapshot)
  const presets = session.binding.session.projections.faceOf('agentPreset')
  const preset = useSyncExternalStore(presets.subscribe,presets.getSnapshot)
  const active = tab === workflowTab ? 'Workflows' : tab === 'trajectory' && diagnostics ? 'Trajectory' : 'Chat'
  function view(name:'Chat'|'Trajectory'|'Workflows') {
    const id = name === 'Workflows' ? workflowTab : name.toLowerCase()
    ctx.uiConversation.binding(session.binding).activate(id)
    slots.actions.setView(id)
  }
  const [seenEvents,rememberEvents]=useState<Pick<Snapshot['events'][number],'id'|'source'|'version'>[]>([])
  const show = (next?:Detail) => {
    if (next?.type==='clear') rememberEvents(state.events.map(({id,source,version})=>({id,source,version})))
    fail('')
    setDetail(next)
  }
  const close = () => show()
  const composer = useComposer(ctx,session,state,show,active === 'Workflows' ? selection : null)
  const open = (id:string) => {
    if (id === state.active) { show(); view('Chat'); return }
    const archive = state.chats.find(c => c.id === id && c.archivedAt)
    if (archive) { show({type:'history',chat:archive}); return }
    if (state.sessions.some(s => s.id === id)) {
      show()
      void ctx.uiWorkspace.openSession(id as SessionId)
    } else fail(tr("原会话不可访问，请检查归档和项目权限。"))
  }
  const actions = {state,show,open,cite:composer.cite}
  const rows = taskRows(state)
  const requests = useRequests({ ctx, activeSession:session.sessionId, tasks:rows, openSession:open, SessionProvider, renderFactorySlot,
    openResult:id=>{
      const task = state.tasks.find(t=>t.id===id)
      if (task) show({type:'result',task})
    } })
  const graph = state.flows.workflows.find(g=>g.id===workflowId) ??
    state.flows.workflows.findLast(g=>state.flowChats?.[g.id]===state.active)
  const suggestions = state.tasks.filter(t=>t.chatId===state.active && t.suggestedFlow)
  const suggested = suggestions.at(-1)?.suggestedFlow
  const [seen, mark] = useSaved<string | undefined>(state.active + '/suggestion',undefined)
  useEffect(() => {
    if (suggested && seen !== suggested) { mark(suggested);select(suggested);hide(undefined) }
  },[suggested,seen])
  const openFlow = (id:string) => { select(id);hide(undefined);view('Workflows') }
  const activeFlow = graph && resultProps(actions,graph.id,openFlow)
  const preview = active === 'Chat' && graph && graph.nodes.length > 0 && graph.id !== hidden &&
    <div className="kun-preview">
      <WorkflowPreview workflow={graph} run={activeFlow?.run} onOpen={openFlow}
        workspaceName={graph.workspaceId ? projectName(state,graph.workspaceId) : undefined} />
      <button className="kun-btn" aria-label={tr("关闭预览")} title={tr("关闭预览，保留任务")} onClick={() => hide(graph.id)}><Icon name="close" size={13}/></button>
    </div>
  const canvas = <WorkflowEditor state={state.flows} workflowId={graph?.id} workspaces={state.workspaces} sessions={state.sessions}
    onSelectWorkflow={id=>{ select(id);hide(undefined) }}
    onCheck={checkReceipt} chatId={state.active} tasks={state.tasks} bindings={state.automation?.bindings}
    onContinue={async (attemptId:string,text:string,id:string)=>{
      const task=state.tasks.find(t=>t.id===attemptId && (t.kind==='workflow' || t.kind==='dispatch'))
      if (!task?.sessionId || !task.workspaceId || !task.workflowId || !task.nodeId ||
          task.acceptedSeq===undefined || task.unconfirmed || task.stoppedAt) throw new Error(tr("原委托还未确认接收、已停止或不可访问。"))
      const response=await call<Task>('send',{message:{id,text,chatId:state.active,mode:'queue',
        target:{sessionId:task.sessionId,workspaceId:task.workspaceId},
        followUp:{workflowId:task.workflowId,nodeId:task.nodeId,attemptId}}})
      if (response.id!==id || response.acceptedSeq===undefined || response.unconfirmed)
        throw new Error(response.error || tr("接收情况待核对，请查看原会话。"))
      const record=await call<Task>('record',{id})
      if (record.sessionId!==task.sessionId || record.followUp?.attemptId!==attemptId)
        throw new Error(tr("原委托已变化，请在收件箱核对接收者。"))
      return record
    }}
    onOpenReference={activeFlow?.onOpenReference}
    onStageMaterial={async file=>{
      const uploaded=await ctx.fileUpload.upload(session.sessionId,file,file.name)
      if (!uploaded.ok) throw new Error(tr("附件上传失败，请检查连接。"))
      return call('stage-material',{chatId:state.active,receiptId:uploaded.value.receiptId})
    }}
    onAction={(operation:WorkflowAction) => call('workflow',{operation})} onOpenSession={open}
    onAutomation={workflowId=>show({type:'automation',workflowId})}
    onShowTrajectory={diagnostics ? id=>{ select(id);view('Trajectory') } : undefined}
    onShowChat={id=>{ select(id);hide(undefined);view('Chat') }} onSelectionChange={selected}/>
  async function confirm(operation:'new'|'clear') {
    if (saving) return
    busy('saving')
    try {
      await call(operation,{id:state.active,...(operation==='new' ? {preset:chosen || undefined} : {events:seenEvents})})
      if (operation==='new') {
        // The acknowledgement can precede the Host snapshot. Keep the
        // transition visible until Main leaves this archived controller.
        busy('opening')
        composer.discard()
        forgetDraft(session.sessionId)
        return
      }
      close()
    } catch (e) { fail(errorText(e)) }
    busy(null)
  }
  const openMemory = (source:ModelMemorySource) => {
    const chat = state.chats.find(c=>c.id===source.sessionId)
    if (chat) show({type:'history',chat,messageId:source.messageId})
    else open(source.sessionId)
  }
  function extra() {
    if (!detail) return
    switch (detail.type) {
      case 'target': {
        const row = detail.target && findTarget(state,detail.target)
        return <Dialog title={row?tr("绑定通信目标"):tr("选择通信目标")} close={close}>
          {row ? <>
            <p><strong>{sessionLabel(state,row)}</strong></p>
            <p className="kun-secondary">{tr("Kun 会先理解整条消息。单次通信在目标接收后解除。持续通信会保留到手动解除或开启新对话。")}</p>
            <footer className="kun-row"><button className="kun-btn" onClick={()=>show({type:'target'})}>{tr("重新选择")}</button><span className="kun-space"/>
              <button className="kun-btn" disabled={composer.freeze} onClick={()=>composer.bind(row,true)}>{tr("持续通信")}</button>
              <button className="kun-btn kun-action" disabled={composer.freeze} onClick={()=>composer.bind(row,false)}>{tr("单次通信")}</button></footer>
          </> : <>
            {detail.target && <p role="alert">{tr("原目标已失效，请重新选择。")}</p>}
            <TargetList state={state} choose={session=>show({type:'target',target:address(session)})}/>
          </>}
        </Dialog>
      }
      case 'clear':
      case 'new': {
        const fresh = detail.type === 'new'
        if (fresh && saving==='opening') return <Dialog title={tr("开启新对话")} close={close}>
          <p role="status">{uiMessage(offline) || tr("正在打开 Kun…")}</p>
        </Dialog>
        return <Dialog title={fresh?tr("开启新对话"):tr("清空 Kun 的面板记录")} close={close}>
          <p>{fresh?tr("当前对话会归档为只读。新对话解除绑定，运行中的任务、待处理请求和记忆会保留。")
            :tr("仅移除面板中的已结束活动、相应结果和已见来源事件链接。运行中、待核对、待处理或已暂缓的问题仍保留。原会话、原件、对话历史、工作流、记忆和底层记录不受影响。")}</p>
          {fresh && <label className="kun-row">{tr("本次预设")}<select aria-label={tr("本次预设")} value={chosen} onChange={e=>choose(e.target.value)}>
              <option value="">{tr("跟随 DSH 默认值")}{defaultMode && ' · '+modeLabel(defaultMode)}</option>
              {unavailable && <option disabled value={chosen}>{chosen} · {tr("预设已不可用，请重新选择。")}</option>}
              {roster.map(row=><option key={row.id} value={row.id}>{modeLabel(row)}</option>)}
            </select></label>}
          {fresh && composer.hasDraft && <p className="kun-warning">{tr("当前未发送的文字、附件和引用将被清除。")}</p>}
          {fresh && composer.freeze && <p>{tr("正在核对投递，请先检查回执。")}</p>}
          {error && <p role="alert">{uiMessage(error)}</p>}
          <footer className="kun-row"><span className="kun-space"/><button className="kun-btn" onClick={close}>{tr("取消")}</button>
            <button className="kun-btn kun-action" disabled={!!saving || fresh && (composer.freeze || unavailable)}
              onClick={()=>void confirm(fresh?'new':'clear')}>{fresh?tr("确认开启"):tr("确认清空")}</button></footer>
        </Dialog>
      }
      case 'reply': return <FrozenReply state={state} citation={detail.citation} show={show} open={open} replace={composer.replaceCitation}/>
      case 'history': return <History {...actions} chat={detail.chat} messageId={detail.messageId}
        pending={detail.chat?.archivedAt ? requests.archivedRequest(detail.chat.id) : null}/>
      case 'automation': return <AutomationDialog state={state} workflowId={detail.workflowId} close={close}/>
      case 'run': {
        const run=state.flows.runs.find(r=>(r.id??r.workflowId)===detail.runId)
        const props=run && resultProps(actions,run.workflowId,id=>{close();openFlow(id)},run)
        return <Dialog title={tr("运行结果")} close={close}>
          <div className="kun-scroll">{props?.workflow ? <WorkflowSummary {...props}/> : tr("运行记录不可访问。")}</div>
        </Dialog>
      }
      case 'deliveries': {
        const live = detail.matches.filter(item=>state.tasks.some(t=>t.id===item.task.id && !t.unavailable))
        return <Dialog title={tr("交付原件")} close={close}>
          {!live.length && <p role="alert">{tr("原件不可用，请核对交付记录与项目权限。")}</p>}
          {live.map(({task,file,replySeq},i)=><button key={i} className="kun-btn kun-entry" onClick={()=>show({type:'result',task,file,replySeq})}>
            {task.title} · {new Date(task.priorResults?.find(r=>r.evidence.replySeq===replySeq)?.endedAt ?? task.endedAt ?? task.createdAt).toLocaleString(localeTag())} · {file.path}
          </button>)}
        </Dialog>
      }
      case 'result':
      case 'item': return <Original {...actions} info={detail}/>
      case 'memory': return <MemoryPanel request={requestMemory} workspaces={state.workspaces}
        initial={detail} close={close} openSource={openMemory}/>
      case 'sources': return <SourcePanel sources={state.sources} events={state.events} workspaces={state.workspaces}
        onCompose={(text,source)=>{composer.compose(text,source);view('Chat')}}
        onSchedule={()=>{close();ctx.layout.selectPanel('schedules' as MainPanelId)}} onClose={close}/>
      case 'monitor': return <MonitoringOptions request={detail.request}
        onCompose={text=>{composer.compose(text);view('Chat')}} onClose={close}/>
    }
  }
  const timeline = feed(actions,requests,openFlow,t=>{
    if (t.proposal && composer.compose(t.proposal.text,undefined,t.proposal.target)) view('Chat')
  })
  const place:Place = {
    id:state.active, navigate:type=>show({type}), tails:timeline.tails, tools:composer.tools, canvas,
    openNotice:({taskId,runId})=>{
      const task=taskId && state.tasks.find(t=>t.id===taskId && !t.unavailable)
      if (task) show({type:'result',task})
      else if (taskId) fail(tr("原委托不可访问，请核对项目权限。"))
      else if (runId) show({type:'run',runId})
      else show({type:'automation'})
    },
    environment:<Environment actions={actions}/>,
    activity:<Activity actions={actions} pendingIds={requests.pendingIds}/>,
    dock:<>
      <div className="kun-notices" role="status">
        {requests.statusText && <span>{requests.statusText}</span>}
        {requests.health !== 'ready' && <button className="kun-btn" onClick={requests.retry}>{tr("重试同步")}</button>}
        {requests.notice && <span title={requests.notice}>{requests.notice}</span>}
      </div>
      {(preset==='chat' || preset==='minimal') && <div className="kun-warning" role="status">
        {preset==='chat'?tr("Chat 预设会筛选工具，部分协作操作可能不可用。"):tr("Minimal 使用独立系统提示，可能不加载协作指令。")}{tr("可在「开启新对话」选择其他预设。")}</div>}
      {(offline || error && !detail) && <div className="kun-warning" role="alert">{uiMessage(offline||error)}{!offline && <button className="kun-btn" onClick={()=>fail('')}>{tr("关闭")}</button>}</div>}
      {archivedDrafts.map(draft => <div className="kun-warning kun-row" key={draft.ref.sessionId}>
        <span className="kun-grow">{tr('其他窗口已归档「{0}」。本窗口的未发草稿已保留。',state.chats.find(c=>c.id===draft.ref.sessionId)?.title ?? tr("旧对话"))}</span>
        <button className="kun-btn" disabled={composer.freeze} onClick={() => {
          try { if (composer.restore(draft)) { forgetDraft(draft.ref.sessionId);view('Chat') } }
          catch (e) { fail(errorText(e)) }
        }}>{tr("取回旧草稿")}</button>
      </div>)}
          {state.index===undefined && <div className="kun-first">
            <span>{tr("是否建立轻量历史索引？只记标题、项目、时间和状态，不读正文。")}</span>
            {[true,false].map(v=><button className="kun-btn" key={String(v)} onClick={()=>void call('index',{enabled:v}).catch(e=>fail(errorText(e)))}>{v?tr("是"):tr("否")}</button>)}
          </div>}
      {preview}{composer.dock}
    </>
  }
  useLayoutEffect(() => places.set(place))
  useLayoutEffect(() => () => places.reset(state.active), [state.active,places])
  return <>
    <div className="kun">
      <Hint label={requests.statusText || tr("任务收件箱")} side="bottom">
        <button className="kun-btn kun-inbox" onClick={requests.openInbox} aria-label={tr("任务收件箱")}>
          <Icon name="inbox" size={17}/>
          {requests.count>0 && <span className="kun-pending">{requests.health==='ready'?'':tr("上次")}{requests.count}</span>}
        </button>
      </Hint>
    </div>
    <ConversationFeed id={state.active} active={active} handlers={{...composer.handlers, openDelivery:(turn,path)=>originalHandler(show,deliveryLinks(state,state.active,turn))(path)}}
      before={<>{composer.welcome}{timeline.before}</>} after={<>{timeline.after}{timeline.queue}</>}
      trajectory={activeFlow && <div className="kun-inline"><WorkflowTrajectory {...activeFlow}/></div>}/>
    <KunDrops state={state} freeze={composer.freeze} bind={composer.bind} cite={composer.cite}/>
    {renderSlot('kun.dialogs',{content:<MarkdownHost.Provider value={ctx}>
      {requests.inbox}
      <SourceNotices events={state.events} onOpen={()=>show({type:'sources'})}/>
      {extra()}
    </MarkdownHost.Provider>})}
  </>
}

export function apply(ctx: Context) {
  ctx.effect(() => connectLocale(ctx.locale), 'Kun locale')
  function useLanguage() {
    return useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot().active)
  }
  let retained:SessionReference | undefined
  const places = createPlaces()
  const {useHost,dispose}=createHost()
  ctx.effect(()=>dispose,'kun: shared status subscription')
  ctx.slots.inject('shell.overlay',()=>ctx.slots.register({
    name:'shell.overlay',id:'kun.notices',order:10,
  },()=>{
    useLanguage()
    const {state,offline}=useHost(true)
    if (!state || offline) return null
    return <div className="kun"><Completed state={state} go={item=>{
      if (!places.openNotice(state.active,item)) ctx.layout.selectPanel(panel)
    }}/></div>
  }))
  ctx.effect(()=>ctx.contextMenus.register(places.menu),'kun: session menu')
  // DSH publishes a separate activity target. No user event, model turn or job is created.
  ctx.uiConversation.views.register({
    target:welcome, create:()=>({empty:false,replace:()=>true,apply:()=>true}),isActive:Boolean,
  })
  ctx.uiConversation.views.register({
    target:workflowTab, create:()=>({empty:false,replace:()=>false,apply:()=>false}),
  })
  const archivedDrafts = new Map<SessionId,ArchivedDraft>()
  const unfinished = new Map<SessionId,SessionReference>()
  const known = new Set<string>()
  let route = () => {}
  const masked = document.createElement('style')
  const mask = (ids:string[]) => {
    for (const id of ids) known.add(id)
    route()
    const styles = ids.filter(id=>/^session-[a-f0-9-]+$/.test(id)).map(id=>
      '[data-row-key="session:' + id + '"]{display:none!important}').join('\n')
    if (masked.textContent!==styles) masked.textContent = styles
  }
  function opening(entry: ReturnType<typeof useSessionEntry>, error:string) {
    return <div className="kun" role="status">
      {uiMessage(error) || (entry.ready?tr("正在打开 Kun…"):entry.retry?tr("原会话尚未同步。"):tr("正在同步 Kun 会话…"))}
      {entry.retry && <button type="button" className="kun-btn" onClick={entry.retry}>{tr("重新同步")}</button>}
    </div>
  }
  function Main(props:MainProps) {
    useLanguage()
    const {state,offline} = useHost()
    const [session,set] = useState<SessionReference>()
    const [error,fail] = useState('')
    const [recoverable,showRecoverable] = useState(() => [...archivedDrafts.values()])
    const active = state?.active
    const entry=useSessionEntry(ctx.sessions,active)
    const ongoing = useSyncExternalStore(ctx.sessions.list.subscribe,()=>JSON.stringify(state?.chats.filter(c => c.archivedAt &&
      availability(ctx.sessions,c.id)==='ready' &&
      state.tasks.some(t => t.sessionId === c.id && !closed(t) && t.status !== 'unknown')).map(c => c.id) ?? []))
    useEffect(() => {
      // Keep the native conversation facet alive when archiving an active
      // request. Never recreate an answer or retain previously closed work.
      const ids = new Set<SessionId>(JSON.parse(ongoing))
      for (const id of ids) if (!unfinished.has(id) && availability(ctx.sessions,id)==='ready') {
        let ref:SessionReference
        try { ref=ctx.sessions.retain(id,{source:'kunRequest',facets:{conversation:true}}) }
        catch { continue } // Removed during catalog publication. No ticket without a binding.
        unfinished.set(id,ref)
        void ref.ready.catch(()=>{ /* No ticket is exposed until DSH binds it. */ })
      }
      for (const [id,ref] of unfinished) if (!ids.has(id)) {
        ref.release()
        unfinished.delete(id)
      }
    },[ongoing])
    useEffect(()=>{
      if (!state || !active) return
      mask(state.chats.map(c=>c.id))
      if (!known.has(props.sessionId) || !entry.ready || availability(ctx.sessions,active)!=='ready') return
      let live = true
      fail('')
      try {
        if (retained?.sessionId !== active) {
          const previous = retained
          const archived = state.chats.find(chat => chat.archivedAt && chat.id === previous?.sessionId)
          if (previous && archived && !archivedDrafts.has(previous.sessionId) && hasArchivedDraft(ctx,previous)) {
            const ref = ctx.sessions.retain(previous.sessionId,{source:'kun',connection:false,facets:{conversation:true}})
            void ref.ready.catch(()=>{ /* Re-check before restoring. */ })
            archivedDrafts.set(previous.sessionId,{ref})
            showRecoverable([...archivedDrafts.values()])
          }
          retained = ctx.sessions.retain(active as SessionId,{source:'kun',facets:{conversation:true}})
          previous?.release()
        }
      } catch (error) {
        fail(errorText(error))
        return
      }
      const ref = retained
      ref.ready.then(binding=>{
        if (!live) return
        if (binding.session.getSnapshot().openState==='error') { fail(tr("原会话未能打开，请核对宿主连接。")); return }
        ctx.uiConversation.binding(binding).activate(welcome)
        if (active !== props.sessionId) {
          if (ctx.sessions.list.getSnapshot().byId[props.sessionId]?.retainedBy.mainView &&
              ctx.layout.panelInfo.getSnapshot().activePanelId === null)
            ctx.uiWorkspace.openSession(ref.sessionId)
        } else set(ref)
      }).catch((e:unknown)=>{ if(live) fail(errorText(e)) })
      return ()=>{live=false}
    },[active,props.sessionId,entry.ready])
    const forgetDraft = (id:SessionId) => {
      archivedDrafts.get(id)?.ref.release()
      if (archivedDrafts.delete(id)) showRecoverable([...archivedDrafts.values()])
    }
    return state && session?.sessionId===state.active && props.sessionId===state.active
      ? <App key={state.active} ctx={ctx} session={session} state={state} offline={offline} slots={props}
          archivedDrafts={recoverable} forgetDraft={forgetDraft} places={places}/>
      : opening(entry,offline || error)
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = KUN_CSS
    document.head.append(style,masked)
    const controller = new AbortController()
    void call<string[]>('identities',{},controller.signal).then(ids => {
      if (!masked.textContent && !controller.signal.aborted) mask(ids)
    }).catch(()=>{ /* Reconciled with the next active snapshot. */ })
    return () => {
      controller.abort()
      retained?.release()
      for (const ref of unfinished.values()) ref.release()
      unfinished.clear()
      for (const draft of archivedDrafts.values()) draft.ref.release()
      archivedDrafts.clear()
      style.remove()
      masked.remove()
    }
  }, 'kun: theme and active draft')
  ctx.slots.inject('conversation.input.placeholder',()=>ctx.slots.register({
    name:'conversation.input.placeholder',
    select:({sessionId}:{sessionId:SessionId})=> sessionId===retained?.sessionId ? {sessionId}:null,
  },()=> { useLanguage(); return <>{tr("和 Kun 聊聊，或点链形按钮选择通信目标…")}</> }))
  function Launch() {
    useLanguage()
    const {state,offline}=useHost()
    const entry=useSessionEntry(ctx.sessions,state?.active)
    const [error,fail]=useState('')
    useEffect(()=>{
      if (!state || ctx.layout.panelInfo.getSnapshot().activePanelId!==panel) return
      mask(state.chats.map(c=>c.id))
      const id=state.active as SessionId
      if (!entry.ready || availability(ctx.sessions,id)!=='ready') return
      fail('')
      let ref:SessionReference
      try { ref=ctx.sessions.retain(id,{source:'kun',facets:{conversation:true}}) }
      catch (error) { fail(errorText(error)); return }
      let live=true
      ref.ready.then(binding=>{
        if (!live || ctx.layout.panelInfo.getSnapshot().activePanelId!==panel) return
        ctx.uiConversation.binding(binding).activate(welcome)
        ctx.uiWorkspace.openSession(id)
      }).catch((e:unknown)=>{if(live)fail(errorText(e))})
      return ()=>{live=false;ref.release()}
    },[state?.active,entry.ready])
    return opening(entry,offline || error)
  }
  ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:panel},Launch))
  // DSH builds the tab strip from global view entries. Match its lifetime
  // to the selected main Session, leaving all native views and controls intact.
  ctx.slots.inject('conversation.view', () => {
    let release: (()=>void) | undefined
    const sync = () => {
      const {byId} = ctx.sessions.list.getSnapshot()
      const selected = [...known].find(id => byId[id as SessionId]?.retainedBy.mainView) as SessionId | undefined
      if (!selected) {
        const end=release
        release=undefined
        end?.()
        return
      }
      const owner=ctx.sessions.binding(selected)
      if (owner) ctx.uiConversation.binding(owner).activate(welcome)
      if (!release) release=ctx.slots.register({
        name:'conversation.view', id:workflowTab, label:()=>tr("工作流"), order:1,
      },({sessionId})=>{
        const current=places.useCurrent(sessionId)
        return current ? <div className="kun"><div className="kun-board">{current.canvas}</div></div> : null
      })
    }
    // The session list publishes during a retain/release transaction. DSH
    // refreshes every still-mounted view synchronously on a slot change,
    // so let its previous provider finish disposal before changing the tabs.
    let frame:number|undefined
    route = () => {
      if (frame!==undefined) return
      frame=requestAnimationFrame(()=>{
        frame=requestAnimationFrame(()=>{
          frame=undefined
          sync()
        })
      })
    }
    const off=ctx.sessions.list.subscribe(route)
    route()
    return ()=>{
      off()
      route=()=>{}
      if (frame!==undefined) cancelAnimationFrame(frame)
      release?.()
    }
  })
  ctx.slots.inject('conversation.session.header.utilities',()=>{
    const store = ctx.slots.entriesOfSlot('conversation.session.header')[0]?.store as ConversationStore
    const end=ctx.slots.register({
      name:'conversation.session.header.utilities',id:'kun',order:10,store,
      children:{'kun.dialogs':{kind:'single',scope:'session'}},
    },props=>{
      const activated=props.useConversation(s=>s?.activeTargets.has(welcome))
      return activated && known.has(props.sessionId) ? <Main {...props}/> : null
    })
    const dialogs=ctx.slots.register({name:'kun.dialogs'},({content})=>
      createPortal(<div className="kun">{content}</div>,document.body))
    return ()=>{dialogs();end()}
  })
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panel, label: 'Kun', order: -20,
  }, Mark))
  ctx.slots.inject('conversation.chat.turnTail',()=>ctx.slots.register({
    name:'conversation.chat.turnTail',id:'kun',
  },({sessionId,turn})=>{
    const tail=places.useCurrent(sessionId)?.tails.get(turn.turn)
    return tail ? <div className="kun">{tail}</div> : null
  }))
  ctx.slots.inject('conversation.input.left',()=>ctx.slots.register({
    name:'conversation.input.left',id:'kun',order:-30,
  },({sessionId})=>{
    const current=places.useCurrent(sessionId)
    return current ? <ComposerTools>{current.tools}</ComposerTools> : null
  }))
  ctx.slots.inject('conversation.input.dock',()=>ctx.slots.register({
    name:'conversation.input.dock',id:'kun',order:30,
  },({sessionId})=>{
    const current=places.useCurrent(sessionId)
    return current ? <div className="kun">{current.dock}</div> : null
  }))
  ctx.slots.inject('conversation.session.panel.section',()=>ctx.slots.register({
    name:'conversation.session.panel.section', id:'kun-activity', order:1, label:()=>tr("会话活动"),
  },({sessionId})=>places.useCurrent(sessionId)?.activity ?? null))
  ctx.slots.inject('conversation.session.panel.environment.row',()=>ctx.slots.register({
    name:'conversation.session.panel.environment.row',id:'kun-environment',order:10,
  },({sessionId})=>places.useCurrent(sessionId)?.environment ?? null))
}
