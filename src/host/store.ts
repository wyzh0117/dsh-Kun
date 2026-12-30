import type { DatabaseSync } from 'node:sqlite'
import { database } from './profile.js'
import { randomUUID } from 'node:crypto'
import type { KunState } from '../shared/protocol.js'

export function newChat(greeting: 'first'|'new' = 'new') {
  return { id: 'session-' + randomUUID(), title: '新对话', defaultTitle: true as const, createdAt: Date.now(), greeting }
}

export class Store {
  private readonly db: DatabaseSync
  private readonly watchers = new Set<() => void>()
  private stopped = false
  revision = randomUUID() as string

  constructor(dir: string) {
    this.db = database(dir, 'kun.sqlite', db => {
      db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)')
      const chat = newChat('first')
      const state: KunState = { active: chat.id, chats: [chat], tasks: [], history: [], events: [],
        flows: { workflows: [], runs: [], templates: [] }, flowRevision: 0 }
      db.prepare('INSERT OR IGNORE INTO state VALUES (1, ?)').run(JSON.stringify(state))
    })
  }

  read(): KunState {
    const row = this.db.prepare('SELECT data FROM state WHERE id=1').get()
    if (!row) throw new Error('Kun 状态缺失，已停止写入')
    return JSON.parse(String(row.data))
  }

  // Only synchronous state changes are admitted here. Host calls happen after COMMIT.
  change<T>(edit: (state: KunState) => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.read()
      const previous = JSON.stringify(state)
      const value = edit(state)
      if (value instanceof Promise) throw new Error('不能在事务中等待宿主')
      // Any accepted local turn or dispatch consumes a summary invitation.
      // Keep this independent of panel filters, archive replay and visibility.
      const current=state.chats.find(c=>c.id===state.active)
      if (current?.greeting==='new' && state.tasks.some(t=>t.chatId===current.id &&
          (t.kind==='chat' || t.kind==='dispatch') && t.acceptedSeq!==undefined)) current.greeting='dismissed'
      const next = JSON.stringify(state)
      if (previous !== next) this.db.prepare('UPDATE state SET data=? WHERE id=1').run(next)
      this.db.exec('COMMIT')
      if (previous !== next) this.notify()
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  notify() {
    this.revision = randomUUID()
    for (const fn of this.watchers) fn()
  }

  wait(revision: string, signal: AbortSignal) {
    if (this.stopped || this.revision !== revision || signal.aborted) return
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timeout)
        this.watchers.delete(finish)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timeout = setTimeout(finish, 25_000)
      this.watchers.add(finish)
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  close() {
    this.stopped = true
    this.notify()
    this.db.close()
  }
}
