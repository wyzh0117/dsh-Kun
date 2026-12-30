import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'

type Catalog = Pick<Context['sessions'],'list'|'refresh'>

// The Kun endpoint and the native list arrive independently. A fresh popup
// may already have the Host's active ID but not the client's first catalog.
export function availability(sessions: Catalog, id?: string) {
  const list=sessions.list.getSnapshot()
  if (!id || list.phase!=='ready') return 'pending'
  return list.byId[id as SessionId] ? 'ready' : 'missing'
}

export function useSessionEntry(sessions: Catalog, id?: string) {
  // retain() itself republishes the list. Only react to membership changes.
  const phase=useSyncExternalStore(sessions.list.subscribe,()=>availability(sessions,id))
  const [unresolved,mark]=useState<string>()
  const [attempt,again]=useState(0)
  useEffect(()=>{
    mark(undefined)
    if (!id || phase==='ready') return
    let live=true
    const check=()=>{
      // A completed refresh may still have no baseline (transport error).
      if (live && availability(sessions,id)===phase) mark(id)
    }
    // Join the startup read. If it predated creation, the change from
    // pending to missing starts one more pull. Later updates stay observable.
    void sessions.refresh().then(check,check)
    return ()=>{live=false}
  },[sessions,id,phase,attempt])
  return {ready:phase==='ready',retry:phase!=='ready' && id && unresolved===id
    ? ()=>again(n=>n+1) : undefined}
}
