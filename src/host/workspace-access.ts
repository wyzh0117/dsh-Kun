import { accessSync, constants, realpathSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename } from 'node:path'

// DSH publishes registry changes but an OS permission change on the same
// directory may leave that registry untouched. Observe root attributes only.
// No file content, subdirectory traversal or independent polling interval.
export function accessibleDirectory(path:string) {
  try {
    if (realpathSync(path)!==path || !statSync(path).isDirectory()) return false
    accessSync(path,constants.R_OK|constants.X_OK)
    return true
  } catch { return false }
}

export class WorkspaceAccess {
  private readonly roots = new Map<string,{allowed:boolean;watcher?:FSWatcher}>()
  constructor(private readonly signal:AbortSignal,private readonly changed:()=>void) {
    signal.addEventListener('abort',()=>{
      for (const root of this.roots.values()) root.watcher?.close()
      this.roots.clear()
    },{once:true})
  }

  sync(paths:readonly string[]) {
    if (this.signal.aborted) return
    const current = new Set(paths)
    for (const [path,root] of this.roots) if (!current.has(path)) {
      root.watcher?.close()
      this.roots.delete(path)
    }
    for (const path of current) {
      if (!this.roots.has(path)) this.roots.set(path,{allowed:accessibleDirectory(path)})
      this.check(path)
    }
  }

  // Also check on the existing long-poll heartbeat on filesystems that
  // cannot watch a root, or when a parent rather than the root changed.
  recheck() {
    for (const path of this.roots.keys()) this.check(path)
  }

  private check(path:string) {
    const root=this.roots.get(path)
    if (!root || this.signal.aborted) return
    const allowed=accessibleDirectory(path)
    if (allowed!==root.allowed) {
      root.allowed=allowed
      this.changed()
    }
    if (root.watcher || !allowed) return
    try {
      const name=basename(path).normalize()
      const watcher=watch(path,{persistent:false,recursive:false},(_,file)=>{
        if (!file || file.normalize()===name) this.check(path)
      })
      root.watcher=watcher
      watcher.once('error',()=>{
        watcher.close()
        if (root.watcher===watcher) root.watcher=undefined
      })
    } catch { /* The next long-poll heartbeat revalidates the root. */ }
  }
}
