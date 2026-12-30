import { t as tr, localeTag, uiMessage } from './i18n.js'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { IconLinkOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MemoryScope } from '../memory/contract.js'
import { statusText } from '../workflow/Canvas.js'
import { address } from '../shared/routing.js'
import { modelCallLabels,modelLabel } from '../shared/models.js'
import { closed, needsAttention, taskStatus, type Target, type ActivityItem, type Chat, type Citation, type FileRef, type ProjectItem, type SessionRow, type Snapshot, type Task, type TranscriptLine } from '../shared/protocol.js'
import { call, useSaved } from './api.js'
import { deliveryLinks, type Delivery } from './deliveries.js'
import { SourceMarkdown } from './markdown.js'
import { Hint } from './hint.js'
import { projectName, sessionLabel } from './session-label.js'
export { projectName, sessionLabel, sessionQualifier } from './session-label.js'

const paths = {
  inbox: 'M4 5h16l2 10v4H2v-4L4 5Zm-2 9h6l2 3h4l2-3h6',
  folder: 'M2 6q0-2 2-2h5l2.5 3H20q2 0 2 2v9q0 2-2 2H4q-2 0-2-2Z',
  chat: 'M4 4h16q2 0 2 2v10q0 2-2 2H9l-6 4V6q0-2 1-2Z',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6v14',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20Z',
  radio: 'M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM7.8 7.8a6 6 0 0 0 0 8.4m8.4-8.4a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14',
  right: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6',
  open: 'M6 18 18 6M7 6h11v11', close: 'M6 6l12 12M6 18 18 6',
  history: 'M4 5v6h6m-6 0A9 9 0 1 1 5 17m7-10v6l4 2',
}
export function Icon({ name, size = 16 }: { name: keyof typeof paths | 'link'; size?: number }) {
  if (name === 'link') return <IconLinkOutlineRegular size={size}/>
  return <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6}><path d={paths[name]} /></svg>
}

export const citeType = 'application/x-kun-reference'
export const sessionType = 'application/x-dsh-session'
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)
export type Detail =
  | { type: 'history'; chat?: Chat; messageId?: string }
  | { type:'run'; runId:string }
  | { type:'deliveries'; matches:Delivery[] }
  | { type: 'result'; task: Task; file?: FileRef; replySeq?: number }
  | { type: 'item'; file: ProjectItem }
  | { type: 'reply'; citation: Citation }
  | { type: 'target'; target?: Target }
  | { type: 'memory'; scope: MemoryScope; id?: string }
  | { type: 'sources' | 'clear' | 'new' }
  | { type: 'automation'; workflowId?:string }
  | { type: 'monitor'; request: NonNullable<Task['monitoring']> }

export function Dialog({ title, close, children, floating }: {title: string; close: () => void; children: ReactNode; floating?: boolean}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    if (floating) node.show()
    else node.showModal()
    return () => node.close()
  }, [floating])
  return <dialog className="kun-dialog" ref={ref} aria-label={title} onCancel={close}
    data-floating={floating || undefined} onKeyDown={e => { if (floating && e.key === 'Escape') close() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="kun-dialog-surface">
      <header className="kun-row"><strong>{title}</strong><span className="kun-space"/>
        <button className="kun-btn" onClick={close} aria-label={tr('关闭')}><Icon name="close"/></button></header>
      {children}
    </div>
  </dialog>
}


export type Actions = {
  state: Snapshot; show: (detail?: Detail) => void; open: (id: string) => void
  cite: (cite: Citation) => void
}
const tabs = { files:'产物', sources:'来源', changes:'变更' }
export const bindHint = '选择通信目标'
export const bindTitle = '绑定通信目标'
export const communicationMode = { once: '单次通信', persistent: '持续通信' } as const
const replyHint = '引用最新回复'

function replyCitation(row: SessionRow): Citation {
  return {kind:'session', id:row.id, label:row.title, workspaceId:row.workspaceId}
}

type ActivityGroup = { row: SessionRow; tasks: Task[]; items: ActivityItem[]; recent: number }
const itemKey = (f: ActivityItem) => JSON.stringify([f.seq,f.kind,f.path,f.index,f.version])

function Status({state,label}: {state:Parameters<typeof StateDot>[0]['state']; label:string}) {
  return <Hint label={label}>
    <span className="kun-state-dot" role="img" aria-label={label}><StateDot state={state} size={7}/></span>
  </Hint>
}

function SessionActivity({group,actions,pending,current,manual,onToggle}: {
  group:ActivityGroup; actions:Actions; pending:boolean; current:boolean; manual?:boolean; onToggle:(open:boolean)=>void
}) {
  const {row,tasks,items} = group
  const {state,open,show,cite} = actions
  const content = useId()
  const hasItems = !!(tasks.length || items.length)
  const expanded = hasItems && (manual ?? current)
  const name = sessionLabel(state,row)
  const foldLabel = expanded ? tr('折叠会话活动') : tr('展开会话活动')
  const checking = tasks.some(t => needsAttention(taskStatus(t,state)))
  const label = !current ? tr('已结束') : pending ? tr('等待用户') : checking ? tr('待核对') : tr('运行中')
  return <div className="kun-activity-session">
    <div className="kun-row kun-session" draggable onDragStart={e => {
      e.dataTransfer.setData(sessionType,row.id)
      e.dataTransfer.effectAllowed = 'copy'
    }}>
      <button className="kun-btn kun-grow" title={name} onClick={() => open(row.id)}>
        <Status state={!current ? 'idle' : pending || checking ? 'warning' : 'ongoing'} label={label}/>
        <span className="kun-grow">{name}</span>
      </button>
      <Hint label={foldLabel}>
        <button type="button" className="kun-btn kun-activity-fold" aria-label={foldLabel} aria-expanded={expanded}
          aria-controls={hasItems ? content : undefined} disabled={!hasItems} onClick={() => onToggle(!expanded)}>
          <Icon name={expanded ? 'down' : 'right'} size={14}/>
        </button>
      </Hint>
      <Hint label={tr(bindHint)}>
        <button className="kun-btn" aria-label={tr(bindHint)}
          onClick={() => show({type:'target',target:address(row)})}><IconLinkOutlineRegular size={15}/></button>
      </Hint>
      <Hint label={tr(replyHint)}>
        <button className="kun-btn" aria-label={tr(replyHint)}
          onClick={() => cite(replyCitation(row))}><Icon name="book" size={14}/></button>
      </Hint>
    </div>
    {hasItems && <div className="kun-activity-items" id={content} hidden={!expanded}>
      {items.map(f => <button key={itemKey(f)} className="kun-btn kun-entry" title={f.path}
        onClick={() => show({type:'item',file:f})}>
        <small>{tr(tabs[f.kind])}</small><span className="kun-grow">{f.title}</span><Icon name="open" size={12}/>
      </button>)}
      {tasks.map(t => <button key={t.id} className="kun-btn kun-entry" title={t.title}
        onClick={() => show({type:'result',task:t})}>
        <span className="kun-grow">{t.title}</span><small>{pending && t.status === 'running' ? tr('等待用户') : tr(taskStatus(t,state))}</small>
      </button>)}
    </div>}
  </div>
}

export function Activity({actions,pendingIds}: {actions:Actions; pendingIds:ReadonlySet<string>}) {
  const {state,show} = actions
  const [folds, saveFolds] = useSaved<Record<string, boolean>>('activity/folds', {})
  const foldKey = (row:SessionRow) => JSON.stringify([row.workspaceId,row.id])
  const tasks = new Map<string,Task[]>()
  const items = new Map<string,ActivityItem[]>()
  for (const task of state.tasks) {
    if (task.kind === 'chat' || task.cleared || task.unavailable) continue
    const rows = tasks.get(task.sessionId) ?? []
    rows.push(task)
    tasks.set(task.sessionId,rows)
  }
  for (const item of state.activityItems ?? []) {
    if (item.cleared) continue
    const rows = items.get(item.sessionId) ?? []
    rows.push(item)
    items.set(item.sessionId,rows)
  }
  const sortTasks = (a:Task,b:Task) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt)
  const running: ActivityGroup[] = []
  const completed: ActivityGroup[] = []
  for (const row of state.sessions) {
    const work = (tasks.get(row.id) ?? []).filter(t => !t.workspaceId || t.workspaceId === row.workspaceId)
    const files = (items.get(row.id) ?? []).filter(f => f.workspaceId === row.workspaceId)
    const groups = [
      { current:true, tasks:[] as Task[], items:files.filter(f => !f.ended) },
      { current:false, tasks:[] as Task[], items:files.filter(f => f.ended) },
    ]
    for (const task of work) {
      const ended = closed(task) && !needsAttention(taskStatus(task, state))
      groups[ended ? 1 : 0].tasks.push(task)
    }
    for (const group of groups) {
      const active = group.current && (row.running || pendingIds.has(row.id))
      if (!active && !group.tasks.length && !group.items.length) continue
      group.tasks.sort(sortTasks)
      group.items.sort((a,b) => b.recordedAt - a.recordedAt || b.seq - a.seq)
      const recent = Math.max(group.tasks[0]?.endedAt ?? group.tasks[0]?.createdAt ?? 0,
        group.items[0]?.recordedAt ?? 0)
      const target = group.current ? running : completed
      target.push({row, tasks:group.tasks, items:group.items, recent:recent || row.updatedAt})
    }
  }
  running.sort((a,b) => b.recent - a.recent)
  completed.sort((a,b) => b.recent - a.recent)
  const render = (list:ActivityGroup[], current = false) => <div className="kun-activity-list">
    {list.map(group => {
      const key = foldKey(group.row)
      return <SessionActivity key={key} group={group} actions={actions} current={current}
        pending={current && pendingIds.has(group.row.id)} manual={folds[key]}
        onToggle={expanded => saveFolds({...folds,[key]:expanded})}/>
    })}
  </div>
  if (!running.length && !completed.length && !state.events.length) return null
  return <div className="kun kun-activity">
    {!!running.length && <details className="kun-activity-section" open>
      <summary>{tr('进行中与待处理')}<span className="kun-space"/><Icon name="right" size={12}/></summary>{render(running,true)}
    </details>}
    {!!completed.length && <details className="kun-activity-section" open>
      <summary>{tr('近期已结束')}<span className="kun-space"/><Icon name="right" size={12}/></summary>{render(completed.slice(0,5))}
    </details>}
    {completed.length > 5 && <details className="kun-activity-section">
      <summary>{tr('较早记录')}<span className="kun-space"/><Icon name="right" size={12}/></summary>{render(completed.slice(5))}
    </details>}
    {!!state.events.length && <details className="kun-activity-section">
      <summary>{tr('信息源事件')}<span className="kun-space"/><Icon name="right" size={12}/></summary>
      <div className="kun-activity-list">
        {[...state.events].sort((a,b) => b.at-a.at).map(event =>
          <button key={event.id} className="kun-btn kun-entry" title={event.title} onClick={() => show({type:'sources'})}>
            <span className="kun-grow">{event.workspaceId && projectName(state,event.workspaceId) + ' / '}{event.title}</span>
            <small>{state.sources.find(s => s.id === event.source)?.title ?? event.source}</small>
          </button>)}
      </div>
    </details>}
  </div>
}

export function Environment({actions}: {actions:Actions}) {
  const {show} = actions
  return <div className="kun kun-environment">
    <button className="kun-btn kun-entry" onClick={() => show({type:'memory',scope:{kind:'global'}})}>
      <Icon name="globe"/>{tr('全局记忆')}
    </button>
    <button className="kun-btn kun-entry" onClick={() => show({type:'memory',scope:{kind:'workspace',workspaceId:''}})}>
      <Icon name="folder"/>{tr('项目记忆')}
    </button>
    <button className="kun-btn kun-entry" onClick={() => show({type:'sources'})}>
      <Icon name="radio"/>{tr('信息源')}<span className="kun-space"/><Icon name="right" size={13}/>
    </button>
  </div>
}

export function TargetList({state, choose}: {state: Snapshot; choose: (row: SessionRow) => void}) {
  const [query, set] = useState('')
  const rows = state.sessions.filter(s => {
    const search = sessionLabel(state,s).toLowerCase()
    return query.trim().toLowerCase().split(/\s+/u).every(part => search.includes(part))
  })
  return <>
    <p className="kun-secondary">{tr('也可手输 @项目/会话 加空格点名。原生 @ 菜单插入的是引用。')}</p>
    {!!state.unverified?.length && <p className="kun-secondary" role="status">{tr('部分会话的预设暂时无法核实，已从候选中排除。')}</p>}
    <input className="kun-search" aria-label={tr('搜索会话')} autoFocus placeholder={tr('搜索项目或会话')} value={query} onChange={e => set(e.target.value)} />
    <div className="kun-scroll">
      {rows.map(s => <button key={s.id} className="kun-btn kun-entry" title={sessionLabel(state,s)} onClick={() => choose(s)}>
        <Icon name="chat"/><span className="kun-grow">{sessionLabel(state,s)}</span>
        {s.running && <small>{tr('运行中')}</small>}</button>)}
      {!rows.length && <p>{tr('没有匹配的可用会话。')}</p>}
    </div>
  </>
}

function useRead<T>(action: string, input: object, enabled = true): {value?:T; error?:string} {
  const key = JSON.stringify(input)
  const [data, set] = useState<{key: string; value?: T; error?:string}>()
  useEffect(() => {
    if (!enabled) { set(undefined); return }
    const request = new AbortController()
    call<T>(action, JSON.parse(key), request.signal)
      .then(value => { if (!request.signal.aborted) set({ key, value }) }, error => { if (!request.signal.aborted) set({key, error: errorText(error)}) })
    return () => request.abort()
  }, [action,key,enabled])
  return enabled && data?.key === key ? data : {}
}

export function History({state, show, cite, chat, messageId, pending}: Actions & {chat?: Chat; messageId?:string; pending?:ReactNode}) {
  const [query,set] = useState('')
  const [search,find] = useState('')
  const [selection,select] = useState<{id:string;seqs:number[]}>()
  const seqs = chat && chat.id===selection?.id ? selection.seqs : []
  const archive = state.chats.filter(c => c.archivedAt && !c.unavailable).reverse()
  const current = chat && state.chats.find(c=>c.id===chat.id)
  const results = useRead<{matches:string[];incomplete:boolean}>('search', {query:search},!!search && !chat)
  if (chat && (!current || current.unavailable)) return <Dialog title={tr('历史对话')} close={()=>show()}>
    <p role="alert">{tr('历史范围已不可访问。请核对原会话和项目权限。')}</p>
    <button className="kun-btn" onClick={() => {select(undefined);show({type:'history'})}}>{tr('返回历史')}</button>
  </Dialog>
  if (chat) return <Dialog title={current!.title + tr(' · 只读')} close={() => show()}>
    {pending}
    {current!.receiptsUnavailable && <p role="status">{tr('部分工作流回执已不可访问。可勾选消息单独引用。')}</p>}
    <HistoryLines state={state} show={show} id={chat.id} messageId={messageId} close={()=>show()} selected={seqs}
      toggle={chat.archivedAt ? seq=>select({id:chat.id,seqs:seqs.includes(seq) ? seqs.filter(n=>n!==seq) : [...seqs,seq]}) : undefined}/>
    <footer className="kun-row">
      <button className="kun-btn" onClick={() => {select(undefined);show({type:'history'})}}>{tr('返回历史')}</button><span className="kun-space"/>
      {seqs.length>0 && <button className="kun-btn" onClick={()=>select(undefined)}>{tr('取消选择')}</button>}
      {chat.archivedAt && <button className="kun-btn kun-action" disabled={current!.receiptsUnavailable && !seqs.length} onClick={() => cite({kind:'history',id:chat.id,
        label:chat.title+(seqs.length ? tr(' · {0} 条消息',seqs.length) : ''),scope:seqs.length ? {seqs} : undefined})}>
        {seqs.length ? tr('引用所选 {0} 条消息',seqs.length) : tr('引用整段对话')}</button>}
    </footer>
  </Dialog>
  return <Dialog title={tr('历史对话')} floating close={() => show()}>
    <form className="kun-row" onSubmit={e => {e.preventDefault();find(query.trim())}}>
      <input className="kun-search" autoFocus placeholder={tr('搜索标题，按回车检索正文')} value={query} onChange={e => {set(e.target.value);find('')}}/>
      <button className="kun-btn" type="submit">{tr('搜索')}</button>
    </form>
    <div className="kun-scroll">
      {!search && state.chats.some(c=>c.archivedAt && c.unavailable) && <p role="status">{tr('部分历史已不可访问。')}</p>}
      {!state.chats.some(c=>c.archivedAt) && <p>{tr('开启新对话后，原对话会在这里归档。')}</p>}
      {!!search && (uiMessage(results.error ?? '') || (!results.value && tr('正在搜索正文…')))}
      {search && results.value?.incomplete && <p role="status">{tr('部分历史暂不可读取，仅显示已核对的结果。')}</p>}
      {search && results.value?.matches.length===0 && !results.value.incomplete && <p>{tr('没有找到匹配的历史对话。')}</p>}
      {archive.filter(c => search ? results.value?.matches.includes(c.id) : c.title.toLowerCase().includes(query.trim().toLowerCase())).map(c =>
        <div key={c.id} className="kun-row" draggable={!c.receiptsUnavailable} onDragStart={e => {
          e.dataTransfer.setData(citeType,JSON.stringify({kind:'history',id:c.id,label:c.title}))
          e.dataTransfer.effectAllowed='copyMove'
        }} onDragEnd={e=>{ if (e.dataTransfer.dropEffect !== 'none') show() }}>
          <button className="kun-btn kun-grow" onClick={() => show({type:'history',chat:c})}><Icon name="history"/><span className="kun-grow">{c.title}</span></button>
          <small>{new Date(c.archivedAt!).toLocaleDateString(localeTag())}</small>
          {c.receiptsUnavailable ? <button className="kun-btn" onClick={()=>show({type:'history',chat:c})}>{tr('选择消息')}</button> :
            <button className="kun-btn" onClick={() => cite({kind:'history',id:c.id,label:c.title})}>{tr('引用')}</button>}
        </div>)}
    </div>
  </Dialog>
}

function HistoryLines({id,messageId,close,selected,toggle,state,show}: Pick<Actions,'show'|'state'> & {
  id:string; messageId?:string; close:()=>void; selected:number[]; toggle?:(seq:number)=>void
}) {
  const {value,error} = useRead<TranscriptLine[]>('history',{id})
  const origin = useRef<HTMLDivElement>(null)
  useEffect(() => { if (value) origin.current?.scrollIntoView({ block:'center' }) }, [value])
  return <div className="kun-scroll">{uiMessage(error ?? '') || (value ? value.map(l =>
    <div key={l.seq} ref={messageId && l.messageId === messageId ? origin : undefined} className="kun-line" data-origin={!!messageId && l.messageId === messageId}>
      <label className="kun-row">
        {toggle && <input type="checkbox" checked={selected.includes(l.seq)} onChange={()=>toggle(l.seq)} aria-label={tr('选择消息 #')+l.seq}/>}
        <small>{l.role === 'user' ? tr('我') : 'Kun'} · {new Date(l.time).toLocaleString(localeTag())} · #{l.seq}</small>
      </label>
      <SourceMarkdown id={id} text={l.text} close={close}
        original={l.role==='assistant' ? originalHandler(show,deliveryLinks(state,id,l.turn,l.seq)) : undefined}/>
    </div>) : tr('正在读取…'))}</div>
}

type ReplyPage = {items:(Citation & {preview:string})[]; nextOffset:number|null; total:number}
type Pinned = {text:string; time:number; lines?:TranscriptLine[]; receipts?:{workflow:string;taskId:string;label?:string;attempt:number;status:keyof typeof statusText;title:string;summary?:string}[]}

function ReplyPicker({citation,choose}: {citation:Citation;choose:(to:Citation)=>void}) {
  const [offset,page]=useState(0)
  const [checking,setChecking]=useState(false)
  const [failure,fail]=useState('')
  const active=useRef<AbortController | null>(null)
  useEffect(()=>()=>active.current?.abort(),[])
  const limit=12
  const {value,error}=useRead<ReplyPage>('list-replies',{id:citation.id,workspaceId:citation.workspaceId,offset,limit})
  async function pick({preview,...to}:ReplyPage['items'][number]) {
    if (active.current) return
    const request=active.current=new AbortController()
    setChecking(true)
    try {
      await call('read-reference',{citation:to},request.signal)
      if (!request.signal.aborted) choose({...to,label:citation.label})
    } catch (e) { if (!request.signal.aborted) fail(errorText(e)) }
    finally { active.current=null; setChecking(false) }
  }
  return <>
    <div className="kun-scroll">
      {uiMessage(error ?? '') || (!value && tr('正在读取可用回复…'))}
      {value?.total===0 && tr('原会话目前没有可引用的有效回复。')}
      {value?.items.map(item=>{
        const current=item.seq===citation.seq && item.version===citation.version
        return <button key={item.seq} className="kun-btn kun-reply-choice" disabled={current || checking}
          aria-label={(current ? tr('当前回复 #') : tr('改引回复 #'))+item.seq} onClick={()=>void pick(item)}>
          <small>{new Date(item.time!).toLocaleString(localeTag())} {tr('· 回复 #')}{item.seq}{current && tr(' · 当前引用')}</small>
          <span>{item.preview}</span>
        </button>
      })}
    </div>
    {failure && <div role="alert">{uiMessage(failure)}</div>}
    {(offset>0 || value?.nextOffset!=null) && <div className="kun-row">
      <button className="kun-btn" disabled={offset===0 || checking} onClick={()=>page(offset-limit)}>{tr('上一页')}</button>
      <span className="kun-space"/>
      <button className="kun-btn" disabled={value?.nextOffset==null || checking} onClick={()=>page(value!.nextOffset!)}>{tr('下一页')}</button>
    </div>}
  </>
}

export function FrozenReply({citation,state,show,open,replace}: Pick<Actions,'state'|'show'|'open'> &
  {citation:Citation;replace:(from:Citation,to:Citation)=>void}) {
  const [choosing,pick]=useState(false)
  const history=citation.kind==='history'
  const row=state.sessions.find(s=>s.id===citation.id && s.workspaceId===citation.workspaceId)
  const scoped=history && !!citation.scope?.workspaceId
  const visible=history ? scoped ? state.tasks.some(t=>t.citations?.some(c=>c.kind==='history' &&
    c.id===citation.id && c.version===citation.version && c.scope?.workspaceId===citation.scope?.workspaceId)) :
    state.chats.some(c=>c.id===citation.id && c.archivedAt && !c.unavailable && (!c.receiptsUnavailable || citation.scope?.seqs?.length)) : !!row
  const {value,error}=useRead<Pinned>('read-reference',{citation},visible && !choosing)
  const close=()=>show()
  return <Dialog title={!visible ? tr('来源不可访问') : choosing ? tr('选择其他回复') : (scoped ? tr('指定项目的对话') : citation.label)+(history ? tr(' · 引用历史') : tr(' · 引用回复'))} close={close}>
    {row && <small>{sessionLabel(state,row)}</small>}
    {!visible ? <div role="alert">{tr('引用的原会话或项目已不可访问，请移除或重新选择。')}</div>
      : choosing ? <ReplyPicker citation={citation} choose={to=>{pick(false);replace(citation,to)}}/>
      : <div className="kun-scroll">
        {uiMessage(error ?? '') || (!value && tr('正在核对引用版本…'))}
        {value && <small>{new Date(value.time).toLocaleString(localeTag())}{!history && tr(' · 回复 #')+citation.seq}</small>}
        {value?.lines ? value.lines.map(l=><div className="kun-line" key={l.seq}>
          <small>{l.role==='user' ? tr('我') : 'Kun'} · #{l.seq} · {new Date(l.time).toLocaleString(localeTag())}</small>
          <SourceMarkdown id={citation.id} citation={citation} text={l.text} close={close}
            original={l.role==='assistant' ? originalHandler(show,deliveryLinks(state,citation.id,l.turn,l.seq)) : undefined}/>
        </div>) : value && <SourceMarkdown id={citation.id} workspaceId={citation.workspaceId} citation={citation} text={value.text} close={close}/>}
        {value?.receipts?.map(r=><div className="kun-line" key={r.taskId} data-kun-receipt={r.label}>
          <small>{tr('回执 {0} · 第 {1} 次',r.label ?? '',r.attempt)} · {statusText[r.status]}</small>
          <div>{r.workflow} · {r.title}</div>
          {r.summary && <div>{r.summary}</div>}
        </div>)}
      </div>}
    <footer className="kun-row">
      {!history && visible && <button className="kun-btn" onClick={()=>pick(!choosing)}>{choosing ? tr('取消改选') : tr('选择其他回复')}</button>}
      <span className="kun-space"/>
      <button className="kun-btn" disabled={!visible} onClick={() => open(citation.id)}>{tr('打开原会话')} <Icon name="open"/></button>
    </footer>
  </Dialog>
}

// Cleared receipts still resolve by ID. The Host projects the complete
// workflow (including nested projects) independently of visible task rows.
function originalVisible(state:Snapshot,id:string,workspaceId?:string,workflowId?:string,chat=false) {
  if (workspaceId && !state.workspaces.some(w=>w.id===workspaceId)) return false
  if (workflowId && !state.flows.workflows.some(w=>w.id===workflowId) && !state.flows.runs.some(run=>run.workflowId===workflowId && run.workflow)) return false
  return chat ? state.chats.some(c=>c.id===id && !c.unavailable)
    : state.sessions.some(s=>s.id===id && (!workspaceId || s.workspaceId===workspaceId))
}

export function citationVisible(state:Snapshot,c:Citation) {
  if (c.kind==='history') return state.chats.some(row=>row.id===c.id && !row.unavailable && (!row.receiptsUnavailable || c.scope?.seqs?.length))
  const taskId=c.kind==='task' ? c.id : c.taskId
  const task=taskId ? state.tasks.find(t=>t.id===taskId) : undefined
  // Older saved task chips lack source coordinates. Only a visible receipt
  // can supply them. Keep the draft removable even when its label is hidden.
  const id=c.kind==='task' ? c.sessionId ?? task?.sessionId : c.id
  if (!id || taskId && !task || task && (task.unavailable || task.sessionId!==id ||
      c.workspaceId && c.workspaceId!==task.workspaceId ||
      c.workflowId && c.workflowId!==task.workflowId)) return false
  return originalVisible(state,id,c.workspaceId ?? task?.workspaceId,c.workflowId ?? task?.workflowId,task?.kind==='chat')
}

export function originalHandler(show:Actions['show'], resolve:ReturnType<typeof deliveryLinks>) {
  return (path:string) => {
    const matches=resolve(path)
    if (!matches) return false
    show(matches.length===1 ? {type:'result',...matches[0]} : {type:'deliveries',matches})
    return true
  }
}

function Download({task,file}:Delivery) {
  const [error,fail] = useState('')
  const [name,rename] = useState('')
  const [busy,hold] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(()=>()=>controller.current?.abort(),[task.id,file])
  const filename = file.path.split(/[\\/]/).at(-1) || tr('交付原件')
  async function save(as:string) {
    const request = controller.current = new AbortController()
    hold(true)
    fail('')
    try {
      const response = await fetch('/api/kun',{method:'POST',signal:request.signal,headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'download',id:task.sessionId,taskId:task.id,ref:file})})
      if (!response.ok) throw new Error((await response.json()).error || tr('无法读取当次原件，请核对访问权限。'))
      const blob = await response.blob()
      if (request.signal.aborted) return
      const link = document.createElement('a')
      link.href=URL.createObjectURL(blob)
      link.download=as
      link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),30000)
      rename('')
    } catch (e) { if (!request.signal.aborted) fail(errorText(e)) }
    finally { hold(false) }
  }
  return <div className="kun-row kun-download">
    <button className="kun-btn" disabled={busy} onClick={()=>void save(filename)}>{tr('下载原件')}</button>
    {name ? <form className="kun-row" onSubmit={e=>{e.preventDefault();void save(String(new FormData(e.currentTarget).get('filename')).trim())}}>
      <input aria-label={tr('另存文件名')} name="filename" required defaultValue={name} pattern={String.raw`[^\/\\]+`} />
      <button className="kun-btn" disabled={busy}>{tr('确认另存')}</button>
      <button className="kun-btn" type="button" onClick={()=>rename('')}>{tr('取消')}</button>
    </form> : <button className="kun-btn" disabled={busy} onClick={()=>rename(tr('副本-')+filename)}>{tr('另存为')}</button>}
    {error && <span role="alert">{uiMessage(error)}</span>}
  </div>
}

export function Original({info,state,show,open,cite}: Actions & {info: Extract<Detail,{type:'result'|'item'}>}) {
  const task = info.type === 'result' ? info.task : undefined
  const file = info.file
  const id = info.type === 'result' ? info.task.sessionId : info.file.sessionId
  const workspaceId = info.type === 'item' ? info.file.workspaceId : task?.workspaceId
  const available = !task || state.tasks.some(t=>t.id===task.id && t.sessionId===task.sessionId && !t.unavailable &&
    t.workspaceId===task.workspaceId && t.workflowId===task.workflowId && t.ticketId===task.ticketId)
  const records=task ? [...(task.priorResults??[]),{turn:task.turn,endedAt:task.endedAt,evidence:task.evidence}] : []
  const replySeq = info.type==='result' ? info.replySeq ?? task?.evidence?.replySeq : undefined
  const selected=records.find(r=>r.evidence?.replySeq===replySeq)
  const turn=selected?.evidence?.replyTurn??selected?.turn
  const actual=task ? modelCallLabels(task,replySeq) : []
  const visible = available && !task?.unavailable && originalVisible(state,id,workspaceId,task?.workflowId,task?.kind==='chat')
  const {value,error} = useRead<{text:string;files?:FileRef[]}>(file ? 'artifact' : 'result',
    file ? {id,ref:file,taskId:task?.id} : {id:task?.id,...(replySeq!==undefined && {replySeq})},visible)
  if (!visible) return <Dialog title={tr('来源不可访问')} close={()=>show()}>
    <p role="alert">{tr('原会话或关联项目已不可访问。')}</p>
  </Dialog>
  return <Dialog title={file ? file.path.split('/').at(-1) || tr('历史变更') : task!.title} close={() => show()}>
    <div className="kun-scroll">
      <small>{state.sessions.find(row=>row.id===id)?.title ?? 'Kun'} {turn!==undefined && tr(' · 第 {0} 轮',turn)}</small>
      {task?.model && !file && <div><small>{tr('委托模型 ·')} {modelLabel(task.model)}</small></div>}
      {!!actual.length && !file && <div><small>{tr('实际调用 ·')} {actual.join(' → ')}</small></div>}
      {task?.cwd && <div><small>{tr('工作目录 ·')} {task.cwd}</small></div>}
      {file?.root && <div><small>{tr('来源目录 ·')} {file.root}</small></div>}
      {task && !file && records.length>1 && <div className="kun-row">
        {records.map(({evidence,endedAt},i)=>evidence?.replySeq!==undefined && <button type="button"
          key={evidence.replySeq} className="kun-btn" disabled={replySeq===evidence.replySeq}
          title={endedAt ? new Date(endedAt).toLocaleString(localeTag()) : undefined}
          onClick={()=>show({type:'result',task,replySeq:evidence.replySeq})}>
          {tr('第 {0} 版回复',i+1)}
        </button>)}
      </div>}
      {uiMessage(error ?? '') || (value ? value.text
        ? <SourceMarkdown id={id} workspaceId={workspaceId} text={value.text} file={file} files={value.files} close={()=>show()}
          citation={task && !file && replySeq!==undefined ? {kind:'task',id:task.id,label:task.title,sessionId:id,workspaceId,seq:replySeq} : undefined}
          original={task && !file ? path=>originalHandler(show,deliveryLinks(state,task.chatId,undefined,undefined,task,replySeq))(path) : undefined}/>
        : tr('没有可用的原始文字回复。') : tr('正在读取…'))}
      {task && value?.files?.map((f,i) => <button key={i} className="kun-btn kun-entry" onClick={() => show({type:'result',task,file:f,replySeq})}>
        {tr(tabs[f.kind])} · <span title={f.path}>{f.path.split('/').at(-1) || tr('失效变更')}</span></button>)}
    </div>
    {task && file?.kind==='files' && <Download key={task.id+':'+file.seq+':'+file.path} task={task} file={file}/>}
    <footer className="kun-row">
      <button className="kun-btn" onClick={() => open(id)}>{tr('打开原会话')} <Icon name="open"/></button><span className="kun-space"/>
      {task && file && <button className="kun-btn" onClick={() => show({type:'result',task,replySeq})}>{tr('查看回复')}</button>}
      {task && !file && value?.text && <button className="kun-btn kun-action" onClick={() => cite({kind:'task',id:task.id,seq:replySeq,label:task.title,sessionId:id,workspaceId,workflowId:task.workflowId})}>{tr('引用原回复')}</button>}
      {file && file.kind !== 'changes' && value && <button className="kun-btn kun-action" onClick={() => cite({kind:'file',id,label:file.path.split('/').at(-1)!,seq:file.seq,path:file.path,workspaceId,taskId:task?.id,workflowId:task?.workflowId})}>{tr('引用文件')}</button>}
    </footer>
  </Dialog>
}
