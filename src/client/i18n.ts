import first from './errors-a.js'
import second from './errors-b.js'
import main from './words-main.js'
import client from './words-client.js'
import inbox from './words-inbox.js'
import workflow from './words-workflow.js'
import host from './words-host.js'

// One DSH client per renderer. Read the live service even in event handlers
// and slot labels evaluated outside React. Standalone component tests use zh.
interface Locale {
  getSnapshot(): { active: string }
}
let service: Locale | undefined
export function connectLocale(locale: Locale) {
  service = locale
  return () => { if (service === locale) service = undefined }
}
export function localeTag() {
  return /^zh(?:-|$)/i.test(service?.getSnapshot().active ?? 'zh') ? 'zh-CN' : 'en-US'
}
export const dictionaries = [first, second, host, workflow, inbox, client, main]
const english: Record<string,string> = Object.assign(Object.create(null), ...dictionaries)
export function t(key: string, ...args: unknown[]): string {
  const template = localeTag() === 'zh-CN' ? key : english[key] ?? key
  return template.replace(/\{(\d+)\}/g, (match, index) =>
    Number(index) < args.length ? String(args[Number(index)]) : match)
}

// Only for system diagnostics. Never pass chat text, user names or file contents.
// Match the literal parts in order, without building a regex from dynamic values.
const messages = Object.keys(english).filter(k => k.includes('{0}') && /[\u3400-\u9fff]/.test(k))
  .map(key => ({key, parts:key.split(/\{\d+\}/)}))
  .filter(({parts}) => parts[0].length >= 1 && parts.slice(1,-1).every(Boolean))
  .sort((a,b) => b.parts[0].length - a.parts[0].length)
export function uiMessage(message: string): string {
  if (!message || localeTag() === 'zh-CN') return message
  if (english[message]) return english[message]
  for (const {key,parts} of messages) {
    if (!message.startsWith(parts[0]) || !message.endsWith(parts.at(-1)!)) continue
    const values = []
    let start = parts[0].length
    for (let i=1; i<parts.length; i++) {
      const end = i===parts.length-1 ? message.length-parts[i].length : message.indexOf(parts[i],start)
      if (end < start) break
      values.push(message.slice(start,end))
      start = end + parts[i].length
    }
    if (values.length === parts.length-1) return t(key,...values)
  }
  return message
}
