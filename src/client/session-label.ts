import { t as tr, localeTag } from './i18n.js'
import type { SessionRow, Snapshot } from '../shared/protocol.js'

export const projectName = (state: Snapshot, id?: string) =>
  id ? state.workspaces.find(w => w.id === id)?.name ?? tr('项目不可用') : tr('普通对话')
const sessionName = (state: Snapshot, session: SessionRow) =>
  projectName(state,session.workspaceId) + ' / ' + session.title
const sessionTime = (session: SessionRow) => Number.isFinite(session.updatedAt) && session.updatedAt > 0
  ? new Date(session.updatedAt).toLocaleString(localeTag())
  : tr('时间未知')

export function sessionQualifier(state: Snapshot, session: SessionRow) {
  const name = sessionName(state,session)
  const matches = state.sessions.filter(row => sessionName(state,row) === name)
  if (matches.length < 2) return ''
  const time = sessionTime(session)
  const peers = matches.filter(row => sessionTime(row) === time).sort((a,b) =>
    a.updatedAt - b.updatedAt || a.id.localeCompare(b.id))
  const position = peers.findIndex(row => row.id === session.id && row.workspaceId === session.workspaceId)
  return peers.length > 1 && position >= 0 ? tr('{0} · 同时更新的第 {1} 个',time,position+1) : time
}

export function sessionLabel(state: Snapshot, session: SessionRow) {
  const qualifier = sessionQualifier(state,session)
  return sessionName(state,session) + (qualifier ? ' · ' + qualifier : '')
}
