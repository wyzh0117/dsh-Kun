import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { Activity, clearActivity } from '../src/host/artifacts.js'
import type { Catalog } from '../src/host/directory.js'
import { Store } from '../src/host/store.js'
import { Tasks } from '../src/host/tasks.js'
import type { Directory, KunState, Task } from '../src/shared/protocol.js'
import { emptyWorkflow, newWorkflowNode } from '../src/workflow/model.js'

const directory = (...ids: string[]): Directory => ({
  workspaces: ids.map(id => ({ id, name: id, path: '/' + id })),
  sessions: ids.map(workspaceId => ({ id: workspaceId === 'alpha' ? 'one' : 'two', workspaceId,
    title: workspaceId, updatedAt: 1, running: false, live: false, blank: false })),
})

const event = (seq:number, type:SessionEvent['type'], data:object): SessionEvent =>
  ({seq, type, data, time:Date.now()}) as SessionEvent
const start = (seq:number, turn:number) => event(seq,'turn/start',{turn})
const end = (seq:number, turn:number) => event(seq,'turn/end',{turn,reason:{kind:'completed'}})
const present = (seq:number, turn:number, path:string) => event(seq,'deliverables/presented',{turn,files:[{path}]})

test('activity retains original events and unfinished turns across clear, reopen, and replay', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'kun-activity-review-')))
  let db = new Store(root)
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}) })
  const a = {id:'alpha',path:root,paths:[root],cwd:root}
  const b = {id:'beta',path:root,paths:[root],cwd:root}
  const build = () => new Activity({db,ctx:{},owner:(id:string) => id === 'one' ? a : b} as unknown as Catalog)
  let activity = build()
  const path = join(root,'same.txt')
  writeFileSync(path,'original')
  activity.observe('one',start(1,1))
  activity.observe('one',present(2,1,'same.txt'))
  activity.observe('one',present(3,1,path))
  activity.observe('one',end(4,1))
  activity.observe('two',start(1,1))
  activity.observe('two',present(2,1,'same.txt'))
  const visible = () => db.read().activityItems?.filter(f => !f.cleared) ?? []
  assert.deepEqual(visible().map(f => [f.sessionId,f.seq,!!f.ended]), [['one',2,true],['two',2,false]])
  db.change(state => clearActivity(state, directory('alpha', 'beta')))
  db.close()
  db = new Store(root)
  activity = build()
  activity.observe('one',start(1,1),true)
  activity.observe('one',present(2,1,'same.txt'),true)
  activity.observe('one',present(3,1,path),true)
  activity.observe('one',present(2,1,'not-seen-before.txt'),true)
  activity.observe('one',end(4,1),true)
  assert.deepEqual(visible().map(f => [f.sessionId,f.seq]), [['two',2]])
  activity.observe('one',start(5,2))
  writeFileSync(path,'new version')
  activity.observe('one',present(6,2,'same.txt'))
  activity.observe('one',end(7,2))
  assert.deepEqual(visible().map(f => [f.sessionId,f.seq,f.turn]), [['two',2,1],['one',6,2]])
  assert.equal(db.read().activityItems?.filter(f => f.sessionId === 'one' && f.cleared).length,2)
})

test('panel clear preserves inaccessible sessions, replay cursors and entire mixed-project graphs until access returns', () => {
  const state: KunState = { active: 'chat', chats: [], history: [], events: [], tasks: [],
    activityItems: [], flowRevision: 1, flows: { workflows: [], runs: [], templates: [] } }
  const dispatch = (id: string, sessionId: string, workspaceId: string): Task => ({
    id, sessionId, workspaceId, kind: 'dispatch', status: 'completed', chatId: 'chat', title: id,
    createdAt: 1, evidence: { replySeq: 4, files: [], exits: [] },
  })
  for (const row of directory('alpha', 'beta').sessions) {
    state.tasks.push(dispatch(row.id, row.id, row.workspaceId))
    state.activityItems!.push({ sessionId: row.id, workspaceId: row.workspaceId, seq: 8, path: 'report',
      kind: 'files', turn: 1, title: 'report', recordedAt: 1, ended: true })
  }
  state.tasks.push(dispatch('archived', 'old', 'alpha'), dispatch('moved', 'one', 'beta'),
    { ...dispatch('check', 'one', 'alpha'), unconfirmed: true },
    { ...dispatch('running', 'one', 'alpha'), status: 'running' })
  for (const id of ['local', 'mixed']) {
    const node = newWorkflowNode(id, 0, 0, id === 'local' ? 'alpha' : 'beta')
    state.flows.workflows.push({ ...emptyWorkflow(id, id, 'alpha'), nodes: [node] })
    state.flows.runs.push({ workflowId: id, status: 'running', confirmations: [],
      attempts: [{ id, nodeId: id, number: 1, status: 'passed', startedAt: '2026-01-01T00:00:00Z' }] })
    state.tasks.push({ ...dispatch(id, 'one', 'alpha'), kind: 'workflow', workflowId: id })
  }
  const cleared = () => state.tasks.filter(task => task.cleared).map(task => task.id)
  clearActivity(state, directory('alpha'))
  assert.deepEqual(cleared(), ['one', 'local'])
  assert.deepEqual(state.activityItems!.map(item => item.cleared), [true, undefined])
  assert.deepEqual(state.activityThrough, { '["alpha","one"]': 8 })
  assert.deepEqual(state.flows.runs.map(run => run.clearedAttempts), [1, undefined])
  clearActivity(state, directory('alpha', 'beta'))
  assert.deepEqual(cleared(), ['one', 'two', 'local', 'mixed'])
  assert.deepEqual(state.activityItems!.map(item => item.cleared), [true, true])
  assert.deepEqual(state.flows.runs.map(run => run.clearedAttempts), [1, 1])
})

test('frozen reply verifies original text, sequence and authorization after a newer reply', async () => {
  let allowed = true
  const reply = (seq:number,text:string) => event(seq,'assistant/message',{turn:seq,message:{content:[{type:'text',text}]}})
  const original = reply(4,'original version')
  let events = [original]
  const ctx = {
    on() {},
    sessionQuery:{readSurface:async () => ({events})},
    sessions:{get:() => ({readEvents:async () => [original,...events]})},
  }
  const tasks = new Tasks({
    ctx, owner:(id:string)=>allowed && id==='one'?{id:'alpha'}:undefined,
    assertTarget:async (target:{sessionId:string;workspaceId:string}) => {
      if (!allowed || target.sessionId !== 'one' || target.workspaceId !== 'alpha') throw new Error('access denied')
    },
  } as unknown as Catalog)
  const cite = await tasks.freezeReply('one','alpha')
  events.push(reply(6,'newer version'))
  assert.equal((await tasks.readFrozenReply(cite)).text,'original version')
  assert.equal((await tasks.freezeReply('one','alpha')).seq,6)
  events[0] = reply(4,'replacement under old sequence')
  await assert.rejects(tasks.readFrozenReply(cite), /版本已改变/)
  events = [events[1]]
  await assert.rejects(tasks.readFrozenReply(cite), /已删除/)
  allowed = false
  await assert.rejects(tasks.readFrozenReply(cite), /不可访问/)
})
