import type { MemoryTarget, MemoryText } from './contract.js';
import { type MemoryStore, normalizeMemory } from './store.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const idlePeriod = 30 * 24 * 60 * 60 * 1000;
export const MAX_MEMORY_TOKENS = 2500;

export type MemoryFragment = MemoryTarget & MemoryText;
type SearchCoverage = {
  workspaceId: string | null;
  workspaceRecords: number | null;
  matched: number | null;
  note: string;
};

export type MemoryRecall = {
  fragments: MemoryFragment[];
  estimatedTokens: number;
  alreadyLoaded?: MemoryTarget[];
  search?: SearchCoverage;
};
export type MemoryRecallOptions = {
  workspaceId?: string;
  sharedWorkspaceIds?: readonly string[];
  query: string;
  tokenBudget: number;
  measure?: (serialized: string) => number;
  excludeText?: readonly string[];
  recalled?: readonly MemoryTarget[];
  now?: number;
  describeSearch?: boolean;
};

const words = (text: string) => new Set(
  Array.from(segmenter.segment(normalizeMemory(text))).filter(part => part.isWordLike).map(part => part.segment),
);

export function recallMemory(
  store: MemoryStore,
  { workspaceId, sharedWorkspaceIds, query, tokenBudget, measure = Buffer.byteLength, excludeText, recalled, describeSearch, now = Date.now() }: MemoryRecallOptions,
): MemoryRecall {
  const budget = Math.min(MAX_MEMORY_TOKENS, Math.floor(tokenBudget));
  const fragments: MemoryFragment[] = [];
  let estimatedTokens = 0;
  const terms = [...words(query.slice(0, 4000))];
  if (!terms.length || !Number.isFinite(budget) || budget <= 0) return {
    fragments, estimatedTokens,
    ...(describeSearch && { search: { workspaceId: workspaceId ?? null, workspaceRecords: null, matched: null,
      note: !terms.length ? '缺少有效检索词，未检索。' : '本轮记忆预算已用尽，未检索。' } }),
  };
  const match = (text: string) => {
    const entries = words(text);
    return terms.reduce((count, term) => count + Number(entries.has(term)), 0);
  };
  const available = store.candidates(workspaceId);
  if (workspaceId) for (const peer of new Set(sharedWorkspaceIds)) {
    if (peer!==workspaceId) available.push(...store.candidates(peer).filter(row=>row.record.scope.kind==='workspace'));
  }
  const candidates = available.flatMap(({ record, lastUsed, uses }) => {
    const relevance = match(record.title) * 3 + match(record.condition) * 2 + match(record.body);
    if (!relevance) return [];
    const idleness = Math.max(0, now - Math.max(lastUsed, record.updatedAt)) / idlePeriod;
    const score = relevance * (1 + Math.min(Math.log1p(uses), 4) / 10) / (1 + Math.min(idleness, 5) / 10);
    return [{ record, score }];
  }).sort((a, b) => b.score - a.score);
  const included = new Set<string>();
  const alreadyLoaded: MemoryTarget[] = [];
  const excluded = excludeText?.map(normalizeMemory) ?? [];
  let present = 0;

  for (const { record } of candidates) {
    const { id, version, scope, title, condition, body } = record;
    const normalized = normalizeMemory(body);
    const unique = JSON.stringify([normalized, normalizeMemory(condition)]);
    if (excluded.some(text => text.includes(normalized))) {
      present++;
      continue;
    }
    if (included.has(unique)) continue;
    if (recalled?.some(r => r.id === id && r.version === version)) {
      alreadyLoaded.push({id, version, scope});
      included.add(unique);
      continue;
    }

    const fragment = { id, version, scope, title, condition, body };
    const cost = (value: MemoryFragment) => measure(JSON.stringify([...fragments, value]));
    let size = cost(fragment);
    if (size > budget) {
      // ponytail: rank sentences by term overlap; use model-ranked passages if lexical recall proves insufficient.
      const sentences = body.split(/(?<=[.!?。！？])\s*|[\r\n]+/u).filter(Boolean);
      const best = sentences.reduce((top, sentence) => match(sentence) > match(top) ? sentence : top, sentences[0] ?? body);
      const firstMatch = [...segmenter.segment(best)].find(part => terms.includes(normalizeMemory(part.segment)));
      const start = Math.max(0, (firstMatch?.index ?? 0) - 32);
      const excerpt = Array.from(best.slice(start));
      let low = 1;
      let high = excerpt.length;
      fragment.body = '';
      while (low <= high) {
        const length = Math.floor((low + high) / 2);
        const piece = `${start ? '…' : ''}${excerpt.slice(0, length).join('')}${length < excerpt.length || best !== body ? '…' : ''}`;
        if (cost({ ...fragment, body: piece }) > budget) {
          high = length - 1;
        } else {
          fragment.body = piece;
          low = length + 1;
        }
      }
      if (!fragment.body || (!match(title) && !match(condition) && !match(fragment.body))) continue;
      size = cost(fragment);
    }
    if (size > budget) continue;
    fragments.push(fragment);
    estimatedTokens = size;
    included.add(unique);
  }

  store.used(fragments, now);
  const result: MemoryRecall = { fragments, estimatedTokens, ...(alreadyLoaded.length && { alreadyLoaded }) };
  if (describeSearch) {
    // Account for the same authorized snapshot used to rank results.
    // A project that was never selected is different from an empty one.
    const workspaceRecords = workspaceId ? available.filter(row => row.record.scope.kind === 'workspace').length : null;
    const range = !workspaceId ? '未选择项目，仅检索全局记忆。'
      : workspaceRecords === 0 ? '已选项目没有项目记忆，仅有全局范围可查。'
      : '已检索全局与所选项目的记忆。';
    const coverage = !candidates.length ? '标题、适用条件和正文均无匹配。相关词可一起查，任一分词命中即计入。无需逐个重复查询。'
      : present === candidates.length ? '匹配内容已在本轮输入中，未重复加载。'
      : !fragments.length && !alreadyLoaded.length ? '有匹配，但剩余预算不足以返回内容。'
      : '匹配数按去重和预算裁剪前计算。alreadyLoaded 已在本轮提供。';
    result.search = { workspaceId: workspaceId ?? null, workspaceRecords, matched: candidates.length, note: range + (workspaceId && sharedWorkspaceIds?.length ? '包括同一 Git 仓库中可访问的其他工作树的长期记忆，记录保留原项目标识。' : '') + coverage };
  }
  return result;
}
