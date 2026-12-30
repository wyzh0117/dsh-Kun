import { t as tr } from './i18n.js'
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Feed, TaskNotice } from './feed.js'
import type { useComposer } from './composer.js'

export type Place = Pick<Feed,'tails'> & {
  openNotice:(item:Pick<TaskNotice,'taskId'|'runId'>)=>void
  navigate:(name:'history'|'automation'|'sources')=>void
  id:string; tools:ReactNode; dock:ReactNode; canvas:ReactNode; activity:ReactNode; environment:ReactNode
}

// Each native slot has its own React ancestry. Share one Session's published
// elements across those seats without mounting duplicate controllers or requests.
export function createPlaces() {
  let value:Place | undefined
  let pending:Pick<TaskNotice,'taskId'|'runId'> | undefined
  const listeners = new Set<()=>void>()
  const subscribe = (notify:()=>void) => {
    listeners.add(notify)
    return () => { listeners.delete(notify) }
  }
  function set(place:Place | undefined) {
    value=place
    if (pending && place) {
      const item=pending
      pending=undefined
      place.openNotice(item)
    }
    for (const notify of listeners) notify()
  }
  // DSH captures the providers once when the native menu opens. Keep this
  // provider registered while the plugin is active, and refresh the open menu
  // when a Kun controller mounts or leaves, never on unrelated draft edits.
  const owner = {
    getSnapshot:()=>value?.id,
    subscribe(notify:()=>void) {
      let id=value?.id
      return subscribe(()=>{
        if (value?.id===id) return
        id=value?.id
        notify()
      })
    },
  }
  const menu = {
    id:'kun.navigation', target:'sessionHeader' as const, order:900,
    observe:()=>[owner],
    resolve({sessionId}:{sessionId:string}) {
      if (value?.id!==sessionId) return []
      const action=(id:Parameters<Place['navigate']>[0],label:string,separatorBefore=false)=>({
        id,label,separatorBefore,
        run:()=>{ if (value?.id===sessionId) value.navigate(id) },
      })
      return [action('history',tr('历史对话'),true),action('automation',tr('自动化任务')),action('sources',tr('信息源'))]
    },
  }
  return {
    set,menu,
    openNotice(active:string,{taskId,runId}:TaskNotice) {
      if (value?.id===active) {
        value.openNotice({taskId,runId})
        return true
      }
      // Re-resolve IDs against the current permission-filtered snapshot on return.
      pending={taskId,runId}
      return false
    },
    reset(id:string) { if (value?.id === id) set(undefined) },
    useCurrent(id:string) {
      return useSyncExternalStore(subscribe,()=>value?.id === id ? value : undefined)
    },
  }
}

type FeedProps = Pick<Feed,'before'|'after'> & {
  id:string; active:string; trajectory:ReactNode; handlers:ReturnType<typeof useComposer>['handlers'] & {openDelivery:(turn:number,path:string)=>boolean}
}
type Seats = { first:HTMLElement; last:HTMLElement; view:string; id:string }

// DSH has turnTail but no "before first turn" or "pending after last turn"
// slots. Attach only these two plugin-owned nodes inside the native scroller.
// The native chat flow, composer, history loading and scroll position survive.
export function ConversationFeed({id,active,handlers,before,after,trajectory}:FeedProps) {
  const [seats, mount] = useState<Seats>()
  const handle = useRef(handlers)
  useLayoutEffect(()=>{handle.current=handlers})
  useLayoutEffect(()=>{
    const first=document.createElement('div')
    const last=document.createElement('div')
    first.className=last.className='kun kun-local-feed'
    const key = (e:KeyboardEvent)=>handle.current.onKeyDownCapture(e)
    const click = (e:MouseEvent)=>handle.current.onClickCapture(e)
    const end = ()=>handle.current.onCompositionEndCapture()
    // DSH MarkdownFileLink exposes the path through a button title,
    // with no per-turn delegate slot. Scope this to native Kun replies only.
    const links=(event:MouseEvent)=>{
      const link=(event.target as Element).closest('button[title]')
      const seat=link?.closest<HTMLElement>('[data-chat-flow-kind="assistant-step"][data-chat-turn]')
      if (!seat || !link || link.closest('.kun')) return
      if (handle.current.openDelivery(Number(seat.dataset.chatTurn),link.getAttribute('title')!)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    let linkRoot:Element | undefined
    let card:Element|null=null
    let stopped=false
    let raf:number|undefined
    const listen = (element:Element|null) => {
      if (element === card) return
      card?.removeEventListener('keydown',key as EventListener,true)
      card?.removeEventListener('click',click as EventListener,true)
      card?.removeEventListener('compositionend',end,true)
      card=element
      card?.addEventListener('compositionend',end,true)
      card?.addEventListener('keydown',key as EventListener,true)
      card?.addEventListener('click',click as EventListener,true)
    }
    const attach = () => {
      if (stopped) return
      const main=document.querySelector('[data-conversation-variant="main"][data-conversation-session="'+CSS.escape(id)+'"]')
      const scroll=main?.querySelector('[data-conversation-scroll]')
      if (!scroll) { raf=requestAnimationFrame(attach); return }
      if (active==='Chat') {
        linkRoot=scroll
        scroll.addEventListener('click',links as EventListener,true)
      }
      const place = () => {
        listen(scroll.querySelector('[data-composer-seat]'))
        const host=active==='Chat' ? scroll.querySelector('[data-chat-flow]') : active==='Trajectory' ? scroll : null
        if (!host) return
        const connected=first.isConnected
        if (host.firstChild!==first) host.prepend(first)
        if (active==='Chat' && host.lastChild!==last) host.append(last)
        if (!connected) mount({first,last,view:active,id})
      }
      place()
      observer=new MutationObserver(place)
      observer.observe(scroll,{childList:true,subtree:true})
    }
    let observer:MutationObserver|undefined
    attach()
    return ()=>{
      stopped=true
      if (raf!==undefined) cancelAnimationFrame(raf)
      observer?.disconnect()
      linkRoot?.removeEventListener('click',links as EventListener,true)
      listen(null)
      first.remove()
      last.remove()
    }
  },[id,active])
  if (seats?.view!==active || seats.id!==id || !seats.first.isConnected) return null
  return active==='Chat'
    ? <>{createPortal(before,seats.first)}{createPortal(after,seats.last)}</>
    : active==='Trajectory' && createPortal(trajectory,seats.first)
}

// A native approval or question hides the whole fallback composer (including
// every input slot). Move the same controls to the visible composer seat until
// DSH restores its bar, without replacing or duplicating the host request.
export function ComposerTools({children}:{children:ReactNode}) {
  const anchor=useRef<HTMLSpanElement>(null)
  const [host,move]=useState<HTMLElement>()
  useLayoutEffect(()=>{
    const card=anchor.current?.closest<HTMLElement>('[data-composer-card]')
    const seat=card?.closest<HTMLElement>('[data-composer-seat]')
    if (!card || !seat) return
    const update=()=>move(card.getClientRects().length || !seat.getClientRects().length ? undefined : seat)
    const observer=new ResizeObserver(update)
    observer.observe(card)
    observer.observe(seat)
    update()
    return ()=>observer.disconnect()
  },[])
  return <span ref={anchor} className="kun">
    {host ? createPortal(<div className="kun"><div className="kun-overlay-actions">{children}</div></div>,host) : children}
  </span>
}
