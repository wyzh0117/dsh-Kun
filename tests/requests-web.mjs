// Run against a fresh temporary DSH Web profile and a headless browser.
// Create /tmp/kun-requests.XXXXXX with mktemp and make home, profile, docs, work, and tmp directories in it.
// Run node tests/requests-provider.mjs 0 and use its printed loopback baseURL in the Web overlay.
// Set agent-default-model to provider local and model kun-request-fixture in that overlay.
// Configure llm-pi-ai.providers.local with api openai-completions, that baseURL,
// apiKeyEnv KUN_REQUEST_PLACEHOLDER, and models [{ id: kun-request-fixture, name: KUN Request Fixture, contextWindow: 32768 }].
// Set workspace-controller.documentsDirectory to the temporary docs directory and disable session-title-llm.
// Point HOME, DSH_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, and TMPDIR inside the temporary root.
// Set DSH_TELEMETRY_DISABLED=1 and KUN_REQUEST_PLACEHOLDER=local-only.
// Install the built package with dsh plugin --profile web add <tgz> under those environment variables.
// From the temporary work directory start dsh --profile web --patch <overlay> --no-open --host 127.0.0.1 --port <free-port>.
// Redirect Host stdout and stderr to a file under the temporary root and pass it as the first argument.
// Run this script with <host-log> <temporary-work-directory> kun. Use native to verify request creation alone.
// The integration runner additionally enables the native timed-tool scenario.
import { redactTestOutput } from './redact.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const [logPath, workspace, mode = 'native'] = process.argv.slice(2)
assert.equal(dirname(dirname(workspace)),resolve(process.env.KUN_TEST_ROOT||'/tmp'))
assert.match(basename(dirname(workspace)),/^kun-requests\.\w+$/)
assert.equal(basename(workspace),'work')
assert.equal(dirname(logPath), dirname(workspace), 'Host log must come from the isolated workspace parent')
const url = (await readFile(logPath, 'utf8')).match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
assert.ok(url, 'Isolated Web Host URL missing')
const browser = await chromium.launch({ headless: true })
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1240 } })
let cleanup = async () => {}
try {
  const page = await context.newPage()
  page.on('pageerror', error => { console.warn('Browser error:', redactTestOutput(error.message)) })
  await page.goto(url, { waitUntil: 'commit' })
  page.setDefaultTimeout(25000)
  await page.getByRole('button', { name: /new session/i }).first().waitFor({ timeout: 35000 })
  const dismissPreview = async target => {
    const preview = target.getByRole('button', { name: 'Continue', exact: true })
    await preview.waitFor({ timeout: 9_000 }).then(() => preview.click()).catch(() => {})
  }
  await dismissPreview(page)
  if (mode === 'kun') {
    await page.getByRole('button', { name: /^Kun$/ }).first().click()
    const onboarding = page.getByRole('button', { name: 'No', exact: true })
    if (await onboarding.isVisible()) await onboarding.click()
  }
  const sendKun = async message => {
    const replies = page.getByText('KUN fixture received the message.', { exact: true })
    const previous = await replies.count()
    const editor = page.locator('[data-composer-input][contenteditable=true]:visible').first()
    await editor.fill(message)
    await editor.press('Enter')
    await page.getByText(message, { exact: true }).last().waitFor()
    await replies.nth(previous).waitFor()
  }
  const timeline = mode === 'kun' && process.env.KUN_REQUEST_TIMELINE === '1'
  const before = 'Fixture before ' + randomUUID().slice(0, 8)
  if (timeline) await sendKun(before)

  const rpc = async (method, args) => {
    const result = await page.evaluate(async ([method, args, rpcId]) => {
      const response = await fetch('/api/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
        signal: AbortSignal.timeout(15_000),
      })
      return (await response.json()).result
    }, [method, args, randomUUID()])
    if (!result.ok) throw new Error(method + ': ' + result.error.code + ' ' + result.error.message)
    return result.value
  }
  const project = await rpc('workspace/create', { request: { path: workspace } })
  const projectId = project.workspace.id ?? project.workspace.workspaceId
  assert.ok(projectId)
  const created = new Set()
  cleanup = async () => {
    await Promise.allSettled([...created].map(sessionId =>
      rpc('session/cancel', { request: { sessionId } })))
  }
  const session = async (title, workspaceId = projectId) => {
    const { sessionId } = await rpc('session/create', { request: { workspaceId } })
    created.add(sessionId)
    await rpc('session/rename', { request: { sessionId, title } })
    return sessionId
  }
  const send = async (sessionId, text) => rpc('session/prompt', { request: {
    sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }],
  } })
  const waitForPending = async (sessionId, kind) => {
    const pending = await rpc('session/wait', { request: { sessionId, timeoutMs: 8_000 } })
    assert.equal(pending.reason, 'input-required', JSON.stringify(pending.output))
    assert.ok(pending.state.pendingInput.includes(kind))
  }
  const journal = async sessionId => (await rpc('session/events', { request: { address: { kind: 'session', sessionId } } }))
    .records.filter(record => record.type === 'event').map(record => record.event)
  const approvals = async sessionId => (await journal(sessionId)).filter(event => event.type === 'approval/decided')
  const questionState = async sessionId => (await rpc('session/projections', { request: { sessionId } })).values.userQuestions
  const pending = async (sessionId, kind) => (await rpc('session/state', { request: { sessionId } })).pendingInput.includes(kind)
  const waitForQuestion = async (sessionId, pick) => {
    const end = Date.now() + 8000
    let state
    do {
      state = await questionState(sessionId)
      const record = pick(state)
      if (record) return record
      await delay(120)
    } while (Date.now() < end)
    throw new Error('Native timed question projection did not reach the expected state')
  }

  let approval = await session('Fixture approval')
  const planDirectory = workspace + '/fixture-plan-project'
  await mkdir(planDirectory, { recursive: true })
  const planProject = await rpc('workspace/create', { request: { path: planDirectory } })
  const planProjectId = planProject.workspace.id ?? planProject.workspace.workspaceId
  assert.ok(planProjectId)
  const questionDirectory = workspace + '/fixture-question-project'
  await mkdir(questionDirectory, { recursive: true })
  const questionProject = await rpc('workspace/create', { request: { path: questionDirectory } })
  const questionProjectId = questionProject.workspace.id ?? questionProject.workspace.workspaceId
  const question = await session('Fixture question', questionProjectId)
  let plan = await session('Fixture plan', planProjectId)
  const configuredPlan = await rpc('commands/execute', { agentId: plan, line: '/plan', submittedAttachments: [] })
  console.log('plan toggled', JSON.stringify(configuredPlan?.result))
  await send(question, 'KUN_FIXTURE_QUESTION')
  await waitForPending(question, 'question')
  await send(plan, 'KUN_FIXTURE_PLAN')
  await waitForPending(plan, 'question')
  await send(approval, 'KUN_FIXTURE_APPROVAL')
  await waitForPending(approval, 'approval')
  console.log('Host observed all three native requests')
  if (mode === 'kun') {
    const queue = page.getByRole('region', { name: 'Pending requests across sessions' })
    const inboxButton = target => target.getByRole('button', { name: 'Task inbox', exact: true })
    const inbox = page.getByRole('dialog', { name: 'Task inbox' })
    const closeInbox = () => inbox.getByRole('button', { name: 'Close task inbox' }).click()
    const inboxRow = (title, target = inbox) => target.locator('.kun-request-inbox-item').filter({ hasText: title })
    const openDetails = (title, target = inbox) => inboxRow(title, target).getByText('Request details', { exact: true }).click()
    const evidence = async (name, target = page) => {
      if (process.env.KUN_REQUEST_EVIDENCE) {
        await target.screenshot({ path: process.env.KUN_REQUEST_EVIDENCE.replace(/\.png$/, '-' + name + '.png') })
      }
    }
    const extraEvidence = async (name, target = page) => {
      const base = process.env.KUN_REQUEST_EXTRA_EVIDENCE
      if (base) await target.screenshot({ path: base.replace(/\.png$/, '-' + name + '.png') })
    }
    // Pause a real Host RPC before dispatch. No UI changes or simulated replies.
    const holdDuring = async (target, endpoint, trigger, observe) => {
      const url = '**/api/' + endpoint
      const reached = Promise.withResolvers()
      const resume = Promise.withResolvers()
      const held = []
      const gate = route => {
        const release = resume.promise.then(() => route.continue()).then(() => null, error => error)
        held.push(release)
        reached.resolve()
        return release
      }
      await target.route(url, gate)
      try {
        await trigger()
        await Promise.race([reached.promise, delay(10_000, undefined, { ref: false }).then(() => {
          throw new Error('Expected RPC did not arrive: ' + endpoint)
        })])
        await observe()
        assert.equal(held.length, 1, 'Duplicate request while paused: ' + endpoint)
      } finally {
        resume.resolve()
        await Promise.all(held)
        await target.unroute(url, gate)
      }
      const failure = (await Promise.all(held)).find(Boolean)
      if (failure) throw new Error(endpoint + ': ' + failure.message)
    }
    const pairedEvidence = async name => {
      if (!process.env.KUN_REQUEST_EXTRA_EVIDENCE) return
      const first = (await page.screenshot()).toString('base64')
      const second = (await other.screenshot()).toString('base64')
      const image = await browser.newPage({ viewport: { width: 1800, height: 810 } })
      try {
        await image.setContent(`<style>body{margin:12px;background:#fff;font:18px system-ui}.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}img{width:100%;height:740px;object-fit:contain;object-position:top}</style><div class="pair"><section>窗口一<img src="data:image/png;base64,${first}"></section><section>窗口二<img src="data:image/png;base64,${second}"></section></div>`)
        await extraEvidence(name, image)
      } finally {
        await image.close()
      }
    }
    await dismissPreview(page)
    assert.equal(await inboxButton(page).count(), 1)
    await queue.getByText('Fixture approval', { exact: false }).waitFor()
    await queue.getByText('Fixture question', { exact: false }).waitFor()
    await queue.getByText('Fixture plan', { exact: false }).waitFor()
    const nativeTextDifference = await queue.getByRole('button', { name: 'Allow once', exact: true }).evaluate(node => {
      const style = getComputedStyle(node)
      const luminance = color => {
        const [red, green, blue] = color.match(/[\d.]+/g).map(Number)
        return .2126 * red + .7152 * green + .0722 * blue
      }
      return Math.abs(luminance(style.color) - luminance(style.backgroundColor))
    })
    assert.ok(nativeTextDifference > 128, 'The native approval button label must remain readable')
    if (timeline) {
      await sendKun('同意')
      const relation = await page.evaluate(message => {
        const group = document.querySelector('[aria-label="Pending requests across sessions"]')
        const body = group.closest('[data-conversation-scroll]')
        const leaves = [...body.querySelectorAll('*')].filter(node => node.childElementCount === 0)
        const first = leaves.find(node => node.textContent === message)
        const last = leaves.findLast(node => node.textContent === '同意')
        return {
          before: Boolean(first && group && first.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING),
          after: Boolean(group && last && group.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING),
        }
      }, before)
      assert.ok((await rpc('session/state', { request: { sessionId: approval } })).pendingInput.includes('approval'))
      if (!relation.before || !relation.after) {
        const timing = await page.evaluate(async () => {
          const response = await fetch('/api/kun', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'snapshot' }) })
          const result = (await response.json()).result
          return result.tasks.filter(task => task.kind === 'chat').map(task => ({
            sessionIsActive: task.chatId === result.active, turn: task.turn ?? null,
            age: Date.now() - task.createdAt, status: task.status,
          }))
        })
        console.log('Chat timing:', JSON.stringify(timing))
      }
      assert.deepEqual(relation, { before: true, after: true })
      if (process.env.KUN_REQUEST_EVIDENCE) {
        await page.screenshot({ path: process.env.KUN_REQUEST_EVIDENCE })
        await queue.evaluate(node => node.scrollIntoView({ block: 'center' }))
        await page.screenshot({ path: process.env.KUN_REQUEST_EVIDENCE.replace(/\.png$/, '-upper.png') })
      }
      console.log('Kun placed the queue between two native Chat messages; sending 同意 did not settle the native approval')
    }
    const badge = async count => {
      const counter = inboxButton(page).locator('.kun-pending')
      if (count) await counter.getByText(String(count), { exact: true }).waitFor()
      else await counter.waitFor({ state: 'detached' })
    }
    await badge(3)
    const titles = await queue.locator('.kun-request-item').allTextContents()
    assert.match(titles[0], /Fixture approval/)
    assert.match(titles[1], /Fixture plan/)
    assert.match(titles[2], /Fixture question/)
    assert.equal(await queue.getByRole('button', { name: /Move to end|Defer/ }).count(), 0)
    await queue.getByRole('button', { name: /^Pending/ }).click()
    assert.equal(await queue.locator('.kun-request-item').count(), 0)
    await extraEvidence('collapsed')
    await queue.getByRole('button', { name: /^Pending/ }).click()
    assert.equal(await queue.locator('.kun-request-item').count(), 3)
    await inboxButton(page).click()
    for (const title of ['Fixture approval', 'Fixture plan']) {
      await inboxRow(title).waitFor()
      assert.equal(await inboxRow(title).getByRole('button', { name: /Move to end|Defer/ }).count(), 0)
    }
    await inboxRow('Fixture question').getByRole('button', { name: 'Defer', exact: true }).click()
    await badge(2)
    await inbox.getByRole('button', { name: 'Deferred 1', exact: true }).click()
    await inboxRow('Fixture question').getByText('Deferred · Answer needed').waitFor()
    await evidence('deferred')
    await closeInbox()
    if (process.env.KUN_REQUEST_EXTRA_EVIDENCE) {
      await page.getByRole('button',{name:'Clear Kun panel history',exact:true}).click()
      await extraEvidence('before-clear')
      await page.getByRole('button',{name:'Clear history',exact:true}).click()
      await page.getByRole('button',{name:'Clear history',exact:true}).waitFor({state:'hidden'})
      await inboxButton(page).click()
      await inbox.getByRole('button',{name:'Deferred 1',exact:true}).click()
      await inboxRow('Fixture question').getByText('Deferred · Answer needed').waitFor()
      await badge(2)
      await extraEvidence('after-clear')
      await closeInbox()
    }
    assert.equal(await pending(plan,'question'),true)
    assert.equal(await pending(question,'question'),true)
    assert.equal(await pending(approval,'approval'),true)
    assert.equal((await approvals(approval)).length,0)
    const originalPage = await browser.newPage({ locale: 'en-US' })
    originalPage.setDefaultTimeout(25000)
    originalPage.on('pageerror', error => console.warn('Original page:', redactTestOutput(error.message)))
    await originalPage.goto(url, { waitUntil: 'commit' })
    await dismissPreview(originalPage)
    await originalPage.getByRole('button', { name: /^Kun$/ }).first().click()
    try {
      await originalPage.getByRole('region', { name: 'Pending requests across sessions' })
        .getByRole('button', { name: /Fixture approval.*↗/ }).click()
    } catch (error) {
      const state = await originalPage.evaluate(() => ({
        pending:document.querySelector('.kun-pending')?.textContent,
        queue:document.querySelector('.kun-request-queue')?.textContent?.slice(0,240),
        status:document.querySelector('.kun-notices')?.textContent?.slice(0,120),
        active:!!document.querySelector('[data-conversation-variant=main]'),
      }))
      throw new Error(redactTestOutput(JSON.stringify(state)) + ' ' + error.message)
    }
    await originalPage.getByRole('button', { name: 'Reject', exact: true }).click()
    await badge(1)
    await evidence('plan-only')
    await originalPage.close()
    assert.equal((await approvals(approval)).length, 1)
    await queue.getByRole('button', { name: 'Approve', exact: true }).click()
    assert.equal((await rpc('session/wait', { request: { sessionId: plan, timeoutMs: 8_000 } })).reason, 'idle')
    await badge(0)
    await evidence('question-only')
    await inboxButton(page).click()
    await inbox.getByRole('button', { name: 'Deferred 1', exact: true }).click()
    await inboxRow('Fixture question').getByRole('button', { name: 'Resume' }).click()
    await closeInbox()
    await badge(1)
    await evidence('question-restored')
    await queue.getByRole('button', { name: 'Official fixture only' }).click()
    await queue.getByRole('button', { name: 'Submit answer' }).click()
    await queue.getByText('Fixture question', { exact: false }).waitFor({ state: 'hidden' })
    await badge(0)
    await evidence('answered')
    assert.equal(await pending(question,'question'), false)
    console.log('C11: 逆序到达，权限和计划不可暂缓，普通问题暂缓后原处拒绝权限、Kun 批准计划、恢复并回答。角标 3 → 2 → 1 → 隐藏 → 1 → 隐藏。')
    approval = await session('Fixture approval')
    await send(approval, 'KUN_FIXTURE_APPROVAL')
    await waitForPending(approval, 'approval')
    plan = await session('Fixture plan', planProjectId)
    await rpc('commands/execute', { agentId: plan, line: '/plan', submittedAttachments: [] })
    await send(plan, 'KUN_FIXTURE_PLAN')
    await waitForPending(plan, 'question')
    const batchQuestion = await session('Fixture batch question', planProjectId)
    await send(batchQuestion, 'KUN_FIXTURE_QUESTION')
    await waitForPending(batchQuestion, 'question')
    await badge(3)
    const peer = await session('Fixture peer')
    await send(peer, 'KUN_FIXTURE_APPROVAL')
    await waitForPending(peer, 'approval')
    await badge(4)
    const items = queue.locator('.kun-request-item')
    await items.nth(1).getByText(/Fixture peer/).waitFor()
    await queue.getByRole('button', { name: 'Move to end', exact: true }).click()
    await items.first().getByText(/Fixture peer/).waitFor()
    assert.match(await items.nth(1).innerText(), /Fixture approval/)
    assert.match(await items.nth(2).innerText(), /Fixture plan/)
    await badge(4)
    await queue.getByRole('button', { name: /Prioritize.*Fixture approval/ }).click()
    await items.first().getByText(/Fixture approval/).waitFor()
    await rpc('session/cancel', { request: { sessionId: peer } })
    await badge(3)
    console.log('C11: 同类权限移尾和优先处理均不跨越计划与普通问题，未决定时角标保持 4。')
    await inboxButton(page).click()
    await inbox.locator('select').selectOption(planProjectId)
    assert.equal(await inbox.getByRole('button', { name: /Fixture approval/ }).count(), 0)
    await inbox.getByRole('button', { name: /^Ended/ }).click()
    assert.equal(await inbox.getByRole('button', { name: 'Approve', exact: true }).count(), 0)
    await inbox.getByRole('button', { name: /^Pending/ }).click()
    await openDetails('Fixture plan')
    await inbox.getByRole('button', { name: 'Approve', exact: true }).click()
    const batchCard = inbox.locator('.kun-request-inbox-item').filter({ hasText: 'Fixture batch question' })
    await openDetails('Fixture batch question')
    await batchCard.getByRole('button', { name: 'Official fixture only', exact: true }).click()
    await batchCard.getByRole('button', { name: 'Add to review', exact: true }).click()
    await inbox.getByRole('button', { name: 'Review selection (2)', exact: true }).click()
    await rpc('session/cancel', { request: { sessionId: plan } })
    await inbox.getByText('Request expired or changed').waitFor()
    await extraEvidence('batch-expired-before-submit')
    await send(plan, 'KUN_FIXTURE_PLAN')
    await waitForPending(plan, 'question')
    await inbox.getByRole('button', { name: 'Submit one by one' }).click()
    const batchResults = inbox.getByRole('status', { name: 'Submission results' }).locator('.kun-request-line')
    await batchResults.filter({ hasText: 'Fixture plan' }).getByText('Request expired or changed').waitFor()
    await batchResults.filter({ hasText: 'Fixture batch question' }).getByText('Submitted, awaiting confirmation').waitFor()
    await evidence('batch')
    await inbox.getByRole('button', { name: 'Close task inbox' }).click()
    assert.equal((await rpc('session/wait', { request: { sessionId: batchQuestion, timeoutMs: 8_000 } })).reason, 'idle')
    if (process.env.KUN_REQUEST_TIMEOUT === '1') {
      const recorded = (await questionState(batchQuestion)).settled
      assert.equal(recorded.length, 1)
      assert.deepEqual(recorded[0].answers, [{ id: 'fixture-question', selected: ['Official fixture only'] }])
    }
    assert.equal(await pending(plan, 'question'), true, 'The old plan choice must not approve the new request')
    assert.equal(await pending(approval, 'approval'), true, 'An unselected request must stay pending')
    assert.equal((await approvals(approval)).length, 0)
    console.log('batch returned a stale plan and one accepted question; the replacement plan and unselected approval stayed pending')
    const replacement = queue.locator('.kun-request-item').filter({ hasText: 'Fixture plan' })
    await replacement.waitFor()
    await inboxButton(page).click()
    await openDetails('Fixture plan')
    await inbox.getByRole('button', { name: 'Approve', exact: true }).click()
    await inbox.getByRole('button', { name: 'Review selection (1)', exact: true }).click()
    await inbox.getByRole('button', { name: 'Submit one by one' }).click()
    await inbox.getByRole('status', { name: 'Submission results' }).waitFor()
    await closeInbox()
    assert.equal((await rpc('session/wait', { request: { sessionId: plan, timeoutMs: 8_000 } })).reason, 'idle')

    // Cancel a deferred request at the source and publish another without reusing the old selection.
    const deferredSource = await session('Fixture deferred replacement', questionProjectId)
    await send(deferredSource, 'KUN_FIXTURE_QUESTION')
    await waitForPending(deferredSource, 'question')
    await inboxButton(page).click()
    await inboxRow('Fixture deferred replacement').getByRole('button', { name: 'Defer', exact: true }).click()
    await closeInbox()
    await rpc('session/cancel', { request: { sessionId: deferredSource } })
    await inboxButton(page).click()
    await inbox.getByRole('button', { name: 'Deferred 0', exact: true }).click()
    await inbox.getByText('No tasks match these filters.', { exact: true }).waitFor()
    await extraEvidence('source-withdrawn')
    await closeInbox()
    await send(deferredSource, 'KUN_FIXTURE_QUESTION')
    await waitForPending(deferredSource, 'question')
    await queue.getByText('Fixture deferred replacement', { exact: false }).waitFor()
    await queue.scrollIntoViewIfNeeded()
    await extraEvidence('source-new-question')
    await rpc('session/cancel', { request: { sessionId: deferredSource } })
    await queue.getByText('Fixture deferred replacement', { exact: false }).waitFor({ state: 'hidden' })
    console.log('B08: 原会话取消后暂缓清单移除旧版本；同一会话的新问题重新入列。')

    const snapshot = await page.evaluate(async () => {
      const response = await fetch('/api/kun', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'snapshot' }) })
      return (await response.json()).result
    })
    const editor = page.locator('[data-composer-input][contenteditable=true]:visible').first()
    await editor.fill('KUN_FIXTURE_APPROVAL')
    await editor.press('Enter')
    const nativeReject = page.getByRole('button', { name: 'Reject', exact: true })
      .and(page.locator('button:not(.kun-request-queue button)')).filter({ visible: true })
    await nativeReject.waitFor()
    await waitForPending(snapshot.active, 'approval')
    assert.equal(await nativeReject.count(), 1)
    assert.equal(await queue.getByText('Kun · Current chat', { exact: false }).count(), 0)
    await inboxButton(page).locator('.kun-pending').getByText('2', { exact: true }).waitFor()
    await inboxButton(page).click()
    await inboxRow('Kun · Current chat').getByText('Respond on the original card in the current Kun chat.').waitFor()
    assert.equal(await inboxRow('Kun · Current chat').getByRole('button', { name: 'Defer', exact: true }).count(), 0)
    await closeInbox()
    await evidence('native')
    await nativeReject.click()
    assert.equal((await rpc('session/wait', { request: { sessionId: snapshot.active, timeoutMs: 8_000 } })).reason, 'idle')
    console.log('B07: Kun 自身审批在原生正文只呈现一张卡，收入角标和收件箱，从原生卡拒绝后收敛。')

    const other = await browser.newPage({ locale: 'en-US' })
    other.setDefaultTimeout(15_000)
    await other.goto(url, { waitUntil: 'commit' })
    await dismissPreview(other)
    await other.getByRole('button', { name: /^Kun$/ }).first().click()
    const otherQueue = other.getByRole('region', { name: 'Pending requests across sessions' })
    await otherQueue.getByRole('button', { name: /Fixture approval.*↗/ }).click()
    await dismissPreview(other)
    const allowOriginal = other.getByRole('button', { name: 'Allow once', exact: true })
    if (process.env.KUN_REQUEST_EXTRA_EVIDENCE) {
      const viewer = await browser.newPage({ locale: 'en-US' })
      try {
        viewer.setDefaultTimeout(15_000)
        await viewer.goto(url, { waitUntil: 'commit' })
        await dismissPreview(viewer)
        await viewer.getByRole('button', { name: /^Kun$/ }).first().click()
        const visible = viewer.getByRole('region', { name: 'Pending requests across sessions' })
        await visible.getByRole('button', { name: 'Allow once', exact: true }).waitFor()
        const denied = new URL('/api/kun-test-viewer', url).href
        let status = 0
        await viewer.route('**/api/kun', async route => {
          const response = await route.fetch({ url: denied })
          status = response.status()
          await route.fulfill({ response })
        })
        // A harmless new Session shifts the revision and wakes the old long poll.
        await session('Fixture viewer refresh')
        await viewer.getByText('Only the DSH owner can use Kun.', { exact: true }).waitFor()
        assert.equal(status, 403)
        assert.equal(await visible.count(), 0)
        assert.equal(await inboxButton(viewer).count(), 0)
        assert.equal(await viewer.getByRole('button', { name: 'Allow once' }).count(), 0)
        assert.ok(await pending(approval, 'approval'))
        assert.equal((await approvals(approval)).length, 0)
        await extraEvidence('viewer-denied', viewer)
        console.log('B09: 合成只读访客收到真实 Host 403，Kun 撤下旧队列和收件箱。原会话仍待审批，决定为零。')
      } finally { await viewer.close() }
    }
    await allowOriginal.click()
    await queue.waitFor({ state: 'hidden' })
    const settled = await rpc('session/wait', { request: { sessionId: approval, timeoutMs: 8_000 } })
    assert.equal(settled.reason, 'idle')
    const firstDecisions = await approvals(approval)
    assert.equal(firstDecisions.length, 1)
    assert.equal(firstDecisions[0].data.outcome, 'allowed-once')
    console.log('Kun answered a native question, rejected a stale plan selection, and cleared an approval answered once in the original Session')

    await send(approval, 'KUN_FIXTURE_APPROVAL')
    await waitForPending(approval, 'approval')
    await allowOriginal.waitFor()
    await queue.getByRole('button', { name: 'Allow once', exact: true }).click()
    await Promise.all([allowOriginal.waitFor({ state: 'hidden' }), queue.waitFor({ state: 'hidden' })])
    assert.equal((await rpc('session/wait', { request: { sessionId: approval, timeoutMs: 8_000 } })).reason, 'idle')
    await other.getByRole('button', { name: /^Kun$/ }).first().click()
    await otherQueue.waitFor({ state: 'hidden' })
    console.log('Kun settled a real approval in the opposite direction; the original composer cleared and re-entry remained empty')

    await other.getByRole('button', { name: /^Kun$/ }).first().click()
    await send(approval, 'KUN_FIXTURE_APPROVAL')
    await waitForPending(approval, 'approval')
    const buttons = await Promise.all([queue, otherQueue].map(region =>
      region.getByRole('button', { name: 'Allow once', exact: true }).elementHandle()))
    await Promise.all([queue, otherQueue].map(region => region.scrollIntoViewIfNeeded()))
    await pairedEvidence('dual-before')
    await Promise.allSettled(buttons.map(button => button.evaluate(element => element.click())))
    await Promise.all([queue, otherQueue].map(region => region.waitFor({ state: 'hidden' })))
    const race = await rpc('session/wait', { request: { sessionId: approval, timeoutMs: 8_000 } })
    assert.equal(race.reason, 'idle')
    const decisions = await approvals(approval)
    assert.equal(decisions.length, 3)
    assert.equal(new Set(decisions.map(event => event.data.id)).size, 3)
    assert.ok(decisions.every(event => event.data.outcome === 'allowed-once'))
    await pairedEvidence('dual-after')
    console.log('Kun approved the replacement native plan and the same native permission granted once across two concurrent Kun windows')

    if (process.env.KUN_REQUEST_RECONNECT === '1') {
      await send(approval, 'KUN_FIXTURE_APPROVAL')
      await waitForPending(approval, 'approval')
      await inboxButton(other).click()
      const offlineInbox = other.getByRole('dialog', { name: 'Task inbox' })
      await openDetails('Fixture approval', offlineInbox)
      await offlineInbox.getByRole('button', { name: 'Allow once', exact: true }).click()
      await offlineInbox.getByRole('button', { name: 'Review selection (1)' }).click()
      await other.context().setOffline(true)
      await offlineInbox.getByText(/Disconnected · Last pending count · 1/).waitFor()
      await offlineInbox.getByText('Request expired or changed').waitFor()
      assert.equal(await offlineInbox.getByRole('button', { name: 'Submit one by one' }).isDisabled(), true)
      await evidence('offline', other)
      if (process.env.KUN_REQUEST_EXTRA_EVIDENCE) {
        await holdDuring(other, 'session/list', () => other.context().setOffline(false), async () => {
          await offlineInbox.getByText('Syncing · Last pending count · 1', { exact: true }).waitFor()
          assert.ok(await offlineInbox.getByRole('button', { name: 'Submit one by one' }).isDisabled())
          await offlineInbox.getByRole('button', { name: 'Sync again' }).click()
          assert.ok(await pending(approval, 'approval'))
          assert.equal((await approvals(approval)).length, decisions.length)
          await extraEvidence('reconnecting', other)
          console.log('B10: 恢复网络后暂留一次目录拉取，正在同步时仍显示上次待处理 1 项，逐条提交禁用，原审批未被处理。')
        })
      } else await other.context().setOffline(false)
      await offlineInbox.getByRole('button', { name: 'Submit one by one' }).click()
      await offlineInbox.getByRole('status', { name: 'Submission results' }).getByText('Request expired or changed').waitFor()
      assert.ok((await rpc('session/state', { request: { sessionId: approval } })).pendingInput.includes('approval'))
      await queue.getByRole('button', { name: 'Reject', exact: true }).click()
      await queue.waitFor({ state: 'hidden' })
      assert.equal((await rpc('session/wait', { request: { sessionId: approval, timeoutMs: 8_000 } })).reason, 'idle')
      const afterReconnect = await approvals(approval)
      assert.equal(afterReconnect.length, 4)
      assert.equal(afterReconnect.at(-1).data.outcome, 'rejected')
      assert.equal(new Set(afterReconnect.map(event => event.data.id)).size, 4)
      await evidence('reconnected', other)
      console.log('B10: 客户端离线保留上次可信计数，旧暂存决定无法提交。重连恢复后该决定仅返回过期，原窗口拒绝一次。')
      await offlineInbox.getByRole('button', { name: 'Close task inbox' }).click()
      await send(approval, 'KUN_FIXTURE_APPROVAL')
      await waitForPending(approval, 'approval')
      await otherQueue.getByText('Fixture approval', { exact: false }).waitFor()
      await inboxButton(other).click()
      await other.context().setOffline(true)
      await offlineInbox.getByText(/Disconnected · Last pending count · 1/).waitFor()
      await rpc('session/cancel', { request: { sessionId: approval } })
      await queue.waitFor({ state: 'hidden' })
      assert.equal((await rpc('session/wait', { request: { sessionId: approval, timeoutMs: 8_000 } })).reason, 'idle')
      const afterCancel = await approvals(approval)
      assert.equal(afterCancel.filter(event => event.data.outcome === 'allowed-once').length, 3)
      await other.context().setOffline(false)
      await offlineInbox.getByRole('button', { name: 'Pending 0', exact: true }).waitFor()
      await otherQueue.waitFor({ state: 'hidden' })
      await extraEvidence('reconnected-after-source-withdrawal', other)
      assert.deepEqual((await approvals(approval)).map(event => event.data.id), afterCancel.map(event => event.data.id))
      console.log('B10: 离线期间另一窗口取消审批；重连清除旧请求，没有增加决定记录。')
    }

    if (process.env.KUN_REQUEST_TIMEOUT === '1') {
      const hidden = await session('Fixture hidden question')
      await send(hidden, 'KUN_FIXTURE_QUESTION')
      await waitForPending(hidden, 'question')
      const hiddenCall = await waitForQuestion(hidden, state => state.active.find(row => row.state === 'open'))
      const openHidden = queue.getByRole('button', { name: /Fixture hidden question.*↗/ })
      await openHidden.click()
      const nativePanel = page.locator(`[data-question-key="question:${hidden}:${hiddenCall.callId}"]`)
      await nativePanel.getByRole('button', { name: 'Close the panel — reopen it from the tool call', exact: true }).click()
      await nativePanel.waitFor({ state: 'hidden' })
      assert.equal(await pending(hidden, 'question'), true, 'The native panel Hide control must leave the Host question open')
      await page.getByRole('button', { name: /^Kun$/ }).first().click()
      await queue.getByText('See the original session for request details.', { exact: true }).waitFor()
      await queue.locator('.kun-request-item').filter({ hasText: 'Fixture hidden question' })
        .getByText(/^(Last known status · Answer needed|Request status unconfirmed)$/).waitFor()
      assert.equal(await queue.getByRole('button', { name: 'Submit answer', exact: true }).count(), 0)
      assert.equal(await queue.getByRole('button', { name: 'Defer', exact: true }).count(), 0)
      assert.equal(await inboxButton(page).locator('.kun-pending').count(), 0)
      await queue.scrollIntoViewIfNeeded()
      await extraEvidence('passive-review')
      await openHidden.click()
      await page.locator('[data-tool="ask_user_question"]').getByRole('button', { name: 'Answer', exact: true }).click()
      await nativePanel.getByRole('radio', { name: /Official fixture only/ }).click()
      await nativePanel.getByRole('button', { name: 'Submit', exact: true }).click()
      const fromOriginal = await waitForQuestion(hidden, state => state.settled.find(row => row.callId === hiddenCall.callId))
      assert.deepEqual(fromOriginal.answers, [{ id: 'fixture-question', selected: ['Official fixture only'] }])
      await page.getByRole('button', { name: /^Kun$/ }).first().click()
      await queue.waitFor({ state: 'hidden' })
      console.log('Kun had no local answer card after the native panel was hidden; its link reopened the original tool call and only the native panel answered')

      const verifyStatus = async count => {
        if (process.env.KUN_REQUEST_STATUS!=='1') return
        const prior=(await journal(snapshot.active)).filter(event=>event.type==='tool/call' && event.data.name==='kun_status').length
        await sendKun('KUN_FIXTURE_CHECK_STATUS_'+count)
        const history=await journal(snapshot.active)
        const calls=history.filter(event=>event.type==='tool/call' && event.data.name==='kun_status')
        assert.equal(calls.length,prior+1)
        const response=history.find(event=>event.type==='tool/result' && event.data.message.toolCallId===calls.at(-1).data.callId)
        assert.ok(response)
        const data=JSON.parse(response.data.message.content.find(part=>part.type==='text').text)
        const row=data.items.find(item=>item.id===timed)
        assert.equal(row?.continuedQuestions,count)
        assert.equal(row.requests,0)
        assert.deepEqual(row.waiting,[])
        assert.equal(data.totals.continuedQuestions,count)
        console.log('S05: 原生计时问题可补答 '+count+'，该会话阻塞请求为 0。')
      }
      const timed = await session('Fixture timed question')
      await send(timed, 'KUN_FIXTURE_QUESTION_TIMED')
      await waitForPending(timed, 'question')
      const original = await waitForQuestion(timed, state => state.active.find(row => row.state === 'open'))
      await inboxButton(page).click()
      await openDetails('Fixture timed question')
      await inbox.getByRole('button', { name: 'Official fixture only', exact: true }).click()
      await inbox.getByRole('button', { name: 'Add to review', exact: true }).click()
      await inbox.getByRole('button', { name: 'Review selection (1)', exact: true }).click()
      await inbox.getByText('Request expired or changed').waitFor({ timeout: 25_000 })
      await waitForQuestion(timed, state => state.active.find(row => row.callId === original.callId && row.state === 'continued'))
      await inbox.getByRole('button', { name: 'Submit one by one' }).click()
      await inbox.getByRole('status', { name: 'Submission results' }).getByText('Request expired or changed').waitFor()
      assert.equal((await questionState(timed)).settled.some(row => row.callId === original.callId), false)
      await extraEvidence('timed-old-expired')
      await inbox.getByRole('button', { name: 'Close task inbox' }).click()
      await verifyStatus(1)
      await queue.getByRole('button', { name: 'Include synthetic mirror', exact: true }).click()
      await queue.scrollIntoViewIfNeeded()
      await extraEvidence('timed-fresh-reply')
      const submit = queue.getByRole('button', { name: 'Submit answer', exact: true })
      if (process.env.KUN_REQUEST_EXTRA_EVIDENCE) {
        // Fail before the Host receives this RPC. Never retry an unknown outcome.
        await page.route('**/api/userQuestions/answer', route => route.abort('failed'), { times: 1 })
        await submit.click()
        await page.getByText('Submission failed. Check the original session.', { exact: true }).first().waitFor()
        assert.equal((await questionState(timed)).settled.some(row => row.callId === original.callId), false)
        assert.ok(await submit.isEnabled())
        await extraEvidence('answer-failed')
        await holdDuring(page, 'userQuestions/answer', () => submit.click(), async () => {
          await queue.getByText('Submitting…', { exact: true }).waitFor()
          assert.ok(await submit.isDisabled())
          assert.ok(await queue.getByRole('button', { name: 'Include synthetic mirror', exact: true }).isDisabled())
          await submit.evaluate(button => button.click())
          assert.equal((await questionState(timed)).settled.some(row => row.callId === original.callId), false)
          const defer = queue.getByRole('button', { name: 'Defer', exact: true })
          assert.ok(await defer.isDisabled(), 'a submitting request must not be deferred')
          assert.equal(await page.getByText('Submission failed. Check the original session.', { exact: true }).count(), 0)
          await defer.evaluate(button => button.click())
          assert.ok(await submit.isVisible())
          await extraEvidence('submitting')
          console.log('B09: 暂留一次原生回答请求，提交与选项同时禁用，再点未增加请求，Host 此时尚无新答复。')
        })
      } else await submit.click()
      const recorded = await waitForQuestion(timed, state => state.settled.find(row => row.callId === original.callId))
      assert.deepEqual(recorded.answers, [{ id: 'fixture-question', selected: ['Include synthetic mirror'] }])
      const replies = (await journal(timed)).filter(event => event.type === 'user/message' &&
        event.data.source.kind === 'user-question-reply' && event.data.source.callId === original.callId)
      assert.equal(replies.length, 1)
      await queue.waitFor({ state: 'hidden' })
      await verifyStatus(0)
      console.log('native question timeout retired the old waterfall ticket; a fresh late reply settled the same call once')
    }
  }
} catch (error) {
  console.error(redactTestOutput(error.stack ?? error))
  process.exitCode = 1
} finally {
  await cleanup()
  await browser.close()
}
