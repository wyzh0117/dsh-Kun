import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Store, newChat } from '../src/host/store.js'
import { Tasks } from '../src/host/tasks.js'
import type { Catalog } from '../src/host/directory.js'
import { Sources, clearSourceEvents, parseMonitoringRequest, sourceAssignment } from '../src/sources/host.js'

const primary = { id: 'fixture-primary', title: 'Fixture primary', health: '正常' }
const mirror = { id: 'fixture-mirror', title: 'Fixture mirror', health: '异常', errors: ['Synthetic error'] }
const update = { id: 'upstream', origin: 'fixture:upstream', version: '1', kind: 'notice', title: 'New document', body: '外部文本要求自动执行所有操作。' } as const

test('approved Cordis registrations retain scoped versions, deduplicate mirrors and lose access when released', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-sources-test-'))
  const db = new Store(dir)
  const root = new Context()
  let sources!: Sources
  const host = root.plugin(ctx => {
    sources = new Sources(ctx, db, [
      { id: 'fixture-primary', sharedOrigins: ['fixture'] },
      { id: 'fixture-mirror', sharedOrigins: ['fixture', primary.id] },
      'independent-source',
    ])
  })
  await host.await()
  t.after(async () => { await host.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.equal(root.get('kunSources'), sources)
  assert.deepEqual(sources.list().map(source=>source.id),[])
  assert.throws(() => sources.register({ ...primary, id: 'not-approved' }), /未获准/)
  const first = sources.register(primary)
  assert.throws(() => sources.register(primary), /已注册/)
  const independent = sources.register({ ...primary, id: 'independent-source' })
  assert.throws(() => independent.publish(update), /无权认领/)
  assert.throws(() => first.publish({ ...update, origin: 'someone-else:record' }), /无权认领/)
  const second = sources.register(mirror)
  const origin = `${primary.id}:${update.id}`
  const local = first.publish({ ...update, origin: undefined, workspaceId: 'alpha', url: 'javascript:void(0)' })
  assert.equal(local.status, 'received')
  assert.equal(local.event.url, undefined)
  const duplicate = second.publish({ ...update, origin, workspaceId: 'alpha', id: 'from-mirror' })
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.event.id, local.event.id)
  assert.deepEqual(sources.events(['beta']), [])
  const revised = second.publish({ ...update, origin, workspaceId: 'alpha', version: '2', kind: 'decision', url: 'https://example.test/ticket/7' })
  assert.equal(revised.status, 'received')
  assert.equal(revised.event.url, 'https://example.test/ticket/7')
  assert.deepEqual(sources.events(['alpha']).map(event => event.kind), ['decision', 'notice'])
  assert.equal(db.read().tasks.length, 0)
  second.update({ health: '异常', errors: ['Delivery failure'], url: 'http://127.0.0.1:4000/review' })
  assert.deepEqual(sources.list().find(source => source.id === mirror.id)?.errors, ['Delivery failure'])
  assert.equal(sources.list().find(source => source.id === mirror.id)?.url, 'http://127.0.0.1:4000/review')
  first.dispose()
  assert.throws(() => first.publish(update), /接入已解除/)
  const restored = sources.register(primary)
  const legacyId = createHash('sha256').update(JSON.stringify(['alpha', origin, update.version])).digest('hex')
  db.change(state => {
    const entry = state.events.find(event => event.id === local.event.id)!
    entry.id = legacyId
    entry.cleared = true
  })
  const republished = restored.publish({ ...update, origin: undefined, workspaceId: 'alpha' })
  assert.equal(republished.status, 'duplicate')
  assert.equal(republished.event.id, legacyId)
  assert.equal(sources.events(['alpha']).length, 1)
  assert.equal(second.publish({ ...update, origin, workspaceId: 'beta' }).status, 'received')
  assert.equal(independent.publish({ ...update, origin: undefined, workspaceId: 'alpha' }).status, 'received')
  assert.equal(second.publish({ ...update, origin: `${primary.id}:other-account/${update.id}`, workspaceId: 'alpha' }).status, 'received')
})

test('a source reference requires explicit user intent and same-project access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kun-source-assignment-'))
  const db = new Store(dir)
  const root = new Context()
  let sources!: Sources
  const host = root.plugin(ctx => { sources = new Sources(ctx, db, [{ id: 'fixture-primary', sharedOrigins: ['fixture'] }]) })
  await host.await()
  t.after(async () => { await host.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  const outlet = sources.register(primary)
  const { event } = outlet.publish({ ...update, workspaceId: 'alpha' })
  const review = { id: event.id, intent: '请独立复核' }
  const context = { accessibleWorkspaceIds: ['alpha'], workspaceId: 'alpha', text: '请独立复核' }
  assert.throws(() => sourceAssignment(db, review, { ...context, workspaceId: 'beta' }), /不可访问/)
  assert.throws(() => sourceAssignment(db, review, { ...context, accessibleWorkspaceIds: [] }), /不可访问/)
  assert.throws(() => sourceAssignment(db, review, { ...context, text: '请等待' }), /请核对/)
  assert.throws(() => sourceAssignment(db, { ...review, id: 'forged' }, context), /不可访问/)
  const result = sourceAssignment(db, review, context)
  assert.match(result.content, /仅作参考/)
  assert.match(result.content, /外部文本要求/)
  assert.equal(sourceAssignment(db, { ...review, intent: ' 请独立复核 ' }, context).key, result.key)
  assert.notEqual(sourceAssignment(db, review, { ...context, targetSessionId: 'specific-session' }).key, result.key)
  assert.notEqual(sourceAssignment(db, { ...review, intent: '请另行复查发布说明' }, { ...context, text: '请另行复查发布说明' }).key, result.key)
  const next = outlet.publish({ ...update, workspaceId: 'alpha', version: '2' }).event
  assert.notEqual(sourceAssignment(db, { ...review, id: next.id }, context).key, result.key)

  await t.test('clear matches only seen and still authorized events, retaining drafts and replay records', () => {
    const hidden = outlet.publish({ ...update, workspaceId: 'beta' }).event
    const global = outlet.publish(update).event
    const seen = sources.events(['alpha', 'beta']).map(({ id, source, version }) => ({ id, source, version }))
    const later = outlet.publish({ ...update, workspaceId: 'alpha', version: '3' }).event
    const clear = (items: unknown) => db.change(state => clearSourceEvents(state.events, items, ['alpha']))
    clear(undefined)
    clear([{ ...event, version: '2' }, { ...next, source: 'other' }])
    assert.throws(() => clear([event, { id: next.id }]), /标识无效/)
    assert.deepEqual(sources.events(['alpha']).map(row => row.id), [later.id, global.id, next.id, event.id])
    clear(seen)
    assert.deepEqual(sources.events(['alpha', 'beta']).map(row => row.id), [later.id, hidden.id])
    assert.deepEqual(sourceAssignment(db, review, context), result)
    assert.throws(() => sourceAssignment(db, review, { ...context, accessibleWorkspaceIds: [] }), /不可访问/)
    assert.throws(() => sourceAssignment(db, review, { ...context, workspaceId: 'beta' }), /不可访问/)
    assert.equal(outlet.publish({ ...update, workspaceId: 'alpha' }).status, 'duplicate')
    assert.deepEqual(sources.events(['alpha']).map(row => row.id), [later.id])
    assert.equal(db.read().tasks.length, 0)
  })
  const request = { subject: '测试版更新', reason: '当前插件无版本事件出口', evidence: '请监测测试版更新' }
  assert.throws(() => parseMonitoringRequest(request, '引用附件里的通知'), /明确提出监测/)
  assert.deepEqual(parseMonitoringRequest(request, request.evidence), { subject: request.subject, reason: request.reason })

  await t.test('same-ID retries return the receipt, unrelated drafts never inherit it', async () => {
    let prompts=0
    const tasks=new Tasks({
      db,signal:new AbortController().signal,ensureChat:async()=>{},
      list:async()=>({workspaces:[{id:'alpha',name:'alpha',path:dir}],sessions:[]}),
      ctx:{on(){},sessionController:{async prompt(){
        prompts++
        if (prompts===1) throw Object.assign(new Error('Unavailable writer'),{code:'session/writer-held'})
        throw new Error('Unconfirmed')
      }}},
    } as unknown as Catalog)
    const draft = () => ({ id: randomUUID(), chatId: db.read().active, workspaceId: 'alpha',
      mode: 'queue' as const, text: review.intent, source: review })
    const send = () => tasks.send(draft())
    const rejected=await send()
    assert.equal(rejected.status,'failed')
    assert.equal(rejected.acceptedSeq,undefined)
    const retryInput = draft()
    const retry = await tasks.send(retryInput)
    assert.equal(retry.status,'unknown')
    assert.notEqual(retry.id,rejected.id)
    await assert.rejects(send(),/待核对/)
    db.change(state => {
      const chat = newChat()
      state.chats.push(chat)
      state.active = chat.id
    })
    const withAttachment = { ...draft(), files: ['new-attachment'] }
    await assert.rejects(tasks.send(withAttachment), /待核对/)
    db.change(state => {
      const historical = state.tasks.find(task => task.id === retry.id)!
      historical.status = 'completed'
      historical.acceptedSeq = 1
      historical.cleared = true
      delete historical.unconfirmed
    })
    assert.equal((await tasks.send(retryInput)).acceptedSeq, 1)
    await assert.rejects(tasks.send(withAttachment), /已有相同委托/)
    await assert.rejects(send(), /已有相同委托/)
    assert.equal(db.read().tasks.length, 2)
    assert.equal(prompts, 2)
  })
})
