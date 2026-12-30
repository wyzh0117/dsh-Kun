import { encodeSessionReferenceUri, SESSION_REFERENCE_SCHEME } from '@deepseek-ai/dsh-session-reference/grammar'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

// Only occurrences of the final recipient's canonical DSH URI are self-references.
// A separately pinned Kun reply is material, and never participates in this scan.
export function selfRanges(text:string, id:string) {
  if (!text.includes('dsh-session:')) return []
  const uri=encodeSessionReferenceUri(id as SessionId)
  const matches=text.matchAll(/@\[(?:\\.|[^\\\]])*\]\((dsh-session:[^\s)]*)\)|(dsh-session:[A-Za-z0-9_-]+)/gu)
  return [...matches].filter(m=>(m[1] ?? m[2])===uri)
    .map(m=>({start:m.index,end:m.index + m[0].length}))
}

// Kun stores short activity and history labels before the Host resolves
// mentions. Render labels before truncation. Older labels may already end
// midway through a URI. Never apply this transform to the original content.
export function readableTitle(text:string) {
  if (!text.includes(SESSION_REFERENCE_SCHEME) && !text.includes('@[')) return text
  return text.replace(/@\[([^\\\]]*(?:\\.[^\\\]]*)*)\]\((dsh-session:[A-Za-z0-9_-]+(?:\)|$)|[a-z:-]*$)|dsh-session:[A-Za-z0-9_-]+/gu,
    (match,label?:string,uri?:string) => {
      if (uri !== undefined && !uri.startsWith(SESSION_REFERENCE_SCHEME) && !SESSION_REFERENCE_SCHEME.startsWith(uri)) return match
      return label ? '@'+label.replace(/\\(.)/gu,'$1') : '会话引用'
    })
}
