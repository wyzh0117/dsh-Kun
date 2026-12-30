import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PendingApproval } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { PendingQuestion, QuestionAnswer } from '@deepseek-ai/dsh-client-ui-user-questions/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { queueOrder, queuePriority, requestKind, requestRevision, respond, type RequestTicket } from '../src/requests/model.js'

const sessionId = 'fixture-session' as SessionId

test('retains arrival and chosen order while requests are replaced or cleared', () => {
  assert.deepEqual(queueOrder([2, 1, 3], [1, 2, 3, 4]), [2, 1, 3, 4])
  assert.deepEqual(queueOrder([2, 1, 3, 4], [1, 3, 4, 5]), [1, 3, 4, 5])
  assert.deepEqual(queueOrder([1], []), [])
})

test('rejects an old connection, source binding or request before granting, including a click during settlement', async () => {
  let sent = 0
  let release!: () => void
  let generation = {}
  let binding = {}
  const flight = new Promise<void>(resolve => { release = resolve })
  const approval = {
    sessionId, key: 'native-key', toolName: 'bash', kind: 'approval', reason: 'Scope of this request',
    answerable: true, answer: async () => { sent += 1; await flight },
  } as unknown as PendingApproval
  let active = approval
  const current = {
    generation: () => generation, binding: () => binding, request: () => active, canReply: () => true,
  }
  const create = (): RequestTicket => ({
    request: approval, sessionId, generation, binding, channel: 'waterfall', revision: requestRevision(approval),
  })
  const allow = { approval: 'allowed-once' } as const
  const previous = create()
  generation = {}
  assert.equal(await respond(previous, allow, current), 'expired')
  const oldBinding = create()
  binding = {}
  assert.equal(await respond(oldBinding, allow, current), 'expired')
  const replaced = create()
  active = { ...approval } as PendingApproval
  assert.equal(await respond(replaced, allow, current), 'expired')
  assert.equal(sent, 0)
  active = approval
  const live = create()
  const first = respond(live, allow, current)
  assert.equal(await respond(create(), allow, current), 'checking')
  assert.equal(sent, 1)
  release()
  assert.equal(await first, 'checking')
  assert.equal(await respond(live, allow, current), 'checking')
  assert.equal(await respond(create(), allow, current), 'checking')
  assert.equal(sent, 1)
})

test('submits exact question labels and rejects stale channels, forged choices and lost RPC authorization', async () => {
  let channel: 'none' | 'waterfall' | 'rpc' = 'waterfall'
  let allowed = false
  const generation = {}
  const binding = {}
  const captured: QuestionAnswer[] = []
  const question = {
    sessionId, key: 'question', kind: 'plan-review',
    questions: [{ id: 'plan', question: 'Proceed?', detail: '# Fixture',
      options: [{ label: 'Proceed exactly once' }], intent: { kind: 'plan-review', approve: 'Proceed exactly once' } }],
    snapshot: () => ({ channel, closed: false }),
    answer: async (answer: QuestionAnswer) => { captured.push(answer) },
  } as unknown as PendingQuestion
  const current = {
    generation: () => generation, binding: () => binding, request: () => question, canReply: () => allowed,
  }
  const create = (): RequestTicket => ({
    request: question, sessionId, generation, binding, channel, revision: requestRevision(question),
  })
  const old = create()
  const approve = { answers: [{ id: 'plan', selected: ['Proceed exactly once'] }] }
  channel = 'none'
  assert.equal(await respond(old, approve, current), 'expired')
  channel = 'rpc'
  assert.equal(await respond(create(), approve, current), 'unavailable')
  allowed = true
  assert.equal(await respond(create(), { answers: [{ id: 'plan', selected: ['yes'] }] }, current), 'failed')
  assert.deepEqual(captured, [])
  assert.equal(await respond(create(), approve, current), 'accepted')
  assert.deepEqual(captured, [approve])
})

test('permissions and plans outrank ordinary questions even after a within-kind reorder', () => {
  const question = (kind?: string) => requestKind({
    kind: 'question', questions: [{ intent: kind && { kind } }],
  } as unknown as PendingQuestion)
  const entries = [question(), question('plan-review'), question('approval'), question('approval'), question()]
    .map((kind, index) => ({ row: { kind }, deferred: index === 0, index }))
  const sorted = (order: number[]) => order.map(i => entries[i])
    .sort((a, b) => queuePriority(a) - queuePriority(b)).map(entry => entry.index)
  assert.deepEqual(sorted([0, 1, 2, 3, 4]), [2, 3, 1, 4, 0])
  assert.deepEqual(sorted([4, 0, 1, 3, 2]), [3, 2, 1, 4, 0])
})
