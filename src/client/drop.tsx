import { t as tr } from './i18n.js'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  DropZone, IconArchiveOutlineRegular, IconLinkOutlineRegular, IconPinOutlineRegular, IconQuoteOutlineRegular,
  type DropZoneRect,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Citation, SessionRow, Snapshot } from '../shared/protocol.js'
import { citeType, communicationMode, sessionType } from './panel.js'
import { dropHit, dropLayout } from './drop-layout.js'

type Props = {
  state: Snapshot
  freeze: boolean
  bind: (s:SessionRow, persistent:boolean) => void
  cite: (c:Citation) => Promise<void>
}
type Source = { active:string; id:string } & ({kind:'session'; workspaceId:string} | {kind:'history'})
const cards = {
  once: [communicationMode.once, IconLinkOutlineRegular],
  persistent: [communicationMode.persistent, IconPinOutlineRegular],
  reply: ['引用最新回复', IconQuoteOutlineRegular],
  history: ['引用历史对话', IconArchiveOutlineRegular],
} as const
type Action = keyof typeof cards

function sourceOf(data: DataTransfer, state: Snapshot): Source | undefined {
  const session = data.types.includes(sessionType)
  const history = data.types.includes(citeType)
  if (session === history || data.types.includes('Files')) return
  const active = state.active
  if (session) {
    const id = data.getData(sessionType)
    const row = state.sessions.find(s => s.id === id)
    if (row && id !== active) return {kind:'session', active, id, workspaceId:row.workspaceId}
  } else {
    try {
      const item = JSON.parse(data.getData(citeType))
      if (item?.kind === 'history' && state.chats.some(c=>c.id===item.id && c.archivedAt != null && !c.unavailable))
        return {kind:'history',active,id:item.id}
    } catch { /* A foreign or incomplete drag has no Kun action. */ }
  }
}

function measure(source: Source) {
  const main = document.querySelector<HTMLElement>('[data-conversation-variant="main"]')
  const card = main?.querySelector('[data-composer-card]')
  if (!main || main.dataset.conversationSession !== source.active || !card?.getClientRects().length ||
      main.querySelector('.kun-flow')?.getClientRects().length) return []
  const frame = main.getBoundingClientRect()
  const view = {left:Math.max(0,frame.left), right:Math.min(innerWidth,frame.right),
    top:Math.max(0,frame.top), bottom:Math.min(innerHeight,frame.bottom)}
  const anchor = card.getBoundingClientRect()
  const seat = card.closest('[data-composer-seat]')?.getBoundingClientRect()
  // DSH leaves the closed sidebar's prospective rectangle mounted. During
  // a drag its actual native drop zones are authoritative as well.
  const blocks = Array.from(document.querySelectorAll(
    '[data-drop-zone], [data-sidebar-right-panel], [data-session-panel], [data-shortcut-modal=sidebar][aria-modal=true], dialog[open], .kun-board',
  )).filter(el => !el.querySelector('[data-kun-drop]')).map(el=>el.getBoundingClientRect())
  return dropLayout(view,{left:anchor.left,right:anchor.right,top:Math.min(anchor.top,seat?.top ?? anchor.top),
    bottom:anchor.bottom},blocks,source.kind==='history'?1:3)
}

function same(a: DropZoneRect[], b: DropZoneRect[]) {
  return a.length===b.length && a.every((r,i)=>r.left===b[i].left && r.top===b[i].top &&
    r.width===b[i].width && r.height===b[i].height)
}

export function KunDrops({state,freeze,bind,cite}: Props) {
  const [source,setSource] = useState<Source>()
  const [zones,setZones] = useState<DropZoneRect[]>([])
  const release = useRef<DragEvent | null>(null)
  useEffect(()=>{
    if (freeze) return
    const start = (event: DragEvent) => {
      release.current = null
      setZones([])
      const element = event.target
      setSource(event.dataTransfer && !event.defaultPrevented && element instanceof Element &&
        !element.closest('.kun-board,[data-kun-node]') ? sourceOf(event.dataTransfer,state) : undefined)
    }
    document.addEventListener('dragstart',start)
    return ()=>document.removeEventListener('dragstart',start)
  },[state,freeze])

  const available = source?.kind === 'history'
    ? state.chats.some(c=>c.id===source.id && c.archivedAt!=null && !c.unavailable)
    : !!source && state.sessions.some(s=>s.id===source.id && s.workspaceId===source.workspaceId)
  useEffect(()=>{
    if (!source) return
    const finish = () => { setSource(undefined); setZones([]) }
    if (freeze || !available || source.active!==state.active) { finish(); return }
    let frame:number
    let previous:DropZoneRect[]=[]
    // Only measure during this internal drag. The host can move either pane
    // through a CSS transition without firing any resize or scroll event.
    const refresh = () => {
      const next = measure(source)
      if (!same(next,previous)) { previous=next; setZones(next) }
      frame=requestAnimationFrame(refresh)
    }
    frame=requestAnimationFrame(refresh)
    document.addEventListener('dragend',finish,true)
    document.addEventListener('drop',finish)
    window.addEventListener('blur',finish)
    return ()=>{
      cancelAnimationFrame(frame)
      document.removeEventListener('dragend',finish,true)
      document.removeEventListener('drop',finish)
      window.removeEventListener('blur',finish)
    }
  },[source,freeze,state.active,available])

  if (!source || freeze || !available || state.active!==source.active || zones.length !== (source.kind==='history' ? 1 : 3)) return null
  const actions:Action[] = source.kind==='history'?['history']:['once','persistent','reply']
  const drop = (action:Action) => {
    const event=release.current
    release.current=null
    setSource(undefined)
    setZones([])
    const current = event?.dataTransfer && sourceOf(event.dataTransfer,state)
    if (!event || !current || current.kind!==source.kind || current.id!==source.id) return
    const index=actions.indexOf(action)
    if (!dropHit(zones[index],measure(source)[index],event)) return
    if (source.kind==='history') {
      const chat=state.chats.find(c=>c.id===source.id && c.archivedAt!=null && !c.unavailable)
      if (chat && action==='history') void cite({kind:'history',id:chat.id,label:chat.title})
      return
    }
    const row=state.sessions.find(s=>s.id===source.id && s.workspaceId===source.workspaceId)
    if (!row) return
    if (action==='reply') void cite({kind:'session',id:row.id,workspaceId:row.workspaceId,label:row.title})
    else if (action==='once' || action==='persistent') bind(row,action==='persistent')
  }
  // DropZone owns the complete event contract. Capture only inside these
  // cards to revalidate the actual payload; never claim the surrounding view.
  return createPortal(<div style={{display:'contents'}} onDropCapture={e=>{release.current=e.nativeEvent}}>
    {actions.map((action,i)=>{
      const [label,Glyph]=cards[action]
      return <DropZone key={action} rect={zones[i]} label={tr(label)} onDrop={()=>drop(action)}
        icon={<span data-kun-drop={action} style={{display:'flex'}}><Glyph size={20}/></span>}/>
    })}
  </div>,document.body)
}
