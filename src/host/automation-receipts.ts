import { createHash } from 'node:crypto'
import type { ScheduleCatalogEntry, ScheduleDeliveryRecord, ScheduleService } from '@deepseek-ai/dsh-schedule'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { AutomationBinding } from '../shared/protocol.js'
import { plain, trackNativeContext } from './history.js'

export const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

export function rule(task: ScheduleCatalogEntry): (string | number | number[])[] {
  switch (task.kind) {
    case 'after': return ['单次延迟', task.afterSeconds, task.scheduledAt]
    case 'at': return ['单次定时', task.scheduledAt]
    case 'every': return ['固定间隔（秒）', task.everySeconds]
    case 'daily': return ['每日', task.time, task.timeZone]
    case 'weekly': return ['每周（星期一为 1）', task.weekdays, task.time, task.timeZone]
    case 'cron': return ['Cron', task.expression, task.timeZone]
    case 'rrule': return ['重复规则', task.rrule]
  }
}

export const scheduleFingerprint = (task: ScheduleCatalogEntry) => fingerprint([task.target, task.prompt, rule(task)])

export async function deliveries(service: ScheduleService, task: ScheduleCatalogEntry, binding: AutomationBinding) {
  const records: ScheduleDeliveryRecord[] = []
  let before: ScheduleDeliveryRecord['messageId'] | undefined
  do {
    const page = await service.history({ id: task.id, limit: 100, before })
    if (!('records' in page)) throw Error('原生回执暂不可读，请稍后核对。')
    for (const record of page.records) {
      if (record.messageId === binding.baselineMessageId || Date.parse(record.deliveredAt) < binding.authorizedAt) return records
      records.push(record)
    }
    before = page.nextBefore
  } while (before)
  return records
}

export function knownReceipt(binding: AutomationBinding, record: ScheduleDeliveryRecord) {
  return record.targetSessionId === binding.sessionId && record.messageId !== binding.baselineMessageId &&
    record.prompt !== undefined && fingerprint(record.prompt) === binding.promptFingerprint &&
    Date.parse(record.deliveredAt) >= binding.authorizedAt && Date.parse(record.scheduledAt) >= binding.authorizedAt &&
    Date.parse(record.deliveredAt) >= Date.parse(record.scheduledAt)
}

// A manual run or external source writes a single-message receipt and
// leaves the native occurrence intact. A shifted recurring occurrence is only
// provable from the schedule producer's batch, including its queued copy.
function batchRows(message: UserMessage) {
  const line = message.content && plain(message).split('\n').find(part => part.startsWith('reminders_json: '))
  if (!line) return
  try {
    const rows = JSON.parse(line.slice('reminders_json: '.length))
    return Array.isArray(rows) ? rows : []
  } catch { return [] }
}

export function timedReceipts(binding: AutomationBinding, task: ScheduleCatalogEntry,
  history: readonly ScheduleDeliveryRecord[], events: readonly SessionEvent[] = []) {
  if (task.target.kind !== 'session' || task.target.sessionId !== binding.sessionId ||
    task.status === 'paused' || task.status !== 'ended' && task.scheduledAt <= binding.nextAt) return []
  const pending = new Map(history.map(record => [record.messageId, record]))
  const confirmed = new Set<string>()
  for (const event of events) {
    const messages = event.type === 'user/message' ? [event.data] :
      event.type === 'agent/inbox/spliced' ? event.data.inserted : []
    for (const message of messages) {
      const record = pending.get(message.id)
      if (!record || String(message.source.kind) !== 'schedule') continue
      if (batchRows(message)?.some(row => row?.schedule_id === task.id &&
        row.occurrence_at === record.scheduledAt && row.reminder_prompt === record.prompt)) confirmed.add(message.id)
    }
  }
  // Native history is newest first. Only the latest occurrence may launch.
  // Earlier rows need their own producer batch to count as missed skips.
  const records: ScheduleDeliveryRecord[] = []
  for (const record of history) {
    if (!knownReceipt(binding, record) || record.scheduledAt < binding.nextAt ||
      task.status !== 'ended' && record.scheduledAt >= task.scheduledAt) continue
    if (!records.length && record.scheduledAt === binding.nextAt ||
      task.kind !== 'after' && task.kind !== 'at' && confirmed.has(record.messageId)) records.push(record)
  }
  return records
}

// Only a final answer from the turn that actually consumed this reminder
// can supply input. A later answer in the same Session cannot substitute.
export function businessReply(events: readonly SessionEvent[], messageId: string) {
  let matched = false
  let shared = false
  let reply: { text: string; seq: number } | undefined
  const context = trackNativeContext()
  for (const event of events) {
    if (context(event)) continue
    if (event.type === 'turn/start') {
      matched = false
      shared = false
      reply = undefined
    }
    if (event.type === 'user/message') {
      const kind = String(event.data.source.kind)
      if (event.data.id === messageId && kind === 'schedule') {
        matched = true
        // A single native message may serve several schedules. A shared
        // answer cannot be assigned to one plan's business input.
        const rows = batchRows(event.data)
        if (rows && rows.length !== 1) shared = true
      } else shared = true
    }
    if (!matched) continue
    if (event.type === 'assistant/message' && !event.data.interrupted)
      reply = { text: plain(event.data.message), seq: event.seq }
    if (event.type === 'turn/end') {
      if (shared) throw Error('原生提醒与其他输入同轮，无法核实业务回复归属，未启动。')
      if (event.data.reason.kind !== 'completed' || !reply?.text.trim()) throw Error('原生提醒会话未返回有效业务结果，未启动。')
      return reply
    }
  }
}
