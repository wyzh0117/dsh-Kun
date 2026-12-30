import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { globalScope } from '../src/memory/contract.js';
import { directQuote } from '../src/memory/evidence.js';
import { handleMemoryTool, type MemoryToolContext } from '../src/memory/host.js';
import { MemoryStore } from '../src/memory/store.js';

test('memory evidence errors expose correctable direct line references and never authenticate external text', t => {
  const dir = mkdtempSync(join(tmpdir(),'kun-memory-lines-'));
  const store = new MemoryStore(dir);
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  const source = {origin:'user' as const,sessionId:'kun',messageId:'request',userText:'请记下长期偏好。\n所有项目先验证窄屏。'};
  const context: MemoryToolContext = { source, workspaceId:'a', tokenBudget:512 };
  const draft = { action:'remember', scope:'global', title:'验收检查', condition:'验收', body:'各项目先验证窄屏。' };
  assert.throws(() => handleMemoryTool(store,{...draft,evidence:'所有项目先验证窄屏并截图'},context),
    /@kun-user-line:2.*所有项目先验证窄屏/);
  assert.equal(store.list(globalScope).length,0);
  assert.throws(() => handleMemoryTool(store,{...draft,evidence:'@kun-user-line:2'},
    {...context,source:{...source,origin:'reference'}}), /亲自写下/);
  assert.equal(directQuote('@kun-user-line:2',source.userText),'所有项目先验证窄屏。');
  assert.equal(directQuote('@kun-user-line:3',source.userText),undefined);
  const saved = handleMemoryTool(store,{...draft,evidence:'@kun-user-line:2'},context);
  assert.ok('receipt' in saved && saved.receipt.version===1);
  assert.throws(() => handleMemoryTool(store,{...draft,scope:'workspace',evidence:'@kun-user-line:2'},context), /全局记忆/);
  const project = handleMemoryTool(store,{...draft,scope:'workspace',body:'只在移动端验收增加键盘检查。',evidence:'@kun-user-line:2'},context);
  assert.ok('receipt' in project && project.receipt.scope.kind==='workspace');
});
