import { receiptFiles } from '../shared/receipts.js'
import { createHash, randomUUID } from 'node:crypto'
import { basename, isAbsolute, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload'
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { BlockedMaterial } from '../workflow/model.js'
import type { Catalog } from './directory.js'
import type { Directory, FileRef, Material, MaterialRecord, Project, Task, Target } from '../shared/protocol.js'
import { fileRoot, openInProject, readableSource, requireDirectory, rootsOf, within } from './files.js'
import { readEvents, requestId } from './history.js'
import { workflowAccess } from './workflow-access.js'

// DSH file attachments are immutable, content addressed and read with an
// integrity check at EOF. Only a server-side receipt confers access to one.
const digestOf = (ref:FileAttachmentRef|ImageAttachmentRef) => ref.attachmentId.replace(/^sha256:/,'')
const asFile = (digest:string,name:string,bytes:number):FileAttachmentRef => ({
  attachmentId:('sha256:'+digest) as FileAttachmentRef['attachmentId'], name, bytes,
})

async function* checkedStream(root:string,path:string,recordedAt?:number) {
  const fd=await openInProject(root,path)
  try {
    const start=await fd.stat({bigint:true})
    if (recordedAt!==undefined && Number(start.ctimeNs/1000000n)>recordedAt)
      throw new Error('交付后文件已改变，无法核实原件。')
    yield* fd.createReadStream({autoClose:false})
    const end=await fd.stat({bigint:true})
    if (start.ctimeNs!==end.ctimeNs || start.size!==end.size || end.nlink!==1n)
      throw new Error('文件读取期间有变化，未采用此版本。')
  } finally { await fd.close() }
}

export async function currentDigest(root:string,path:string,recordedAt?:number) {
  const digest=createHash('sha256')
  for await (const part of checkedStream(root,path,recordedAt)) digest.update(part)
  return digest.digest('hex')
}

function sourceRoot(catalog:Catalog,task:Task,ref:FileRef) {
  if (task.kind==='chat' && catalog.excluded.has(task.sessionId)) return catalog.neutral
  const project=catalog.owner(task.sessionId,'current')
  if (!project || project.id!==task.workspaceId) throw new Error('交付所属的项目或会话已不可访问。')
  if (ref.remote) throw new Error('不能在本机读取远程执行文件。')
  return fileRoot(project,ref.path,ref.root??project.cwd)
}

export async function retain(catalog:Catalog,task:Task,ref:FileRef,recordedAt:number):Promise<FileRef> {
  try {
    const root=sourceRoot(catalog,task,ref)
    const file=await catalog.ctx.attachments.saveFileStream({
      name:basename(ref.path),data:checkedStream(root,ref.path,recordedAt),signal:catalog.signal,
    })
    if (root!==sourceRoot(catalog,task,ref)) throw new Error('交付所属的项目已改变。')
    return {...ref,root,digest:digestOf(file),size:file.bytes,storedName:file.name}
  } catch {
    return {...ref,unavailable:'只保留了交付路径，原件无法验证。请核对原会话，未读取当前同名文件。'}
  }
}

function saved(ref:FileRef) {
  if (ref.kind!=='files' || !ref.digest || ref.size===undefined || !ref.storedName)
    throw new Error(ref.unavailable || '仅有原路径，没有可核对的交付原件。')
  return asFile(ref.digest,ref.storedName,ref.size)
}

const sameFile = (a:FileRef,b:FileRef) => a.kind===b.kind && a.seq===b.seq && a.path===b.path &&
  a.index===b.index && a.digest===b.digest && a.size===b.size && a.storedName===b.storedName

// Never accept a browser-supplied digest as a capability. Re-resolve the
// actual owner and all transitive project grants after the last awaited read.
async function checkOriginal(catalog:Catalog,source:Task,ref:FileRef) {
  if (source.kind!=='chat') await catalog.assertTarget(source as Target)
  const directory=await catalog.list()
  const state=catalog.db.read()
  const receipt=workflowAccess(state,directory).requireReceipt(source)
  if (!receiptFiles(receipt).some(f=>sameFile(f,ref)))
    throw new Error('交付文件的来源已变化，无法确认这份原件。')
  // DSH holds an immutable attachment. Losing the live directory prevents
  // new reads there, without rescinding a still-visible historical receipt.
  if (receipt.kind==='chat' ? !catalog.excluded.has(receipt.sessionId) : catalog.owner(receipt.sessionId,'current')?.id!==receipt.workspaceId)
    throw new Error('交付所属的项目或会话已不可访问。')
  return receipt
}

async function* verified(catalog:Catalog,file:FileAttachmentRef) {
  try { yield* catalog.ctx.attachments.readFileStream(file,catalog.signal) }
  catch { throw new Error('历史原件缺失或完整性校验失败，未用当前文件替代。') }
}

export async function downloadOriginal(catalog:Catalog,source:Task,ref:FileRef) {
  const file=saved(ref)
  await checkOriginal(catalog,source,ref)
  // Validate before returning HTTP success. The second pass streams bytes
  // with backpressure, and DSH re-verifies them at EOF.
  for await (const _ of verified(catalog,file)) { /* integrity check */ }
  await checkOriginal(catalog,source,ref)
  const stream=Readable.toWeb(Readable.from(verified(catalog,file),{objectMode:false}))
  return new Response(stream as ReadableStream<Uint8Array>,{headers:{
    'Content-Type':'application/octet-stream','Content-Length':String(file.bytes),
    'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.name),
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
  }})
}

export async function storedArtifact(catalog:Catalog,id:string,ref:FileRef,destination?:Task,
  stillNeeded?:()=>boolean,taskId?:string):Promise<{text?:string;receiptId?:FileUploadReceiptId}> {
  const file=saved(ref)
  const source=catalog.db.read().tasks.find(t=>t.sessionId===id && (!taskId || t.id===taskId) &&
    receiptFiles(t).some(f=>sameFile(f,ref)))
  if (!source) throw new Error('原件与交付记录不符。')
  await checkOriginal(catalog,source,ref)
  if (destination) {
    const send=async function*() {
      yield* verified(catalog,file)
      if (destination.kind!=='chat') await catalog.assertTarget(destination as Target)
      await checkOriginal(catalog,source,ref)
      if (destination.kind==='chat' ? catalog.db.read().active!==destination.sessionId :
          catalog.owner(destination.sessionId,'current')?.id!==destination.workspaceId)
        throw new Error('接收会话已不可访问。')
      if (stillNeeded && !stillNeeded()) throw new Error('本次交接已失效。')
    }
    const {receiptId}=await catalog.ctx.fileUploads.uploadStream({
      sessionId:destination.sessionId as SessionId,name:file.name,data:send(),signal:catalog.signal,
    })
    return {receiptId}
  }
  const bytes=Buffer.alloc(Math.min(file.bytes,128*1024))
  let used=0
  for await (const chunk of verified(catalog,file)) {
    if (used<bytes.length) used+=Buffer.from(chunk).copy(bytes,used)
  }
  await checkOriginal(catalog,source,ref)
  if (bytes.includes(0)) return {text:'二进制原件，可下载或另存。'}
  const more=file.bytes>used
  try {
    return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:more})+(more?'\n… 仅预览前 128 KiB，可下载完整原件。':'')}
  } catch {return {text:'二进制或非 UTF-8 原件，可下载或另存。'}}
}

type Origin = {file:FileAttachmentRef; image?:ImageAttachmentRef; at:number; root?:string}
type PathSource=Extract<Material,{workspaceId:string}>

function materialRoot(project:Project|undefined,source:PathSource,cwd?:string) {
  if (!project) throw new Error('材料所属项目已不可访问。')
  if (source.followPrimary && isAbsolute(source.path)) throw new Error('跟随主目录需要相对路径。')
  if (source.root || source.followPrimary) {
    const root=requireDirectory(project,source.followPrimary ? project.path : source.root)
    if (!within(root,source.path)) throw new Error('材料路径不在指定来源目录内。')
    fileRoot(project,source.path,root)
    return root
  }
  if (!isAbsolute(source.path) && !cwd && rootsOf(project).length!==1) {
    const matches=rootsOf(project).filter(root=>readableSource(root,source.path))
    if (matches.length!==1) throw new Error('材料来源有多个目录，请用 root 指定来源目录。')
    return matches[0]
  }
  return fileRoot(project,source.path,cwd ?? rootsOf(project)[0])
}

// Pin the location only. Bytes are read on first use, or at the requested
// latest-read boundary. An existing pin is never reinterpreted on reorder.
export function pinMaterials(sources:Material[],directory:Directory,workspaceId?:string|null,cwd?:string) {
  return sources.map(source=>{
    if (source.kind!=='path' && source.kind!=='latest' || source.root || source.followPrimary) return source
    const project=directory.workspaces.find(w=>w.id===source.workspaceId)
    return {...source,root:materialRoot(project,source,workspaceId===source.workspaceId ? cwd : undefined)}
  })
}

export class MaterialReadError extends Error {
  constructor(readonly source:BlockedMaterial,cause:unknown) {
    super('材料 ['+source.index+'] '+source.path+' · '+(cause instanceof Error ? cause.message : '来源无法读取。'))
  }
}

export class Materials {
  private readonly loading=new Map<string,Promise<Origin>>()
  constructor(private readonly catalog:Catalog) {}

  stage(chatId:string,receiptId:string):Material {
    const {ctx,db}=this.catalog
    const agent=ctx.agents.get(chatId as SessionId)
    if (!agent || db.read().active!==chatId) throw new Error('对话已改变，请重新选择附件。')
    const item=ctx.fileUploads.resolve(agent,receiptId as FileUploadReceiptId)
    if (!item || (item.type!=='file' && item.type!=='image')) throw new Error('请选择已上传到此对话的文件。')
    const taskId=randomUUID()
    const file={...item.attachment,name:item.attachment.name||'image'}
    db.change(s=>{(s.stagedMaterials??={})[taskId]={chatId,file,...(item.type==='image' && {image:item.attachment})}})
    return {kind:'upload',taskId,index:0,name:file.name}
  }

  private async access(source:Material,root?:string) {
    const {catalog}=this
    if (source.kind==='path'||source.kind==='latest') {
      if (!await catalog.accessible(source.workspaceId)) throw new Error('材料所属项目已不可访问。')
      if (root) {
        requireDirectory(catalog.currentWorkspace(source.workspaceId),root)
        // A path pin may outlive a rename, but never a substituted symlink or revoked access.
        if (source.kind==='path') readableSource(root,source.path)
      }
      return
    }
    if (!('taskId' in source)) throw new Error('材料来源无效。')
    const directory=await catalog.list()
    const state=catalog.db.read()
    if (source.kind==='upload' && source.index===0 && Object.hasOwn(state.stagedMaterials??{},source.taskId)) {
      const staged=state.stagedMaterials![source.taskId]
      if (state.chats.some(c=>c.id===staged.chatId)) return
    }
    const task=state.tasks.find(t=>t.id===source.taskId)
    const access=workflowAccess(state,directory)
    if (!task || !access.readableTasks.has(task.id) || task.citations?.some(c=>!access.canReadCitation(c)))
      throw new Error('材料所属任务或项目不可访问。')
    if (source.kind==='delivery') {
      const file=receiptFiles(task).find(f=>f.kind==='files' && f.path===source.path && f.seq===source.seq)
      if (!file) throw new Error('材料与交付原件不符。')
      await checkOriginal(catalog,task,file)
    }
    return task
  }

  private async read(source:Material,root?:string):Promise<Origin> {
    const task=await this.access(source,root)
    const {catalog}=this
    const at=Date.now()
    if (source.kind==='path' || source.kind==='latest') {
      if (!root) throw new Error('请核对材料来源目录。')
      const file=await catalog.ctx.attachments.saveFileStream({name:basename(source.path),
        data:checkedStream(root,source.path),signal:catalog.signal})
      await this.access(source,root)
      return {file,at,root}
    }
    if (source.kind==='delivery') {
      const ref=receiptFiles(task!).find(f=>f.kind==='files'&&f.path===source.path&&f.seq===source.seq)!
      return {file:saved(ref),at}
    }
    if (source.kind!=='upload' || !Number.isSafeInteger(source.index) || source.index<0)
      throw new Error('请指定上传版的实际附件编号。')
    if (!task) {
      const staged=catalog.db.read().stagedMaterials?.[source.taskId]
      if (!staged) throw new Error('上传版已不可访问。')
      return {file:staged.file as FileAttachmentRef,image:staged.image,at}
    }
    const event=(await readEvents(catalog.ctx,task.sessionId)).find(e=>e.type==='user/message' &&
      e.seq===task.messageSeq && requestId(e.data)===task.id)
    if (event?.type!=='user/message') throw new Error('未找到此委托的原始输入。')
    const part=event.data.content.filter(p=>p.type==='file'||p.type==='image')[source.index]
    if (!part) throw new Error('未找到指定的上传版附件。')
    if (part.type==='image') return {file:{...part.attachment,name:part.attachment.name||'image'},image:part.attachment,at}
    return {file:part.attachment,at}
  }

  // A path is pinned on first consumption within a ticket. Explicit latest
  // reads are per attempt. Different recipients share bytes, never grants.
  private async resolve(source:Material,task:Task):Promise<Origin> {
    if (source.kind!=='path' && source.kind!=='latest') return this.read(source)
    const project=this.catalog.currentWorkspace(source.workspaceId)
    const root=materialRoot(project,source,source.workspaceId===task.workspaceId ? task.cwd : undefined)
    if (source.kind==='latest') return this.read(source,root)
    const key=JSON.stringify([task.ticketId??task.id,source.workspaceId,source.kind,!!source.followPrimary,root,resolve(root,source.path)])
    await this.access(source,root)
    const record=this.catalog.db.read().materialVersions?.[key]
    if (record) return {file:asFile(record.digest,record.name,record.size),at:record.at,root}
    const pending=this.loading.get(key)
    if (pending) return pending
    const operation=this.read(source,root).then(value=>{
      this.catalog.db.change(s=>{(s.materialVersions??={})[key]=toRecord(source,value)})
      return value
    }).finally(()=>this.loading.delete(key))
    this.loading.set(key,operation)
    return operation
  }

  async attach(task:Task,sources:Material[],stillNeeded:()=>boolean):Promise<PromptContentPart[]> {
    const {catalog}=this
    const parts:PromptContentPart[]=[]
    const receipts:MaterialRecord[]=[]
    for (const [index,source] of sources.entries()) {
      if (!stillNeeded()) throw new Error('已暂停或撤销交接。')
      await catalog.assertTarget(task as Target)
      const value=await this.resolve(source,task).catch(error=>{
        if (source.kind!=='path' && source.kind!=='latest') throw error
        throw new MaterialReadError({index,workspaceId:source.workspaceId,path:source.path,
          root:source.followPrimary ? catalog.currentWorkspace(source.workspaceId)?.path : source.root},error)
      })
      const {file,image}=value
      const recheck=async()=>{
        await this.access(source,value.root)
        if (!stillNeeded() || catalog.owner(task.sessionId,'current')?.id!==task.workspaceId)
          throw new Error('接收者或交接范围已改变。')
      }
      const args={sessionId:task.sessionId as SessionId,name:file.name,signal:catalog.signal}
      if (image) {
        const {data}=await catalog.ctx.attachments.readImage(image,catalog.signal)
        const dataSource=async function*(){yield data;await recheck()}
        const {receiptId}=await catalog.ctx.fileUploads.uploadImageStream({...args,mediaType:image.mediaType,data:dataSource()})
        parts.push({type:'file',receiptId})
      } else {
        const data=async function*(){yield* verified(catalog,file);await recheck()}
        const {receiptId}=await catalog.ctx.fileUploads.uploadStream({...args,data:data()})
        parts.push({type:'file',receiptId})
      }
      receipts.push(toRecord(source,value))
    }
    task.materialRecords=receipts
    return parts
  }

  async verify(task:Task) {
    for (const record of task.materialRecords??[]) await this.access(record.source,record.root)
  }
}

function toRecord(source:Material,{file,at,root}:Origin):MaterialRecord {
  return {source,...(root && {root}),name:file.name,digest:digestOf(file),size:file.bytes,at}
}
