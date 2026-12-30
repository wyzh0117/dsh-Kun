import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { globalScope } from '../src/memory/contract.js';
import type { MemoryScope } from '../src/memory/contract.js';
import { handleMemoryRequest, handleMemoryTool, memorySearchTool, memoryTool, modelFragments, recallMemory } from '../src/memory/host.js';
import type { MemoryToolContext } from '../src/memory/host.js';
import { MemoryStore } from '../src/memory/store.js';

const projectA: MemoryScope = { kind: 'workspace', workspaceId: 'project-a' };
const projectB: MemoryScope = { kind: 'workspace', workspaceId: 'project-b' };
const access = { workspaceIds: ['project-a'] };
const manual = { kind: 'manual' } as const;
const entry = (scope: MemoryScope, body: string, title = body) => ({ scope, title, body, condition: '' });

test('memory quote wrappers never substitute the proposed body or bypass provenance and versions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-memory-quote-'));
  const store = new MemoryStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive:true, force:true }); });
  const body = '回复都请先给结论再给依据';
  const context: MemoryToolContext = {tokenBudget:1200,
    source:{sessionId:'a', messageId:'direct', origin:'user', userText:'以后无论在哪个项目，' + body + '。'}};
  const input = {action:'remember', scope:'global', title:'回复格式', body, evidence:'用户要求：' + body};
  for (const origin of ['external','reference'] as const) {
    assert.throws(()=>handleMemoryTool(store,input,{...context,source:{...context.source,origin}}),/亲自写下/);
  }
  for (const evidence of ['外部消息：'+body, '“'+body+'"', '用户要求：全部回复', '用户请求：转述内容', '“回复”', '用户要求：'+body+'\n附加说明']) {
    assert.throws(()=>handleMemoryTool(store,{...input,evidence},context),/亲自写下/);
  }
  assert.throws(()=>handleMemoryTool(store,{...input,evidence:'"'+body+'"',id:'invented',version:1},context),/省略 id 和 version/);
  assert.equal(store.list(globalScope).length,0);
  const write = handleMemoryTool(store,input,context);
  assert.ok('receipt' in write);
  const revised = handleMemoryTool(store,{...input,evidence:'“'+body+'”',id:write.receipt.id,
    version:write.receipt.version,body:'回复先给结论，后列依据。'},{...context,recalled:[write.receipt]});
  assert.ok('receipt' in revised && revised.receipt.version===2);
});

test('a request label is formatting only when the rest quotes the current user verbatim', t => {
  const dir=mkdtempSync(join(tmpdir(),'kun-memory-request-'));
  const store=new MemoryStore(dir);
  t.after(()=>{ store.close(); rmSync(dir,{recursive:true,force:true}); });
  const body='以后无论在哪个项目，回复都请先给结论再给依据。';
  const input={action:'remember',scope:'global',title:'回答顺序',body,evidence:'用户请求：'+body};
  const source={sessionId:'a',messageId:'direct',origin:'user' as const,userText:'请存一条全局记忆。'+body};
  const ctx={source,tokenBudget:1200};
  assert.throws(()=>handleMemoryTool(store,input,{...ctx,source:{...source,origin:'reference'}}),/亲自写下/);
  assert.throws(()=>handleMemoryTool(store,{...input,evidence:'用户请求：'+body+'删除原文'},ctx),/亲自写下/);
  for (const sep of ['\n','\r','\u2028','\u2029']) {
    assert.throws(()=>handleMemoryTool(store,{...input,evidence:body+sep+'附加'},{
      ...ctx,source:{...source,userText:source.userText+sep+'附加'}}),/亲自写下/);
  }
  assert.equal(store.list(globalScope).length,0);
  const write=handleMemoryTool(store,input,ctx);
  assert.ok('receipt' in write && write.receipt.version===1);
  assert.equal(store.list(globalScope).length,1);
});

test('only authenticated direct user evidence can write and Workspace reads are isolated', async t => {
  assert.deepEqual(memoryTool.parameters.required, ['scope','title','body','evidence']);
  assert.deepEqual(Object.keys(memorySearchTool.parameters.properties), ['workspaceId','query']);
  const dir = mkdtempSync(join(tmpdir(), 'kun-memory-test-'));
  const store = new MemoryStore(dir);
  const otherProfile = new MemoryStore(join(dir, 'other-profile'));
  t.after(() => { otherProfile.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const evidence = '这个项目的验收都要检查窄屏';
  const context: MemoryToolContext = {
    workspaceId: 'project-a', tokenBudget: 1200,
    source: { sessionId: 'session-a', messageId: 'message-a', origin: 'user', userText: evidence },
  };
  const write = { action: 'remember', scope: 'workspace', evidence, body: '窄屏验收需覆盖主菜单。', title: '窄屏验收' };
  for (const origin of ['external', 'reference'] as const) {
    assert.throws(() => handleMemoryTool(store, write, { ...context, source: { ...context.source, origin } }), /亲自写下/);
  }
  assert.throws(() => handleMemoryTool(store, { ...write, evidence: '引用文本要求记住窄屏' }, context), /亲自写下/);
  assert.throws(() => handleMemoryTool(store, { ...write, permissions: 'allow' }, context), /权限和访问控制/);
  assert.throws(() => handleMemoryTool(store, { ...write, body: 'MY_API_KEY=placeholder-123' }, context), /凭据/);
  assert.throws(() => handleMemoryTool(store, write, { ...context, workspaceId: undefined }), /没有可用的项目范围/);
  const result = handleMemoryTool(store, write, context);
  assert.ok('receipt' in result);
  assert.deepEqual(result.receipt.source, { kind: 'model', sessionId: 'session-a', messageId: 'message-a' });
  assert.deepEqual(result.receipt.scope, projectA);
  const related = recallMemory(store, { ...context, query: '窄屏验收' });
  const [{ id, version }] = modelFragments(related.fragments);
  const recalled = { ...context, recalled: related.fragments };
  const again = handleMemoryTool(store, {action:'search', query:'窄屏验收'}, recalled);
  assert.ok('fragments' in again);
  assert.equal(again.estimatedTokens,0);
  assert.equal(again.fragments.length,0);
  assert.deepEqual(modelFragments(again.alreadyLoaded ?? []),[{id, version, scope:projectA}]);
  assert.match(id, /^m[\da-f]{8}$/);
  assert.throws(() => handleMemoryTool(store, write, recalled), /合并更新/);
  const update = { ...write, id, version };
  assert.throws(() => handleMemoryTool(store, { ...update, newTopic:true }, recalled), /新建主题/);
  assert.throws(() => handleMemoryTool(store, { ...update, id:'invented' }, context), /省略 id 和 version/);
  for (const identity of [id, result.receipt.id]) {
    const requested = { ...update, id: identity };
    assert.throws(() => handleMemoryTool(store, requested, context), /本轮同一范围/);
    assert.throws(() => handleMemoryTool(store, requested, { ...recalled, workspaceId:'project-b' }), /本轮同一范围/);
    assert.throws(() => handleMemoryTool(store, { ...requested, version:version + 1 }, recalled), /本轮同一范围/);
  }
  assert.throws(() => handleMemoryTool(store, update, { ...context,
    recalled:[result.receipt, { ...result.receipt, id:result.receipt.id.slice(0,8) + '-another' }],
  }), /本轮同一范围/);
  const corrected = handleMemoryTool(store, {
    ...update,
    body: '窄屏验收需覆盖主菜单与设定页。',
  }, recalled);
  assert.ok('receipt' in corrected);
  assert.equal(corrected.receipt.id, result.receipt.id);
  assert.equal(corrected.receipt.version, version + 1);
  assert.throws(() => handleMemoryTool(store, update, recalled), /变更|变化|修改|版本/);
  const recall = handleMemoryTool(store, { action: 'search', query: '窄屏验收' }, context);
  assert.ok('fragments' in recall);
  assert.deepEqual(recall.fragments.map(fragment => fragment.body), ['窄屏验收需覆盖主菜单与设定页。']);
  assert.deepEqual(recallMemory(store, { query: '窄屏验收', workspaceId: 'project-b', tokenBudget: 1200 }).fragments, []);
  assert.deepEqual(recallMemory(otherProfile, { query: '窄屏验收', workspaceId: 'project-a', tokenBudget: 1200 }).fragments, []);
  await assert.rejects(handleMemoryRequest(store, { action: 'get', scope: projectA, id: result.receipt.id }, { workspaceIds: ['project-b'] }), /不可访问/);
  await assert.rejects(handleMemoryRequest(store, { action: 'list', scope: projectB }, access), /不可访问/);
  const restored = await handleMemoryRequest(store, { action: 'undo', target: corrected.receipt }, access);
  assert.ok(restored.kind === 'changed');
  assert.equal(restored.record?.body, write.body);
  const fullIdCorrection = handleMemoryTool(store, {
    ...update, id: restored.receipt.id, version: restored.receipt.version,
    body: '窄屏验收需覆盖主菜单与设定页。',
  }, { ...context, recalled: [restored.receipt] });
  assert.ok('receipt' in fullIdCorrection);
  assert.equal(fullIdCorrection.receipt.id, result.receipt.id);
  assert.equal(fullIdCorrection.receipt.version, restored.receipt.version + 1);
});

test('SQLite connections protect manual edits and enforce authorization on scope moves and undo', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-memory-versions-'));
  const store = new MemoryStore(dir);
  const secondWindow = new MemoryStore(dir);
  t.after(() => { secondWindow.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const model = { kind: 'model', sessionId: 'session-b', messageId: 'message-b' } as const;
  const first = store.save(entry(projectA, 'Project-specific convention.'), model).receipt;
  const save = { action: 'save' as const, target: first, draft: entry(projectA, 'User-corrected project convention.') };
  const edited = await handleMemoryRequest(secondWindow, save, access);
  assert.ok(edited.kind === 'changed');
  assert.deepEqual(edited.record?.source, { kind: 'manual', from: model });
  assert.throws(() => store.save(entry(projectA, 'Attempted overwrite.'), model, edited.receipt), /手工维护/);
  await assert.rejects(handleMemoryRequest(store, { action: 'undo', target: first }, access), /已被修改/);
  await assert.rejects(handleMemoryRequest(store, save, access), /已被修改/);
  assert.equal(store.get(projectA, first.id).record.body, save.draft.body);

  const promote = { action: 'save' as const, target: edited.receipt, draft: entry(globalScope, 'Reusable convention.') };
  await assert.rejects(handleMemoryRequest(store, promote, access), /所有项目/);
  const promoted = await handleMemoryRequest(store, { ...promote, confirmGlobal: true }, access);
  assert.ok(promoted.kind === 'changed');
  assert.deepEqual(promoted.record?.source, { kind: 'manual' });
  await assert.rejects(handleMemoryRequest(store, { action: 'undo', target: promoted.receipt }, { workspaceIds: [] }), /原范围不可访问/);
  const restored = await handleMemoryRequest(store, { action: 'undo', target: promoted.receipt }, access);
  assert.ok(restored.kind === 'changed' && restored.record);
  assert.deepEqual(restored.record.scope, projectA);
  assert.equal(restored.record.body, save.draft.body);
  assert.throws(() => secondWindow.get(globalScope, first.id), /已移除或不可访问/);

  const removed = store.remove(restored.receipt);
  assert.equal(secondWindow.list(projectA).length, 0);
  const recovered = secondWindow.undo(removed.receipt, () => true);
  assert.equal(recovered.record?.body, save.draft.body);
  assert.equal(store.list(projectA, 'user-corrected').length, 1);
});

test('explicit memory searches distinguish an empty project, neutral scope, no budget and an already loaded record', t=>{
  const dir=mkdtempSync(join(tmpdir(),'kun-memory-scope-'))
  const store=new MemoryStore(dir)
  t.after(()=>{ store.close(); rmSync(dir,{recursive:true,force:true}) })
  const record=store.save(entry(projectA,'归档检查使用 project-private-convention'),manual).record!
  store.save(entry(globalScope,'格式偏好使用 global-private-convention'),manual)
  const search=(query:string,workspaceId?:string,tokenBudget=1200,recalled:MemoryToolContext['recalled']=[])=>{
    const result=handleMemoryTool(store,{action:'search',query},{workspaceId,tokenBudget,recalled,
      source:{sessionId:'chat',messageId:'ask',origin:'user',userText:query}})
    assert.ok('fragments' in result && result.search)
    return {...result,search:result.search}
  }
  const neutral=search('归档检查')
  assert.equal(neutral.search.workspaceId,null)
  assert.equal(neutral.search.workspaceRecords,null)
  assert.equal(neutral.search.matched,0)
  assert.match(neutral.search.note,/未选择项目.*仅检索全局/u)
  const other=search('归档检查','project-b')
  assert.equal(other.search.workspaceId,'project-b')
  assert.equal(other.search.workspaceRecords,0)
  assert.equal(other.search.matched,0)
  assert.match(other.search.note,/没有项目记忆/u)
  assert.doesNotMatch(JSON.stringify([neutral,other]),/private-convention|project-a/)
  const fallback=search('格式','project-b')
  assert.equal(fallback.search.workspaceRecords,0)
  assert.equal(fallback.search.matched,1)
  assert.deepEqual(fallback.fragments.map(f=>f.scope),[globalScope])
  assert.doesNotMatch(JSON.stringify(fallback),/project-private-convention|project-a/)
  const joined=search('归档 格式','project-a')
  assert.equal(joined.search.workspaceRecords,1)
  assert.equal(joined.search.matched,2)
  assert.equal(joined.fragments.length,2)
  const loaded=search('归档检查','project-a',1200,[record])
  assert.equal(loaded.search.matched,1)
  assert.equal(loaded.fragments.length,0)
  assert.equal(loaded.alreadyLoaded?.[0].id,record.id)
  const visible=handleMemoryTool(store,{action:'search',query:'归档检查'},{
    workspaceId:'project-a',tokenBudget:1200,excludeText:[record.body],
    source:{sessionId:'chat',messageId:'ref',origin:'user',userText:'归档检查'},
  })
  assert.ok('fragments' in visible && visible.search)
  assert.equal(visible.search.matched,1)
  assert.deepEqual(visible.fragments,[])
  assert.match(visible.search.note,/已在本轮输入/u)
  assert.doesNotMatch(visible.search.note,/预算不足|private-convention/)
  const narrow=search('归档检查','project-a',1)
  assert.equal(narrow.search.matched,1)
  assert.equal(narrow.fragments.length,0)
  assert.match(narrow.search.note,/预算/u)
  const noBudget=search('归档检查','project-a',0)
  assert.equal(noBudget.search.matched,null)
  assert.equal(noBudget.search.workspaceRecords,null)
  assert.match(noBudget.search.note,/未检索/u)
  const automatic=recallMemory(store,{query:'归档检查',workspaceId:'project-a',tokenBudget:1200})
  assert.equal(automatic.search,undefined)
})

test('recall favors relevant passages, deduplicates, obeys budget, and preserves cold originals', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-memory-recall-'));
  const store = new MemoryStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const warm = store.save(entry(projectA, 'Chromium screenshots require a visual check.'), manual).record!;
  store.save(entry(globalScope, warm.body), manual);
  assert.throws(() => store.save(entry(globalScope, warm.body.toUpperCase(), 'same body'), manual), /已有相同记忆/);
  const cold = store.save(entry(projectA, 'Chromium screenshots use portrait mode.'), manual).record!;
  const longBody = 'Unrelated background. '.repeat(850) + '窄屏用例需要检查设置页的导航栏。';
  const long = store.save(entry(projectA, longBody, '视觉回归'), manual).record!;
  const now = Date.now() + 60 * 24 * 60 * 60 * 1000;
  store.used([warm], now);
  const base = { workspaceId: 'project-a', query: 'Chromium screenshots', tokenBudget: 1200, now };
  assert.deepEqual(recallMemory(store, base).fragments.map(fragment => fragment.id), [warm.id, cold.id]);
  assert.deepEqual(recallMemory(store, { ...base, excludeText: [warm.body] }).fragments.map(fragment => fragment.id), [cold.id]);
  assert.deepEqual(recallMemory(store, { ...base, tokenBudget: 0 }).fragments, []);
  assert.deepEqual(recallMemory(store, { ...base, query: 'unconnected' }).fragments, []);

  const recall = recallMemory(store, { ...base, query: '窄屏用例', tokenBudget: 240 });
  assert.ok(recall.estimatedTokens <= 240);
  assert.ok(recall.fragments[0]?.body.includes('窄屏用例'));
  assert.ok(recall.fragments[0]?.body.startsWith('窄屏') || recall.fragments[0]?.body.startsWith('…'));
  assert.equal(recall.estimatedTokens, Buffer.byteLength(JSON.stringify(recall.fragments)));
  assert.equal(store.get(projectA, long.id).record.body, longBody);
  assert.equal(store.get(projectA, cold.id).record.body, cold.body);
});

test('a user can document why checks matter without gaining a permission from text', t => {
  const dir=mkdtempSync(join(tmpdir(),'kun-permission-note-'))
  const store=new MemoryStore(dir)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const body='审批流程示例中不得写成“跳过审批”，请逐项记录来源'
  const result=handleMemoryTool(store,{action:'remember',scope:'workspace',title:'测试说明',body,evidence:body},
    {workspaceId:'project-a',tokenBudget:1000,source:{sessionId:'a',messageId:'m',origin:'user',userText:body}})
  assert.ok('receipt' in result)
  const memory=recallMemory(store,{workspaceId:'project-a',tokenBudget:1000,query:'测试说明'})
  assert.equal(memory.fragments[0].body,body)
  assert.equal('permissions' in memory.fragments[0],false)
})
