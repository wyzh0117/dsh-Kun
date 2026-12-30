import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { database, directory } from '../host/profile.js';
import { globalScope, scopeId } from './contract.js';
import type { MemoryDraft, MemoryReceipt, MemoryRecord, MemoryScope, MemorySource, MemoryTarget } from './contract.js';

type StoredMemory = {
  record: MemoryRecord;
  previous: MemoryRecord | null;
  deleted: boolean;
  uses: number;
  lastUsed: number;
  action: MemoryReceipt['action'];
};

type Change = { receipt: MemoryReceipt; record?: MemoryRecord };

export const normalizeMemory = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

export class MemoryStore {
  private readonly db: DatabaseSync;

  constructor(profileUserDataDirectory: string) {
    this.db = database(directory(profileUserDataDirectory, 'memory'), 'memory.sqlite', db => db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS kun_memory (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kun_memory_workspace ON kun_memory (workspace);
    `));
  }

  close(): void {
    this.db.close();
  }

  list(scope: MemoryScope, query = ''): MemoryRecord[] {
    const search = normalizeMemory(query);
    return this.scoped(scope)
      .map(({ record }) => record)
      .filter(({ title, condition, body }) => normalizeMemory(`${title} ${condition} ${body}`).includes(search))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  }

  get(scope: MemoryScope, id: string): { record: MemoryRecord; undo?: MemoryTarget } {
    const row = this.find(scope, id);
    if (!row || row.deleted) throw Error('这条记忆已移除或不可访问。');
    const { id: recordId, version } = row.record;
    return { record: row.record, ...(row.action !== 'undone' && { undo: { id: recordId, scope, version } }) };
  }

  save(draft: MemoryDraft, source: MemorySource, target?: MemoryTarget): Change {
    return this.atomic(() => {
      const now = Date.now();
      const prior = target ? this.requireVersion(target) : undefined;
      if (prior?.deleted) throw Error('这条记忆已移除。');
      if (prior?.record.source.kind === 'manual' && source.kind === 'model') {
        throw Error('请在记忆面板中修改手工维护的记录。');
      }
      const id = prior?.record.id ?? randomUUID();
      if (prior &&
          scopeId(prior.record.scope) === scopeId(draft.scope) &&
          prior.record.title === draft.title && prior.record.condition === draft.condition && prior.record.body === draft.body) {
        throw Error('没有可保存的修改。');
      }
      this.checkDuplicate(draft, id);
      if (source.kind === 'model' && draft.scope.kind === 'workspace' && this.hasDuplicate(draft, globalScope, id)) {
        throw Error('全局记忆已经适用同一约定。已有项目差异时，只记录本项目独有的内容或适用条件。');
      }
      const sameScope = prior && scopeId(prior.record.scope) === scopeId(draft.scope);
      const originalSource = sameScope ? prior.record.source : undefined;
      const from = originalSource?.kind === 'model' ? originalSource : originalSource?.from;
      const recordSource = source.kind === 'manual' && from ? { ...source, from } : source;
      const record = { ...draft, id, source: recordSource, updatedAt: now, version: (prior?.record.version ?? 0) + 1 };
      const action = prior ? 'updated' : 'created';
      this.write({
        record, action, previous: prior?.record ?? null, deleted: false,
        uses: sameScope ? prior.uses : 0, lastUsed: sameScope ? prior.lastUsed : 0,
      });
      return { record, receipt: { id, version: record.version, scope: record.scope, action, source } };
    });
  }

  remove(target: MemoryTarget): Change {
    return this.atomic(() => {
      const row = this.requireVersion(target);
      if (row.deleted) throw Error('这条记忆已移除。');
      const source = { kind: 'manual' } as const;
      const record = { ...row.record, title: '', body: '', condition: '', source, version: target.version + 1, updatedAt: Date.now() };
      this.write({ ...row, record, previous: row.record, action: 'removed', deleted: true });
      return { receipt: { id: record.id, version: record.version, scope: record.scope, action: 'removed', source } };
    });
  }

  undo(target: MemoryTarget, allowed: (scope: MemoryScope) => boolean): Change {
    return this.atomic(() => {
      const row = this.requireVersion(target);
      if (row.action === 'undone') throw Error('这次变更已经撤销。');
      if (row.previous && !allowed(row.previous.scope)) throw Error('原范围不可访问。');
      const source = { kind: 'manual' } as const;
      const { previous } = row;
      const version = target.version + 1;
      if (previous) this.checkDuplicate(previous, target.id);
      const restored = previous ?? { ...row.record, title: '', condition: '', body: '', source };
      const record = { ...restored, updatedAt: Date.now(), version };
      const sameScope = scopeId(target.scope) === scopeId(record.scope);
      this.write({
        record, previous: null, deleted: !previous, action: 'undone',
        uses: sameScope ? row.uses : 0, lastUsed: sameScope ? row.lastUsed : 0,
      });
      return {
        ...(previous && { record }),
        receipt: { id: record.id, version, scope: record.scope, action: 'undone', source },
      };
    });
  }

  candidates(workspaceId?: string): StoredMemory[] {
    return [...(workspaceId ? this.scoped({ kind: 'workspace', workspaceId }) : []), ...this.scoped(globalScope)];
  }

  used(targets: readonly MemoryTarget[], now: number): void {
    if (!targets.length) return;
    this.atomic(() => {
      for (const target of targets) {
        const row = this.find(target.scope, target.id);
        if (row?.record.version === target.version && !row.deleted) {
          this.write({ ...row, uses: row.uses + 1, lastUsed: Math.max(now, row.lastUsed) });
        }
      }
    });
  }

  private scoped(scope: MemoryScope): StoredMemory[] {
    return this.db.prepare('SELECT value FROM kun_memory WHERE workspace = ?')
      .all(scopeId(scope))
      .map(({ value }) => JSON.parse(String(value)) as StoredMemory)
      .filter(row => !row.deleted);
  }

  private find(scope: MemoryScope, id: string): StoredMemory | undefined {
    const row = this.db.prepare('SELECT value FROM kun_memory WHERE id = ? AND workspace = ?').get(id, scopeId(scope));
    return row && JSON.parse(String(row.value)) as StoredMemory;
  }

  private requireVersion(target: MemoryTarget): StoredMemory {
    const row = this.find(target.scope, target.id);
    if (!row || row.record.version !== target.version) throw Error('记忆已被修改。请重新打开最新版本。');
    return row;
  }

  private checkDuplicate(draft: MemoryDraft, id: string): void {
    if (this.hasDuplicate(draft, draft.scope, id)) throw Error('此范围已有相同记忆。');
  }

  private hasDuplicate(draft: MemoryDraft, scope: MemoryScope, id: string): boolean {
    const body = normalizeMemory(draft.body);
    const condition = normalizeMemory(draft.condition);
    return this.scoped(scope).some(({ record }) =>
      record.id !== id && normalizeMemory(record.body) === body && normalizeMemory(record.condition) === condition);
  }

  private write(row: StoredMemory): void {
    this.db.prepare(`
      INSERT INTO kun_memory (id, workspace, value) VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET workspace = excluded.workspace, value = excluded.value
    `).run(row.record.id, scopeId(row.record.scope), JSON.stringify(row));
  }

  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
