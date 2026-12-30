import { accessSync, constants, lstatSync } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { Project, Task } from '../shared/protocol.js'
import { closed } from '../shared/protocol.js'
import { accessibleDirectory } from './workspace-access.js'

export function within(root: string, path: string) {
  const absolute = resolve(root, path)
  const rel = relative(root, absolute)
  return rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) ? absolute : undefined
}

// Bound to both the recorded workspace and the original event. Never accept a path alone.
export async function openInProject(root: string, path: string) {
  const absolute = within(root, path)
  if (!absolute || path.split(sep).includes('..') || await realpath(absolute) !== absolute)
    throw new Error('文件不在原项目中或经过符号链接。')
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat()
    const existing = await stat(absolute)
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== existing.ino || opened.dev !== existing.dev || await realpath(absolute) !== absolute)
      throw new Error('文件已改变，请重新核对原件。')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

type Roots=Pick<Project,'path'|'paths'>
export const rootsOf=(project:Roots)=>project.paths ?? [project.path]

export function requireDirectory(project:Roots|undefined,cwd?:string) {
  if (!project || !cwd || !isAbsolute(cwd) || !rootsOf(project).some(root=>root===cwd || within(root,cwd)) ||
      !accessibleDirectory(cwd)) throw new Error('指定目录未获授权、已移除或无法访问。请核对项目目录或明确指定其他来源。')
  return cwd
}

// Absolute native events can name a sibling resource. A relative event must
// use the directory at that event, never today's first resource.
export function fileRoot(project:Roots,path:string,cwd?:string) {
  if (path.split(sep).includes('..')) throw new Error('文件路径可能越出原目录，不能经过上级目录。')
  const root=isAbsolute(path) ? rootsOf(project).filter(p=>within(p,path)).sort((a,b)=>b.length-a.length)[0] :
    cwd ?? (project.paths ? undefined : project.path)
  if (!root || !within(root,path)) throw new Error('无法核对文件来源目录，请指定获准目录和文件路径。')
  return requireDirectory(project,root)
}

// Examine only the requested components, starting at the trusted directory.
// Never probe past a link. A future output may have a missing parent.
export function inspectPath(root:string,path:string) {
  const target=within(root,path)
  if (!target || path.split(sep).includes('..')) throw new Error('文件路径越出指定目录。')
  let part=root
  for (const name of relative(root,target).split(sep)) {
    part=join(part,name)
    const stat=lstatSync(part,{throwIfNoEntry:false,bigint:true})
    if (!stat) return
    if (stat.isSymbolicLink() || (part===target ? !stat.isFile() || stat.nlink!==1n : !stat.isDirectory()))
      throw new Error('文件路径经过链接、不是普通文件或已失效。')
    if (part===target) return stat
  }
}

export function readableSource(root:string,path:string) {
  const file=inspectPath(root,path)
  if (file) accessSync(resolve(root,path),constants.R_OK)
  return !!file
}

export function writeTargets(project:Roots|undefined,cwd:string|undefined,files:readonly string[]) {
  if (!files.length) return []
  const root=requireDirectory(project,cwd)
  const targets=new Set<string>()
  for (const path of files) {
    if (typeof path!=='string' || isAbsolute(path) || path.split(sep).includes('..') || /[\x00-\x1f]/u.test(path))
      throw new Error('写入目标须使用目录内相对文件路径。')
    const target=within(root,path)
    if (!target) throw new Error('写入目标不在工作目录内。')
    const file=inspectPath(root,path)
    if (file) targets.add('inode:'+file.dev+':'+file.ino)
    targets.add(target)
  }
  return [...targets]
}

export function writesInFlight(tasks:Task[],targets:string[],except?:string) {
  return targets.length>0 && tasks.some(t=>t.id!==except && !closed(t) && t.writeFiles?.some(f=>targets.includes(f)))
}
