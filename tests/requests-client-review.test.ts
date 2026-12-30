import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { build } from 'esbuild'
import { chromium } from 'playwright'
import { RequestSource } from '../src/requests/source.js'

const sessionId = 'fixture-ordinary' as SessionId
const readyCatalog = { phase: 'ready', ids: [sessionId] }

function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of listeners) listener() },
  }
}

test('a new passive request remains visible when the previous waterfall disappears without an empty state frame', async t => {
  const current = store(new Map<SessionId, unknown>())
  const generation = store<object | undefined>({})
  const binding = {}
  type Frame = { pendingInput: ['approval' | 'question'] }
  let next: ((frame: Frame | undefined) => void) | undefined
  const source = new RequestSource({
    get: () => ({ generation, state: store('connected') }),
    sessions: { list: store(readyCatalog), refresh: async () => {}, binding: () => binding },
    uiSession: {
      pendingInteractions: current,
      whenAccess(_id: SessionId, _action: string, use: () => () => void) { return use() },
    },
    remote: { session: {
      list: async () => ({ ok: true, value: { items: [{ sessionId }] } }),
      async *observeState(_request: unknown, signal: AbortSignal) {
        signal.addEventListener('abort', () => next?.(undefined), { once: true })
        while (!signal.aborted) {
          const frame = await new Promise<Frame | undefined>(resolve => { next = resolve })
          if (!frame) return
          yield frame
        }
      },
    } },
  } as unknown as Context)
  t.after(source.start())
  source.setRunning([sessionId])
  next?.({ pendingInput: ['approval'] })
  await setImmediate()
  assert.equal(source.getSnapshot().rows[0]?.kind, 'approval')
  current.set(new Map([[sessionId, { kind: 'approval', sessionId, key: 'first', toolName: 'fixture', answerable: true }]]))
  assert.ok(source.getSnapshot().rows[0]?.ticket)
  current.set(new Map())
  next?.({ pendingInput: ['question'] })
  await setImmediate()
  assert.equal(source.getSnapshot().rows[0]?.kind, 'question')
  assert.equal(source.getSnapshot().rows[0]?.observation, 'sampled')
  assert.equal(source.getSnapshot().rows[0]?.ticket, undefined)
})

test('a new generation retains stale counts, rejects stale choices and waits for current catalog and stream baselines', async t => {
  const generation = store<object | undefined>(undefined)
  const connection = store('connecting')
  const list = store({ phase: 'pending' })
  const pending = store(new Map<SessionId, unknown>())
  const binding = {}
  const calls = new Map<object, (frame: { pendingInput: ['approval'] | [] }) => void>()
  let resolveCatalog: (() => void) | undefined
  let answers = 0
  let observing = true
  const source = new RequestSource({
    get: () => ({ generation, state: connection }),
    sessions: {
      list, binding: () => binding,
      refresh: () => new Promise<void>(resolve => { resolveCatalog = resolve }),
    },
    uiSession: {
      pendingInteractions: pending,
      whenAccess(_id: SessionId, _action: string, use: () => () => void) { return observing ? use() : () => {} },
    },
    remote: { session: {
      list: async () => ({ ok: true, value: { items: [{ sessionId }] } }),
      async *observeState() {
        const current = generation.getSnapshot()!
        const state = await new Promise<{ pendingInput: ['approval'] | [] }>(resolve => { calls.set(current, resolve) })
        yield state
      },
    } },
  } as unknown as Context)
  t.after(source.start())
  source.setRunning([sessionId])
  assert.deepEqual(source.getSnapshot(), { rows: [], hasSnapshot: false, health: 'syncing' })
  const first = {}
  generation.set(first)
  const approval = (key: string) => ({
    kind: 'approval', sessionId, key, toolName: 'fixture', answerable: true,
    answer: async () => { answers++ },
  })
  pending.set(new Map([[sessionId, approval('old')]]))
  assert.equal(source.getSnapshot().health, 'syncing')
  list.set(readyCatalog)
  resolveCatalog?.()
  await setImmediate()
  assert.equal(source.getSnapshot().health, 'syncing')
  calls.get(first)?.({ pendingInput: ['approval'] })
  await setImmediate()
  const old = source.getSnapshot().rows[0]
  assert.ok(source.canAnswer(old))
  generation.set(undefined)
  pending.set(new Map())
  assert.equal(source.getSnapshot().health, 'disconnected')
  assert.equal(source.getSnapshot().rows[0], old)
  assert.equal(await source.answer(old, { approval: 'allowed-once' }), 'syncing')
  observing = false
  generation.set({})
  assert.equal(source.getSnapshot().health, 'syncing')
  resolveCatalog?.()
  await setImmediate()
  assert.deepEqual(source.getSnapshot(), { rows: [], hasSnapshot: true, health: 'ready' })
  observing = true
  pending.set(new Map([[sessionId, approval('replacement')]]))
  assert.equal(await source.answer(old, { approval: 'allowed-once' }), 'expired')
  const fresh = source.getSnapshot().rows[0]
  assert.notEqual(old.version, fresh.version)
  assert.equal(await source.answer(fresh, { approval: 'rejected' }), 'checking')
  assert.equal(answers, 1)
})

test('a failed reconnect catalog cannot publish a false zero or unlock stale decisions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const generation = store<object | undefined>({})
  const binding = {}
  let answers = 0
  const approval = (key: string) => ({
    kind: 'approval', sessionId, key, toolName: 'fixture', answerable: true,
    answer: async () => { answers++ },
  })
  const pending = store(new Map([[sessionId, approval('old')]]))
  const list = store(readyCatalog)
  let available = true
  let attempts = 0
  const source = new RequestSource({
    get: () => ({ generation, state: store('connected') }),
    sessions: {
      // DSH resolves refresh() even on a failed pull and never resets phase.
      list, refresh: async () => {}, binding: () => binding,
    },
    uiSession: { pendingInteractions: pending, whenAccess(_id: SessionId, _action: string, use: () => () => void) { return use() } },
    remote: { session: {
      list: async () => {
        attempts++
        return available ? { ok: true, value: { items: [{ sessionId }] } } : { ok: false, error: { code: 'unavailable' } }
      },
    } },
  } as unknown as Context)
  t.after(source.start())
  await setImmediate()
  const old = source.getSnapshot().rows[0]
  assert.ok(source.canAnswer(old))
  generation.set(undefined)
  pending.set(new Map())
  available = false
  attempts = 0
  generation.set({})
  await setImmediate()
  assert.deepEqual(source.getSnapshot(), { rows: [old], hasSnapshot: true, health: 'syncing' })
  pending.set(new Map([[sessionId, approval('new')]]))
  assert.equal(await source.answer(old, { approval: 'allowed-once' }), 'syncing')
  assert.equal(answers, 0)
  assert.equal(attempts, 1)
  available = true
  t.mock.timers.runAll()
  await setImmediate()
  assert.equal(attempts, 2)
  assert.equal(source.getSnapshot().health, 'ready')
  assert.equal(await source.answer(old, { approval: 'allowed-once' }), 'expired')
  assert.equal(await source.answer(source.getSnapshot().rows[0], { approval: 'rejected' }), 'checking')
  assert.equal(answers, 1)

  available = false
  attempts = 0
  generation.set({})
  await setImmediate()
  for (const delay of [1000, 2000, 4000]) {
    const before = attempts
    t.mock.timers.tick(delay - 1)
    await setImmediate()
    assert.equal(attempts, before)
    t.mock.timers.tick(1)
    await setImmediate()
    assert.equal(attempts, before + 1)
  }
  assert.equal(attempts, 4)
  source.retry()
  source.retry()
  await setImmediate()
  assert.equal(attempts, 5, 'manual retries share the in-flight request')
  assert.equal(source.getSnapshot().health, 'syncing')
  available = true
  list.set({ phase: 'ready', ids: [] })
  generation.set({})
  await setImmediate()
  assert.equal(source.getSnapshot().health, 'syncing', 'a successful Host response cannot validate a stale local catalog')
  list.set(readyCatalog)
  t.mock.timers.runAll()
  await setImmediate()
  assert.equal(source.getSnapshot().health, 'ready')
  const recovered = attempts
  t.mock.timers.tick(120000)
  await setImmediate()
  assert.equal(attempts, recovered, 'no polling after recovery')
})

test('failed and superseded passive observations never turn an unknown request into a verified zero', async t => {
  type Frame = { pendingInput: ['approval'] | [] }
  const generation = store<object | undefined>({})
  const current = store(new Map<SessionId, unknown>())
  let grant: (() => void) | undefined
  let revoke: (() => void) | undefined
  const read: Array<(frame: Frame | Error) => void> = []
  const source = new RequestSource({
    get: () => ({ generation, state: store('connected') }),
    sessions: { list: store(readyCatalog), refresh: async () => {}, binding: () => ({}) },
    uiSession: {
      pendingInteractions: current,
      whenAccess(_id: SessionId, _action: string, use: () => () => void) {
        grant = () => { revoke = use() }
        grant()
        return () => { revoke?.() }
      },
    },
    remote: { session: {
      list: async () => ({ ok: true, value: { items: [{ sessionId }] } }),
      async *observeState(_request: unknown, signal: AbortSignal) {
        while (!signal.aborted) {
          const frame = await new Promise<Frame | Error>(resolve => { read.push(resolve) })
          if (frame instanceof Error) throw frame
          yield frame
        }
      },
    } },
  } as unknown as Context)
  t.after(source.start())
  source.setRunning([sessionId])
  read.shift()?.(new Error('No baseline'))
  await setImmediate()
  assert.equal(source.getSnapshot().rows[0]?.observation, 'unavailable')

  revoke?.()
  assert.deepEqual(source.getSnapshot().rows, [])
  grant?.()
  read.shift()?.({ pendingInput: ['approval'] })
  await setImmediate()
  const sampled = source.getSnapshot().rows[0]
  assert.equal(sampled?.observation, 'sampled')
  assert.equal(await source.answer(sampled, { approval: 'allowed-once' }), 'unavailable')
  read.shift()?.(new Error('Stream interrupted'))
  await setImmediate()
  assert.equal(source.getSnapshot().rows[0]?.observation, 'unavailable')
  assert.equal(source.getSnapshot().rows[0]?.observedAt, sampled.observedAt)

  revoke?.()
  grant?.()
  const previous = read.shift()
  revoke?.()
  grant?.()
  previous?.({ pendingInput: ['approval'] })
  read.shift()?.({ pendingInput: [] })
  await setImmediate()
  assert.deepEqual(source.getSnapshot().rows, [])
})

const appScript = async (script?:string) => (await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: script ?? `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {useComposer} from './src/client/composer.tsx';
    const pending = new URLSearchParams(location.search).has('pending');
    const initial = pending ? 'Preserve this unsent draft' : 'Review event [reference]';
    const attachmentIds = [];
    const occurrences = pending ? [] : [{offset:13,length:11,source:'fixture',ref:'document',invalid:false}];
    let input = {draft:initial,attachmentIds,occurrences,draftRev:1,phase:'plain'};
    const listeners = new Set();
    const facade = {
      focus(){},
      setDraft(draft){input={...input,draft};listeners.forEach(fn=>fn())},
      state:{getSnapshot:()=>input,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)}}
    };
    const message = {id:'fixture-request',chatId:'fixture-kun',target:{sessionId:'fixture-ordinary',workspaceId:'fixture-workspace'},text:initial};
    if (pending) sessionStorage.setItem('dsh-kun/fixture-kun/pending', JSON.stringify({message,rev:1,original:initial,attachments:[]}));
    else sessionStorage.setItem('dsh-kun/fixture-kun/draft', JSON.stringify({citations:[],source:{id:'fixture-event',intent:initial}}));
    const state = {
      active:'fixture-kun',workspaces:[],sessions:[],events:[],chats:[],flows:{workflows:[],runs:[],templates:[]},tasks:[],
    };
    const context = {
      get(name){if(name==='inputTriggers')return {sessionOf:()=>({menu:{getSnapshot:()=>({open:false})},serializeReference:async()=>'<document>Fixture document</document>'})}},
      conversation:{input:{for:()=>facade},resolveDraftAttachments:()=>[]},
      configForms:{get:()=>undefined}
    };
    const session = {binding:{ctx:{},session:{getSnapshot:()=>({running:false})}}};
    function App(){
      const composer=useComposer(context,session,state,()=>{});
      return <main {...composer.handlers}>
        <div data-composer-input contentEditable suppressContentEditableWarning>{input.draft}</div>
        <span data-testid="frozen">{String(composer.freeze)}</span>
        {composer.tools}{composer.dock}
      </main>;
    }
    createRoot(document.getElementById('app')).render(<App/>);
  ` },
  bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css':'empty' },
  plugins: [{
    name: 'fixture-native-primitives',
    setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, args =>
        ({ path: args.path, namespace: 'fixture-native' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture-native' }, () => ({
        contents: `export const Tooltip = ({ children }) => children
          export const StateDot = () => null
          export const IconLinkOutlineRegular = StateDot
          export const IconTrashOutlineRegular = StateDot
          export const MarkdownText = StateDot, MarkdownDelegateProvider = StateDot
          export const IconNewChatOutlineMedium = StateDot`,
        loader: 'js',
      }))
    },
  }],
})).outputFiles[0].text

test('authorization loss can be quarantined without resending, discarding, or permanently locking the draft', async t => {
  // Browser requests are fulfilled in memory. This test does not start a Host.
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  let sends = 0
  await page.route('https://fixture.invalid/**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' })
    const request = route.request().postDataJSON()
    if (request.action === 'send') sends++
    return route.fulfill({ status: 400, json: { error: '会话已归档、不可访问或项目已改变，未发送。' } })
  })
  await page.goto('https://fixture.invalid/?pending')
  await page.addScriptTag({ content: await appScript() })
  await page.getByRole('button', { name:'核对回执' }).click()
  await page.getByText(/会话已归档/).waitFor()
  const quarantine = page.getByRole('button', { name:/保留待核对|解除当前核对|继续编辑/ })
  if (await quarantine.count()) await quarantine.first().click()
  assert.equal(await page.getByTestId('frozen').textContent(), 'false', 'Lost target authorization left the draft locked.')
  assert.equal(await page.locator('[data-composer-input]').innerText(), 'Preserve this unsent draft')
  assert.equal(sends, 0)
})

test('a source-event draft and an inline native reference can be submitted together', async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  let received: { text: string; source: { intent: string } } | undefined
  await page.route('https://fixture.invalid/**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' })
    received = route.request().postDataJSON().message
    return route.fulfill({ status: 400, json: { error: 'Fixture captured the submitted body.' } })
  })
  await page.goto('https://fixture.invalid/')
  await page.addScriptTag({ content: await appScript() })
  const request = page.waitForRequest('https://fixture.invalid/api/kun')
  await page.locator('[data-composer-input]').press('Enter')
  await request
  await page.getByText(/Fixture captured/).waitFor()
  assert.ok(received)
  assert.match(received.text, /Fixture document/)
  assert.equal(received.source.intent, received.text, 'The Host rejects a raw source intent when the native references were serialized.')
})

test('a reused question ID, deadline, grant loss and archival all retire previous decisions', async t => {
  const binding = {}
  let revoke!: () => void
  let grant!: () => void
  let remainingMs = 100
  let channel = 'waterfall'
  let submitted = 0
  const question = {
    key: 'same-key', sessionId, callId: 'same-call', kind: 'question',
    questions: [{ id: 'same-id', question: 'Choose', options: [{ label: 'first' }] }],
    snapshot: () => ({ channel, countdown: { running: true, remainingMs } }),
    subscribe: () => () => {},
    answer: async () => { submitted++ },
  }
  const pending = store(new Map([[sessionId, question]]))
  const list = store(readyCatalog)
  const source = new RequestSource({
    get: () => ({ generation: store({}), state: store('connected') }),
    sessions: { list, refresh: async () => {}, binding: () => binding },
    uiSession: {
      pendingInteractions: pending,
      whenAccess(_id: SessionId, _action: string, use: () => () => void) {
        grant = () => { revoke = use() }
        grant()
        return () => revoke()
      },
    },
    remote: { session: { list: async () => ({ ok: true, value: { items: [{ sessionId }] } }) } },
  } as unknown as Context)
  t.after(source.start())
  await setImmediate()
  const row = () => source.getSnapshot().rows[0]
  const first = row()
  const choice = { answers: [{ id: 'same-id', selected: ['first'] }] }
  assert.ok(source.canAnswer(first))
  question.questions[0].question = 'Changed scope'
  assert.equal(await source.answer(first, choice), 'expired')
  pending.set(new Map(pending.getSnapshot()))
  const second = row()
  assert.notEqual(second.version, first.version)
  revoke()
  assert.equal(row(), undefined)
  assert.equal(await source.answer(second, choice), 'expired')
  grant()
  assert.ok(source.canAnswer(row()))
  assert.notEqual(row().version, second.version)
  remainingMs = 0
  pending.set(new Map(pending.getSnapshot()))
  assert.equal(row(), undefined)
  assert.deepEqual(source.getSnapshot().questionSessions, [sessionId])
  remainingMs = 100
  channel = 'none'
  pending.set(new Map(pending.getSnapshot()))
  const gap = row()
  assert.equal(gap.observation, 'unavailable')
  assert.equal(gap.ticket, undefined)
  assert.deepEqual(source.getSnapshot().questionSessions, [sessionId])
  channel = 'rpc'
  pending.set(new Map(pending.getSnapshot()))
  const latest = row()
  assert.equal(latest.ticket?.channel, 'rpc')
  assert.equal(await source.answer(gap, choice), 'expired')
  assert.ok(source.canAnswer(latest))
  list.set({ phase:'ready', ids: [] })
  assert.equal(row(), undefined)
  assert.equal(await source.answer(latest, choice), 'expired')
  assert.equal(source.getSnapshot().questionSessions, undefined)
  assert.equal(submitted, 0)
})

test('same-ID catalog changes require matching content and a late pull cannot replace a newer generation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const generation = store({})
  const list = store({ ...readyCatalog, byId: { [sessionId]: { updatedAt: 1, running: true } } })
  const pulls: Array<(version: number) => void> = []
  const source = new RequestSource({
    get: () => ({ generation, state: store('connected') }),
    sessions: { list, refresh: async () => {} },
    uiSession: { pendingInteractions: store(new Map()) },
    remote: { session: { list: () => new Promise(resolve => pulls.push(updatedAt =>
      resolve({ ok: true, value: { items: [{ sessionId, running: true, updatedAt }] } }))) } },
  } as unknown as Context)
  const stop = source.start()
  await setImmediate()
  generation.set({})
  await setImmediate()
  pulls[1](2)
  await setImmediate()
  pulls[0](1)
  await setImmediate()
  assert.deepEqual(source.getSnapshot(), { rows: [], health: 'syncing', hasSnapshot: false })
  list.set({ ...readyCatalog, byId: { [sessionId]: { updatedAt: 2, running: true } } })
  source.retry()
  await setImmediate()
  pulls[2](2)
  await setImmediate()
  assert.equal(source.getSnapshot().health, 'ready')
  generation.set({})
  await setImmediate()
  pulls[3](1)
  await setImmediate()
  stop()
  source.retry()
  t.mock.timers.tick(120000)
  await setImmediate()
  assert.equal(pulls.length, 4)
})

test('an archive during reconnect drops the card but preserves the last complete count until verification', async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent('<div id="app"></div>')
  await page.addScriptTag({ content: await appScript(`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {useRequests} from './src/requests/index.tsx'
    function store(value){
      const listeners=new Set()
      return {getSnapshot:()=>value, subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},
        set(next){value=next;listeners.forEach(fn=>fn())}}
    }
    const ids=['one','two']
    const pending=store(new Map(ids.map(sessionId=>[sessionId,
      {sessionId,kind:'approval',key:sessionId,toolName:'fixture',answerable:true}])))
    const catalog=store({phase:'ready',ids})
    const generation=store(undefined)
    const connection={generation,state:store('connecting')}
    const binding={}
    let finish
    const ctx={
      get:()=>connection,
      sessions:{binding:()=>binding,list:catalog,refresh:()=>new Promise(resolve=>{finish=resolve})},
      remote:{session:{list:async()=>({ok:true,value:{items:catalog.getSnapshot().ids.map(sessionId=>({sessionId}))}})}},
      uiSession:{pendingInteractions:pending,whenAccess:(_id,_action,fn)=>fn()}
    }
    const actions={
      connect:()=>generation.set({}), disconnect:()=>generation.set(undefined),
      confirm:()=>finish(), archive:()=>catalog.set({phase:'ready',ids:['two']}),
      clear:()=>pending.set(new Map())
    }
    function App(){
      const available=React.useSyncExternalStore(catalog.subscribe,catalog.getSnapshot)
      const tasks=available.ids.map(sessionId=>({sessionId,state:'idle',title:sessionId,requestOwner:true}))
      const view=useRequests({ctx,activeSession:'kun',tasks})
      return <div>
        <output>{[view.health,view.count,view.statusText,Array.from(view.pendingIds).join(',')].join('|')}</output>
        {Object.entries(actions).map(([key,click])=><button key={key} onClick={click}>{key}</button>)}
      </div>
    }
    createRoot(document.getElementById('app')).render(<App/>)
  `) })
  const expect = (value:string) => page.getByText(value,{exact:true}).waitFor()
  const click = (name:string) => page.getByRole('button',{name,exact:true}).click()
  await expect('syncing|0|正在同步 · 待处理数量未知|')
  await click('connect')
  await click('confirm')
  await expect('ready|2||one,two')
  await click('disconnect')
  await expect('disconnected|2|连接已断开 · 上次待处理 2 项|one,two')
  await click('archive')
  await expect('disconnected|2|连接已断开 · 上次待处理 2 项|two')
  await click('connect')
  await expect('syncing|2|正在同步 · 上次待处理 2 项|two')
  await click('confirm')
  await expect('ready|1||two')
  await click('clear')
  await expect('ready|0||')
  await click('disconnect')
  await expect('disconnected|0|连接已断开 · 上次待处理 0 项|')
})
