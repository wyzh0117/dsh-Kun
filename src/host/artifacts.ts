import { realpathSync, statSync } from 'node:fs'
import { fileRoot, openInProject, within } from './files.js'
import { storedArtifact } from './materials.js'
export { openInProject } from './files.js'
import { basename, relative, resolve } from 'node:path'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload'
import { workflowAccess } from './workflow-access.js'
import { workflowOutcome } from '../workflow/model.js'
import { closed, taskStatus } from '../shared/protocol.js'
import type { Directory, ActivityItem, FileRef, KunState, Project, ProjectItem, SessionRow, Target, Task } from '../shared/protocol.js'
import type { Catalog } from './directory.js'
import { filesIn, readEvents, workspaceSnapshot } from './history.js'

// Recover the actual location at a particular event, including a Host move
// between two deliveries in the same Session.
export function locationAt(startDirectory:string|undefined,events:readonly SessionEvent[],seq:number) {
  const moved=events.findLast(e=>e.seq<=seq && e.type==='workspace-root/change')
  if (moved?.type==='workspace-root/change') return {root:moved.data.cwd,remote:!!moved.data.host}
  return {root:startDirectory}
}

export async function itemsFor(catalog: Catalog, id: string): Promise<ProjectItem[]> {
  const workspace = catalog.owner(id)
  if (!workspace) throw new Error('原会话已归档或不可访问。')
  const target = { sessionId: id, workspaceId: workspace.id }
  await catalog.assertTarget(target)
  const items: ProjectItem[] = []
  const tools = new Map<string, string>()
  let turn = 0
  let location:Pick<FileRef,'root'|'remote'>={root:workspace.startDirectory}
  for (const e of await readEvents(catalog.ctx, id)) {
    if (e.type==='workspace-root/change') location={root:e.data.cwd,remote:!!e.data.host}
    if (e.type === 'turn/start') turn = e.data.turn
    if (!('turn' in e.data) && e.type !== 'tool/ptc-dispatch') continue
    for (const f of filesIn(e, tools, catalog.ctx, id)) {
      items.push({ ...location,...f, turn: 'turn' in e.data ? e.data.turn : turn, sessionId: id, workspaceId:workspace.id, recordedAt:e.time, title: basename(f.path) || '此轮变更已失效' })
    }
  }
  await catalog.assertTarget(target)
  return items
}

type CurrentTurn = { seq: number; turn: number; tools: Map<string, string> }

function fileVersion(root: string, ref: FileRef, time: number) {
  if (ref.kind !== 'files') return
  const absolute = within(root, ref.path)
  if (!absolute) return
  try {
    if (realpathSync(absolute) !== absolute) return
    const file = statSync(absolute, {bigint:true})
    if (!file.isFile() || file.nlink !== 1n || Number(file.ctimeNs / 1_000_000n) > time) return
    return {
      changedAt:Number(file.ctimeNs / 1_000_000n),
      version:JSON.stringify([absolute, String(file.dev), String(file.ino), String(file.ctimeNs), String(file.mtimeNs), String(file.size)]),
    }
  } catch { /* Keep the original event link even if the file is gone. */ }
}

// Reconstruct verification on recovery from the original event times, never
// from an arbitrary current workspace listing or an assistant's file names.
export function checkedFiles(root: string, refs: FileRef[], events: readonly SessionEvent[], includeTimes = false, project?:Project) {
  const times = new Map<number,number>(events.map(event => [event.seq, event.time]))
  const paths = new Map<string,number>()
  const versions = new Map<string,number>()
  for (const [index, ref] of refs.entries()) {
    if (ref.kind !== 'files') continue
    const time = times.get(ref.seq)
    if (time === undefined) continue
    if (ref.remote || ref.unavailable) continue
    let source=root
    try {
      if (project) source=fileRoot(project,ref.path,ref.root??root)
      else if (ref.root && resolve(ref.root,ref.path)!==resolve(root,ref.path)) continue
    } catch { continue }
    const version = fileVersion(source, ref, time)
    if (!version) continue
    // A sibling directory can supply a generic delivery, but never a
    // relative filename required in the specified working directory.
    const absolute=resolve(source,ref.path)
    const path = within(root,absolute) ? relative(root,absolute) : absolute
    paths.set(path,index)
    if (includeTimes) versions.set(path, version.changedAt)
  }
  return { filesChecked:[...paths.keys()], fileIndexes:[...paths.values()], ...(includeTimes && {fileTimes:[...versions.values()]}) }
}

const sourceKey = (item: ActivityItem) => JSON.stringify([item.workspaceId, item.sessionId])

export function clearActivity(state: KunState, directory: Directory) {
  const access = workflowAccess(state, directory)
  const owners = new Map(directory.sessions.map(row => [row.id, row.workspaceId]))
  const through = state.activityThrough ??= {}
  for (const item of state.activityItems ?? []) {
    if (!item.ended || owners.get(item.sessionId) !== item.workspaceId || !access.workspace(item.workspaceId)) continue
    item.cleared = true
    const key = sourceKey(item)
    through[key] = Math.max(through[key] ?? -1, item.seq)
  }

  const done = new Set<string>()
  for (const run of state.flows.runs) {
    // A graph can include nodes from other projects, including nested branches.
    if (!access.workflowIds.has(run.workflowId)) continue
    const workflow = run.workflow ?? state.flows.workflows.find(w => w.id === run.workflowId)
    if (!workflow) continue
    const outcome = workflowOutcome(workflow, run)
    if (outcome === 'passed' || (outcome === 'attention' && !run.retries?.length &&
        run.attempts.every(a => a.superseded || ['failed','cancelled','passed'].includes(a.status)))) {
      run.clearedAttempts = run.attempts.length
      done.add(run.workflowId)
    }
  }
  for (const task of state.tasks) {
    if (task.kind === 'chat' || !access.readableTasks.has(task.id) || !closed(task)) continue
    if (task.workflowId && !done.has(task.workflowId)) continue
    if (taskStatus(task, state) !== '待核对') task.cleared = true
  }
}

export class Activity {
  private readonly turns = new Map<string, CurrentTurn>()
  constructor(private readonly catalog: Catalog) {}

  observe(id: string, event: SessionEvent, recovering = false) {
    const { ctx, db } = this.catalog
    if (event.type === 'turn/start') {
      const known = this.turns.get(id)
      if (!known || event.seq > known.seq) this.turns.set(id, {seq:event.seq, turn:event.data.turn, tools:new Map()})
    }
    if (event.type === 'turn/end') {
      const known = this.turns.get(id)
      if (known?.turn === event.data.turn && event.seq > known.seq) this.turns.delete(id)
      this.endTurn(id, event.data.turn)
      return
    }
    if (!['tool/call', 'tool/result', 'tool/ptc-dispatch', 'deliverables/presented', 'workspace/changes'].includes(event.type)) return
    const cursor = this.turns.get(id)
    if (event.type === 'tool/call' && (!cursor || event.seq <= cursor.seq || event.data.turn !== cursor.turn)) return
    const turn = 'turn' in event.data ? event.data.turn : cursor?.turn
    if (turn === undefined) return
    // Exact source sequence preserves old links across resets and replay. Date
    // is context for the row and checking the file, never a replay watermark.
    const refs = filesIn(event, cursor?.tools ?? new Map(), ctx, id).filter(f => f.path)
    if (!refs.length) return
    const owner = this.catalog.owner(id)
    if (!owner) return
    const rows = refs.map<ActivityItem>(ref => {
      let root:string|undefined
      if (!owner.remote) try { root=fileRoot(owner,ref.path,ref.root??owner.cwd) }
      catch { /* A missing or withdrawn path is still a historical event. */ }
      return {
      root,
      ...ref, sessionId:id, workspaceId:owner.id, turn, recordedAt:event.time, title:basename(ref.path),
      ...(cursor?.turn !== turn && event.type === 'workspace/changes' && {ended:true}),
      ...(!recovering && root && {version:fileVersion(root, ref, event.time)?.version}),
      }
    })
    db.change(state => {
      const items = state.activityItems ??= []
      for (const item of rows) {
        if (item.seq <= (state.activityThrough?.[sourceKey(item)] ?? -1)) continue
        if (items.some(f => f.sessionId === id && f.workspaceId === item.workspaceId && f.seq === item.seq &&
            f.kind === item.kind && f.path === item.path && f.index === item.index)) continue
        // A write and present can name the same file, including with relative
        // and absolute paths. Only fold them if the original version matches.
        if (item.version && items.some(f => !f.cleared && f.sessionId === id && f.workspaceId === item.workspaceId &&
            f.turn === item.turn && f.version === item.version)) item.cleared = true
        items.push(item)
      }
    })
  }

  private endTurn(id: string, turn: number) {
    const { db } = this.catalog
    if (!db.read().activityItems?.some(f => f.sessionId === id && f.turn === turn && !f.ended)) return
    db.change(state => {
      for (const file of state.activityItems ?? []) {
        if (file.sessionId === id && file.turn === turn) file.ended = true
      }
    })
  }

  async recover(running: readonly SessionRow[]) {
    const active = new Set(running.map(row => row.id))
    const unfinished = this.catalog.db.read().activityItems?.filter(f => !f.ended && !f.cleared) ?? []
    const ids = new Set([...active, ...unfinished.map(f => f.sessionId)])
    for (const id of ids) {
      if (!this.catalog.owner(id)) continue
      try {
        const events = await readEvents(this.catalog.ctx, id)
        this.catalog.signal.throwIfAborted()
        for (const file of unfinished.filter(f => f.sessionId === id)) {
          if (events.some(e => e.type === 'turn/end' && e.data.turn === file.turn)) this.endTurn(id, file.turn)
        }
        if (active.has(id)) {
          const start = events.findLastIndex(e => e.type === 'turn/start')
          if (start >= 0) for (const event of events.slice(start)) this.observe(id, event, true)
        }
      } catch { /* Disconnected sources stay open until settlement is known. */ }
    }
  }
}

export async function artifact(catalog: Catalog, id: string, ref: FileRef, destination?: Task, stillNeeded?: () => boolean):Promise<{receiptId?:FileUploadReceiptId;text?:string}> {
  const { ctx, signal } = catalog
  if (ref?.kind==='files' && (ref.digest || ref.unavailable))
    return storedArtifact(catalog,id,ref,destination,stillNeeded)
  const workspace = catalog.owner(id)
  const original = workspace && ref && (await itemsFor(catalog,id)).find(item =>
    item.seq === ref.seq && item.kind === ref.kind && item.path === ref.path && item.index === ref.index)
  if (!workspace || !original) throw new Error('原始记录已失效，请回原会话核对。')
  const assertOriginal = () => catalog.assertTarget({sessionId:id,workspaceId:workspace.id})
  if (ref.kind === 'changes') {
    if (destination && workspaceSnapshot(original)) throw new Error('工作区快照可能包含其他任务的变更，请在原项目核对。')
    if (ref.index !== undefined) {
      const diff = await ctx.get('workspaceChanges')?.diff(id as SessionId, ref.seq, ref.index, signal)
      if (diff?.kind === 'text' && diff.path === ref.path) {
        await assertOriginal()
        return { text: diff.hunks.map(h => '@@ -' + h.oldStart + ',' + h.oldLines + ' +' + h.newStart + ',' + h.newLines + ' @@\n' + h.lines.join('\n')).join('\n') || '本次没有文本差异。' }
      }
    }
    const event = (await readEvents(ctx, id)).find(e => e.seq === ref.seq)
    const meta = (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch') && event.data.meta
    if (meta && typeof meta === 'object' && !Array.isArray(meta) && Array.isArray(meta.diffs) && meta.diffs.length) {
      const hunks=meta.diffs.filter(h=>h && typeof h==='object' && !Array.isArray(h) && h.path===original.path)
      if (hunks.length) {
        await assertOriginal()
        return { text: JSON.stringify(hunks, null, 2) }
      }
    }
    throw new Error('宿主没有保留可查看的历史差异。请打开原会话查看该次工具操作。')
  }
  if (original.remote) throw new Error('不能在本机读取远程执行文件。')
  const root=fileRoot(workspace,original.path,original.root)
  const file = await openInProject(root, ref.path).catch(() => {
    throw new Error('原文件已移动、越出工作区或不可读。请在原会话核对。')
  })
  // DSH commits the upload at EOF. Check both ends together after all
  // asynchronous role, workspace and file reads, before allowing that EOF.
  function checkNow() {
    signal?.throwIfAborted()
    const owner=catalog.owner(id,'current')
    if (!owner || owner.id!==workspace!.id || fileRoot(owner,original!.path,original!.root)!==root)
      throw new Error('原会话已归档或项目已改变。')
    if (!destination) return
    if (destination.kind==='chat') {
      if (destination.sessionId!==catalog.db.read().active ||
          destination.workspaceId && !catalog.currentWorkspace(destination.workspaceId))
        throw new Error('当前对话已变化或项目已不可用。')
    } else if (catalog.owner(destination.sessionId,'current')?.id!==destination.workspaceId)
      throw new Error('接收会话已归档或项目已改变。')
    if (stillNeeded && !stillNeeded()) throw new Error('工作流已暂停或本次转交已失效。')
  }
  let ready=false
  try {
    // DSH present points to a live path, not an immutable copy. A later
    // overwrite (including a replacement with a restored mtime) invalidates it.
    const initial = await file.stat()
    const verify = async () => {
      const current = await file.stat()
      if (Math.floor(Math.max(current.mtimeMs, current.ctimeMs)) > original.recordedAt ||
        current.ctimeMs !== initial.ctimeMs || current.mtimeMs !== initial.mtimeMs || current.size !== initial.size)
        throw new Error('原文件在记录后已改变。请在原会话确认最新版本。')
    }
    await verify()
    if (destination) {
      const validate = async () => {
        await catalog.assertTarget({ sessionId: id, workspaceId: workspace.id })
        if (destination.kind === 'chat') {
          if (destination.workspaceId && !await catalog.accessible(destination.workspaceId))
            throw new Error('当前项目已不可用。')
        } else await catalog.assertTarget(destination as Target)
        await verify()
        checkNow()
      }
      await validate()
      // DSH commits the immutable file and issues its receipt only after EOF.
      // Reject the stream before EOF if the evidence changed during the copy.
      const checked = async function* () {
        yield* file.createReadStream({ autoClose: false })
        await validate()
      }
      const result = await ctx.fileUploads.uploadStream({
        sessionId: destination.sessionId as SessionId, signal, name: basename(ref.path), data: checked(),
      })
      ready=true
      return { receiptId: result.receiptId }
    }
    const bytes = Buffer.alloc(128 * 1024)
    const { bytesRead } = await file.read(bytes)
    await verify()
    await assertOriginal()
    ready=true
    const sample = bytes.subarray(0, bytesRead)
    if (sample.includes(0)) return { text: '二进制文件，请从原会话打开。' }
    const more = initial.size > bytesRead
    return { text: new TextDecoder().decode(sample, { stream: more }) + (more ? '\n… 仅预览前 128 KiB，请从原会话打开完整文件。' : '') }
  } finally {
    await file.close()
    if (ready) checkNow()
  }
}
