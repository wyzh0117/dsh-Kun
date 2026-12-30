import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpath } from 'node:fs/promises'
import type { Directory } from '../shared/protocol.js'
import { rootsOf } from './files.js'
import type { Catalog } from './directory.js'

const git=promisify(execFile)

// Share only long-term conventions, and only on an explicit project lookup.
// A sibling name, remote URL or arbitrary .git pointer is not proof. Ask Git
// to enumerate its own worktrees from both ends; never walk project files.
async function worktrees(root:string,signal:AbortSignal) {
  try {
    const {stdout}=await git('git',['-C',root,'worktree','list','--porcelain','-z'],{
      timeout:5000,signal,encoding:'utf8',maxBuffer:1024*1024,
      env:{PATH:process.env.PATH,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',
        GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'},
    })
    const roots=stdout.split('\0\0').flatMap(record=>{
      const [line,...attributes]=record.split('\0')
      return line.startsWith('worktree ') && !attributes.some(a=>a==='bare'||a.startsWith('prunable')) ?
        [line.slice('worktree '.length)]:[]
    })
    if (roots.includes(root) && await realpath(root)===root) return new Set(roots)
  } catch {signal.throwIfAborted()}
  return new Set<string>()
}

export async function sharedMemoryProjects(catalog:Catalog,directory:Directory,workspaceId:string) {
  const project=directory.workspaces.find(w=>w.id===workspaceId)
  if (!project) throw new Error('无法读取这个项目的记忆。')
  // A directory may be listed by multiple Workspace IDs. Equality alone is
  // not worktree evidence and must never make their project memories peers.
  const paths=rootsOf(project)
  const links=await Promise.all(paths.map(path=>worktrees(path,catalog.signal)))
  const candidates=directory.workspaces.filter(w=>w.id!==workspaceId)
  const matches=await Promise.all(candidates.map(async w=>{
    for (const peer of rootsOf(w)) {
      if (paths.includes(peer) || !links.some(group=>group.has(peer))) continue
      const reverse=await worktrees(peer,catalog.signal)
      const path=paths.find((root,i)=>links[i].has(peer) && reverse.has(root))
      if (path) return {path,peer}
    }
  }))
  const now=await catalog.list()
  const visible=(id:string,path:string)=>{
    const listed=now.workspaces.find(w=>w.id===id), current=catalog.currentWorkspace(id)
    return listed && current && rootsOf(listed).includes(path) && rootsOf(current).includes(path)
  }
  if (!paths.some(path=>visible(project.id,path))) throw new Error('项目已改变，未读取记忆。')
  return candidates.filter((w,i)=>{
    const match=matches[i]
    return match && visible(project.id,match.path) && visible(w.id,match.peer)
  }).map(w=>w.id)
}
