import { t as tr } from './i18n.js'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Snapshot } from '../shared/protocol.js'

export class Rejected extends Error {}
class AccessLost extends Rejected {}

export async function call<T>(action: string, payload: object = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/kun', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal, body: JSON.stringify({ action, ...payload }) })
  if (response.status === 403 || response.status === 401) throw new AccessLost(tr('只有 DSH 所有者可以使用 Kun。'))
  const data = await response.json()
  if (response.status === 400 && data.error) throw new Rejected(data.error)
  if (!response.ok || data.error) throw new Error(data.error || tr('请检查 DSH 连接。'))
  return data.result
}

export function readSaved<T>(id: string, fallback: T): T {
  try { return JSON.parse(sessionStorage.getItem('dsh-kun/' + id) ?? 'null') ?? fallback }
  catch { return fallback }
}

export function useSaved<T>(id: string, fallback: T) {
  const key = 'dsh-kun/' + id
  const [value, set] = useState<T>(() => readSaved(id, fallback))
  const save = (next:T) => {
    set(next)
    try {
      if (next === undefined) sessionStorage.removeItem(key)
      else sessionStorage.setItem(key, JSON.stringify(next))
    } catch { /* Retain the in-memory draft. */ }
  }
  return [value,save] as const
}

// The shell overlay outlives the active conversation. Subscribe passively
// until the user opens Kun, sharing its single Host watch across native views.
export function createHost() {
  type View = {state?:Snapshot; offline:string}
  let view:View={offline:''}
  const listeners=new Set<()=>void>()
  const get=()=>view
  const publish=(next:View)=>{
    view=next
    for (const notify of listeners) notify()
  }
  const subscribe=(notify:()=>void)=>{
    listeners.add(notify)
    return ()=>{listeners.delete(notify)}
  }
  const controller = new AbortController()
  const {signal}=controller
  let started=false
  function start() {
    if (started || signal.aborted) return
    started=true
    async function watch() {
      let revision: string | undefined
      let delay=1200
      while (!signal.aborted) {
        try {
          if (revision) {
            const next = await call<{ revision: string }>('changes', { revision }, signal)
            if (next.revision === revision) continue
          }
          const data = await call<Snapshot>('snapshot', {}, signal)
          if (signal.aborted) return
          publish({state:data,offline:''})
          delay=1200
          revision = data.revision
        } catch (error) {
          if (signal.aborted) return
          publish({state:error instanceof AccessLost ? undefined : view.state,
            offline:error instanceof Rejected ? error.message : tr('连接已断开 · 当前显示上次同步的内容，正在重试。')})
          revision = undefined
          await new Promise<void>(resolve => {
            const resume = () => {
              clearTimeout(timer)
              signal.removeEventListener('abort', resume)
              window.removeEventListener('focus',resume)
              window.removeEventListener('online',resume)
              resolve()
            }
            const timer = setTimeout(resume, delay)
            delay=Math.min(delay*2,30000)
            window.addEventListener('focus',resume,{once:true})
            window.addEventListener('online',resume,{once:true})
            signal.addEventListener('abort', resume, { once:true })
          })
        }
      }
    }
    void watch()
  }
  return {
    dispose:()=>controller.abort(),
    useHost(passive=false) {
      useEffect(()=>{ if (!passive) start() },[passive])
      return useSyncExternalStore(subscribe,get)
    },
  }
}
