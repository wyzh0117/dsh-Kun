import { t as tr, uiMessage } from './i18n.js'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { MarkdownDelegateProvider, MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { fileAddressFor, pathPartsOf, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { Citation, FileRef } from '../shared/protocol.js'
import { call } from './api.js'

// Public Sidebar contract, supplied by the native file resource provider.
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightResourceParamsMap { file:{line?:number} }
}

export const MarkdownHost = createContext<Context | undefined>(undefined)

const labels = ():MarkdownLabels => ({
  code:{copyLabel:tr('复制代码'),copiedLabel:tr('已复制'),toolbarLabels:{codeLabel:tr('代码'),wrapLabel:tr('自动换行'),unwrapLabel:tr('取消自动换行')}},
  footnotes:tr('脚注'),
})

type Props = {
  id:string; text:string; close:()=>void; workspaceId?:string; citation?:Citation; files?:FileRef[]; file?:FileRef; original?:(path:string)=>boolean
}

// Keep diffs and non-Markdown files literal. A longer fence also preserves
// embedded Markdown examples verbatim in the host's native copy control.
function documentText(text:string,file?:FileRef) {
  if (!file || file.kind!=='changes' && /\.(?:md|markdown|mdx)$/iu.test(file.path)) return text
  const lang = file.kind==='changes' ? 'diff' : /\.([a-z0-9]+)$/iu.exec(file.path)?.[1] ?? 'text'
  const fence = '~'.repeat(Math.max(3,...Array.from(text.matchAll(/^~+/gmu),m=>m[0].length+1)))
  return fence+lang+'\n'+text+'\n'+fence
}

export function SourceMarkdown({id,text,close,workspaceId,citation,files,file,original}:Props) {
  const ctx=useContext(MarkdownHost)
  const [error,fail]=useState('')
  const pending=useRef<AbortController | null>(null)
  useEffect(()=>()=>pending.current?.abort(),[id,text])
  function openFile(path:string,options?:{line?:number}) {
    if (original?.(path)) return
    if (!ctx) { fail(tr('宿主文件入口不可用，请在原会话中查看。')); return }
    pending.current?.abort()
    const request = pending.current = new AbortController()
    fail('')
    const cwd=file?.root ?? ctx.sessions.binding(id as SessionId)?.session.workingDirectory()
    const base=file && file.kind!=='changes' ? resolveWorkspacePath(cwd,pathPartsOf(file.path).directory) : cwd
    // A reply may predate a native workspace move. Resolve its relative
    // links on the host at the cited event, not against today's header.
    const resolved=file ? resolveWorkspacePath(base,path) : path
    void call<string>('reference-file',{id,workspaceId,citation,path:resolved},request.signal).then(absolute=>{
      if (request.signal.aborted) return
      const address=fileAddressFor(id,undefined,absolute)
      if (options?.line) ctx.sidebarRight.openResource(address,{params:{line:options.line}})
      else ctx.sidebarRight.openResource(address)
      close()
    }).catch(e=>{ if (!request.signal.aborted) fail(e instanceof Error ? e.message : String(e)) })
  }
  const mentions = files && {resolve:(value:string)=>{
    const matches=files.filter(f=>f.path===value || pathPartsOf(f.path).name===value)
    if (matches.length!==1) return
    const {path}=matches[0]
    return {label:pathPartsOf(path).name,title:path,open:()=>openFile(path)}
  }}
  return <div className="kun-text">
    <MarkdownDelegateProvider openFile={openFile}>
      <MarkdownText text={documentText(text,file)} labels={labels()} fileMentions={mentions}/>
    </MarkdownDelegateProvider>
    {error && <div role="alert">{uiMessage(error)}</div>}
  </div>
}
