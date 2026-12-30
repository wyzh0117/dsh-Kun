import type { Chat, Task } from './protocol.js'

// A local greeting and a queued message removed before its turn have no body.
export function hasChatContent(t:Task) {
  return t.kind==='chat' && t.acceptedSeq!==undefined && t.evidence?.reason!=='removed-before-start'
}

export function previousChats(chats:Chat[],tasks:Task[]) {
  const ids=new Set(tasks.filter(hasChatContent).map(t=>t.sessionId))
  return chats.filter(c=>c.archivedAt!==undefined && ids.has(c.id))
    .sort((a,b)=>b.archivedAt!-a.archivedAt! || b.createdAt-a.createdAt)
}

export function previousChat(chats:Chat[],tasks:Task[]):Chat|undefined {
  return previousChats(chats,tasks)[0]
}
