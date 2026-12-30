export type MemoryScope = { kind: 'global' } | { kind: 'workspace'; workspaceId: string };
export const globalScope: MemoryScope = { kind: 'global' };

export type MemoryText = { title: string; condition: string; body: string };
export type MemoryDraft = MemoryText & { scope: MemoryScope };
export type ModelMemorySource = { kind: 'model'; sessionId: string; messageId: string };
export type MemorySource = { kind: 'manual'; from?: ModelMemorySource } | ModelMemorySource;

export type MemoryRecord = MemoryDraft & {
  id: string;
  version: number;
  source: MemorySource;
  updatedAt: number;
};

export type MemoryTarget = Pick<MemoryRecord, 'id' | 'version' | 'scope'>;
export type MemoryReceipt = MemoryTarget & {
  action: 'created' | 'updated' | 'removed' | 'undone';
  source: MemorySource;
};

export type MemoryRequest =
  | { action: 'list'; scope: MemoryScope; query?: string }
  | { action: 'get'; scope: MemoryScope; id: string }
  | { action: 'save'; draft: MemoryDraft; target?: MemoryTarget; confirmGlobal?: boolean }
  | { action: 'remove' | 'undo'; target: MemoryTarget }
  | { action: 'rewrite'; draft: MemoryDraft; instruction: string; target?: MemoryTarget; origin?: MemoryScope };

export type MemoryResponse =
  | { kind: 'list'; records: Array<Pick<MemoryRecord, 'id' | 'title' | 'condition'>> }
  | { kind: 'record'; record: MemoryRecord; undo?: MemoryTarget }
  | { kind: 'changed'; receipt: MemoryReceipt; record?: MemoryRecord }
  | { kind: 'preview'; text: MemoryText };

export type MemoryRewrite = (request: { text: MemoryText; instruction: string }, verify: (workspaceIds: readonly string[]) => void) => Promise<unknown>;

export const scopeId = (scope: MemoryScope) => scope.kind === 'workspace' ? scope.workspaceId : '';
