// Cloud-only synthetic workspaces. Exercise native binary upload, present,
// recipient events, immutable downloads and recovery through the installed Web Host.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile, rename, utimes, link } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { environment, until, sha } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const started=Date.now()
const invoice='invoice.txt', bulk='archive.bin', rate='rate.txt'
const original=Buffer.from('invoice A\n'), replacement=Buffer.from('invoice B\n')
const large=Buffer.alloc(17*1024*1024+13,37)
large[0]=0
large[large.length-1]=252
const rates=['11','12'].map(n=>Buffer.from(n))
const attachments=['chat','fixed','temporary'].map(label=>Buffer.from(label+'\n'))
const trace=[]
const seen=[]
let workspaceId,actor,uploadRef,sources,active,stage
const reply=body=>{
  const messages=body.messages??[]
  const user=messages.findLastIndex(m=>m.role==='user' && /MAT_[A-Z]+/.test(text(m.content)))
  const prompt=text(messages[user]?.content)
  const step=prompt.match(/MAT_([A-Z]+)/)?.[1]
  const tool=messages.slice(user+1).find(m=>m.role==='tool')
  trace.push(step??'other')
  if (process.env.KUN_MATERIALS_DEBUG) console.log(step,tool?E.safe(text(tool.content)).slice(0,210):'')
  if (tool) return {content:'请查收本次回执。'}
  seen.push({step,prompt})
  if(step==='ISSUE') return call('kun_dispatch',{workspaceId,sessionId:actor,title:'开具凭据',
    text:'MAT_PRESENT 请提交项目中的发票和二进制归档。',materials:[uploadRef]})
  if(step==='PRESENT') return call('present',{files:[invoice,bulk].map(path=>({path,description:'合成凭据'}))})
  if(step==='PLAN') return call('kun_author_workflow',{name:'两次核价',workspaceId,start:true,nodes:[
    {id:'first',title:'初核',sessionId:actor,selection:'固定由票据执行者初核',prompt:'MAT_FIRST 核对本次材料。',materials:sources,input:'只对第一轮有效'},
    {id:'next',title:'复核',prompt:'MAT_NEXT 核对本次材料。',materials:sources,delivery:true},
  ],edges:[{from:'first',to:'next',condition:'custom',rule:'得到用户确认后继续',transfer:[]}]})
  if(step==='DIRECT') return call('kun_dispatch',{workspaceId,title:'独立核价',text:'MAT_AUDIT 核对独立委托的附件。',materials:sources})
  if(step==='UNAVAILABLE') return call('kun_dispatch',{workspaceId,title:'仅路径交付',text:'MAT_PATH 提交项目中不可留存的路径。'})
  if(step==='PATH') return call('present',{files:[{path:'linked.txt',description:'受控双链接文件'}]})
  if(step==='DELIVER') return call('present',{files:[{path:invoice,description:'新版发票'}]})
  return {content:'本轮业务核对完成。'}
}

const E=await environment({archive,out,language:'zh',reply})
const {kun,snapshot,check,proof}=E
const mark=name=>{stage=name;console.log('→',name)}
const local=name=>join(E.project,name)
const flow=operation=>kun('workflow',{operation})
const chat=async (message,id=randomUUID(),files=[])=>{
  await kun('send',{message:{id,chatId:active,text:message,mode:'queue',files}})
  await E.settled(active)
  return id
}
const upload=async bytes=>{
  const uploaded=await E.page.evaluate(async ({sessionId,body})=>{
    const res=await fetch('/api/session/uploadFileBinary?'+new URLSearchParams({sessionId,name:'terms.txt'}),{
      method:'POST',headers:{'Content-Type':'application/octet-stream'},body:new Uint8Array(body),
    })
    if(!res.ok) throw Error('upload '+res.status)
    const json=await res.json()
    if(!json.ok) throw Error(json.error.message)
    return json.value
  },{sessionId:active,body:[...bytes]})
  assert.equal(uploaded.file.attachmentId,'sha256:'+sha(bytes))
  return uploaded.receiptId
}
const download=async (task,ref,bytes)=>{
  const res=await E.page.evaluate(async body=>{
    const r=await fetch('/api/kun',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    if(!r.ok) throw Error('download '+r.status)
    const bytes=await r.arrayBuffer()
    const hash=await crypto.subtle.digest('SHA-256',bytes)
    return {size:bytes.byteLength,digest:Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')}
  },{action:'download',id:task.sessionId,taskId:task.id,ref})
  assert.deepEqual(res,{size:bytes.length,digest:sha(bytes)})
  return {...res,path:basename(ref.path),seq:ref.seq,taskId:task.id,sessionId:task.sessionId}
}
const awaitTask=async match=>until(stage,async()=>{
  const state=await snapshot()
  const found=state.tasks.find(match)
  if(found?.status==='failed') throw Error(found.error || found.title+' failed')
  const blocked=state.flows.runs.flatMap(r=>r.attempts).find(a=>['blocked','finished'].includes(a.status))
  if(blocked) throw Error(blocked.result?.summary??'blocked')
  return found?.status==='completed' && found
},50000)
const confirm=async (graph,ticket,first)=>{
  const run=(await snapshot()).flows.runs.find(r=>r.id===ticket)
  const attempt=run.attempts.find(a=>a.id===first.id)
  assert.equal(attempt.status,'passed')
  await flow({type:'confirm-edge',base:JSON.stringify(graph),workflowId:graph.id,runId:ticket,
    edgeId:graph.edges[0].id,attemptId:first.id,confirmed:true})
}
const verify=async (task,bytes)=>{
  const records=task.materialRecords??[]
  const message=(await E.events(task.sessionId)).find(e=>e.type==='user/message' && e.seq===task.messageSeq)
  assert.ok(message,'native message '+task.title)
  const files=message.data.content.filter(p=>p.type==='file').map(p=>p.attachment)
  const expected=bytes.map(buf=>[buf.length,sha(buf)])
  assert.deepEqual(files.map(f=>[f.bytes,f.attachmentId.replace(/^sha256:/,'')]),expected)
  assert.deepEqual(records.map(r=>[r.size,r.digest]),expected)
  assert.ok(records.every(r=>r.at<=message.time))
  return {taskId:task.id,sessionId:task.sessionId,ticket:task.ticketId,messageSeq:task.messageSeq,
    received:message.time,versions:records.map(r=>({kind:r.source.kind,at:r.at,name:r.name,digest:r.digest,size:r.size}))}
}
const launch=async (graph,extra={})=>(await flow({type:'start',workflowId:graph.id,base:JSON.stringify(graph),...extra})).runs[0].id
const pinDate=new Date('2024-03-01T00:00:00Z')
const setRate=async i=>{await writeFile(local(rate),rates[i]);await utimes(local(rate),pinDate,pinDate)}
try {
  mark('原生上传、普通委托与两种交付')
  await E.start()
  await kun('index',{enabled:false})
  active=(await snapshot()).active
  workspaceId=await E.makeProject()
  actor=await E.create(workspaceId,'票据执行者')
  await writeFile(local(invoice),original)
  await writeFile(local(bulk),large)
  await setRate(0)
  const request=randomUUID()
  uploadRef={kind:'upload',taskId:request,index:0}
  await chat('MAT_ISSUE 让票据执行者接收上传版，并交付发票和归档。',request,[await upload(attachments[0])])
  const issue=await awaitTask(t=>t.kind==='dispatch' && t.originId===request)
  const refs=issue.evidence.files.filter(f=>f.kind==='files')
  const receipt=refs.find(f=>f.path.endsWith(invoice)),binary=refs.find(f=>f.path.endsWith(bulk))
  assert.equal(receipt?.digest,sha(original))
  assert.equal(binary?.digest,sha(large))
  check('普通委托收到聊天上传版，留存文本和大于 16 MiB 的二进制原件',await verify(issue,[attachments[0]]))

  mark('第一位接收者对照四类来源')
  const delivery={kind:'delivery',taskId:issue.id,path:receipt.path,seq:receipt.seq}
  sources=[uploadRef,delivery,{kind:'path',workspaceId,path:rate},{kind:'latest',workspaceId,path:rate}]
  const plan=await chat('MAT_PLAN 建立初核与复核流程并开始，固定由票据执行者初核，复核等我确认。附件和交付原件均按旧版，费率分别对照初读版和各次执行时的最新版。')
  const first=await awaitTask(t=>t.kind==='workflow' && t.originId===plan && t.title==='初核')
  const before=await verify(first,[attachments[0],original,rates[0],rates[0]])
  assert.deepEqual(before.versions.map(v=>v.kind),['upload','delivery','path','latest'])
  assert.ok(seen.find(o=>o.step==='FIRST').prompt.includes('只对第一轮有效'))
  const snap=await snapshot()
  const graph=snap.flows.workflows.find(g=>g.id===first.workflowId)
  assert.ok(graph.nodes.every(n=>!n.materials))
  assert.equal(snap.tasks.filter(t=>t.ticketId===first.ticketId).length,1)
  check('四类来源逐一匹配第一次原生消息中的附件字节，单次材料未写入方案',before)

  mark('相同文件长度与修改时间，移走原件并重启')
  await rename(local(invoice),local(invoice+'.old'))
  await rename(local(bulk),local(bulk+'.old'))
  await writeFile(local(invoice),replacement)
  await setRate(1)
  const changed=Date.now()
  await E.reset()
  await E.start()
  assert.equal((await snapshot()).active,active)
  const originals=[await download(issue,receipt,original),await download(issue,binary,large)]
  check('重启后下载旧版发票与已移走的大文件，浏览器重算字节摘要', {originals})
  mark('第二位执行者复用普通路径初读版并按约定读取最新')
  await confirm(graph,first.ticketId,first)
  const next=await awaitTask(t=>t.ticketId===first.ticketId && t.title==='复核')
  assert.notEqual(next.sessionId,actor)
  const after=await verify(next,[attachments[0],original,rates[0],rates[1]])
  assert.equal(after.versions[2].at,before.versions[2].at)
  assert.ok(after.versions[3].at>=changed)
  check('同一委托跨会话和重启复用原字节，最新来源反映覆盖',{changed,mtime:pinDate.toISOString(),...after})
  mark('独立委托重新读取项目费率')
  const independent=await chat('MAT_DIRECT 另派独立核价，核对同一组四类材料。')
  const direct=await awaitTask(t=>t.kind==='dispatch' && t.originId===independent)
  const independentReceipt=await verify(direct,[attachments[0],original,rates[1],rates[1]])
  assert.notEqual(direct.ticketId,first.ticketId)
  assert.ok(independentReceipt.versions[2].at>=changed)
  check('新委托对项目路径重新取值，指定历史交付仍为旧版',independentReceipt)

  mark('明确固定与临时替换')
  const staged=async bytes=>kun('stage-material',{chatId:active,receiptId:await upload(bytes)})
  const fixed=await staged(attachments[1]),temporary=await staged(attachments[2])
  const graph2=(await flow({type:'edit',workflowId:graph.id,base:JSON.stringify(graph),
    workflow:{...graph,nodes:graph.nodes.map(n=>({...n,materials:[fixed]}))}})).workflows.find(g=>g.id===graph.id)
  const ticket2=await launch(graph2,{materials:{[graph2.nodes[0].id]:[temporary]}})
  const once=await awaitTask(t=>t.ticketId===ticket2 && t.title==='初核')
  await confirm(graph2,ticket2,once)
  const other=await awaitTask(t=>t.ticketId===ticket2 && t.title==='复核')
  assert.ok(!seen.filter(o=>o.step==='FIRST').at(-1).prompt.includes('只对第一轮有效'))
  check('覆盖仅影响本次指定节点，另一节点使用固定上传版',{
    temporary:await verify(once,[attachments[2]]),fixed:await verify(other,[attachments[1]])})
  mark('副本与新运行')
  const id=randomUUID()
  const copied=await flow({type:'duplicate',workflowId:graph.id,id,name:'核价副本'})
  const copy=copied.workflows.find(g=>g.id===id)
  assert.ok(copy.nodes.every(n=>n.target.kind==='new' && n.materials?.[0].taskId===fixed.taskId))
  assert.ok(!copied.runs.some(r=>r.workflowId===id))
  assert.ok(copied.versions.find(g=>g.id===graph.id && g.version===1).nodes.every(n=>!n.materials))
  const ticket3=await launch(copy)
  const copiedFirst=await awaitTask(t=>t.ticketId===ticket3 && t.title==='初核')
  assert.notEqual(copiedFirst.sessionId,actor)
  await confirm(copy,ticket3,copiedFirst)
  const copiedNext=await awaitTask(t=>t.ticketId===ticket3 && t.title==='复核')
  check('复制仅继承固定材料，不继承旧执行者、临时版或运行',{
    first:await verify(copiedFirst,[attachments[1]]),next:await verify(copiedNext,[attachments[1]])})
  mark('再次交付同名发票，核对两个版本')
  const revision=(await flow({type:'edit',workflowId:graph2.id,base:JSON.stringify(graph2),
    workflow:{...graph2,nodes:[{...graph2.nodes[0],title:'交付新版',prompt:'MAT_DELIVER 提交新版发票。',expect:'file',requiredFiles:[invoice]}],edges:[]}})).workflows.find(g=>g.id===graph.id)
  const ticket4=await launch(revision)
  const fresh=await awaitTask(t=>t.ticketId===ticket4 && t.title==='交付新版')
  const newer=fresh.evidence.files.find(f=>f.kind==='files' && f.path.endsWith(invoice))
  assert.equal(fresh.sessionId,issue.sessionId)
  assert.notEqual(newer.seq,receipt.seq)
  await rename(local(invoice),local(invoice+'.new'))
  check('同一会话普通委托与流程先后交付同名文件，移走后分别下载到原版',{
    old:await download(issue,receipt,original),current:await download(fresh,newer,replacement),
    fixed:await verify(fresh,[attachments[1]])})
  mark('仅路径记录不回退同名文件，归档后失去原会话访问权')
  // The project reader rejects a multiply-linked source. Both names are
  // fixture data, created inside the same disposable project for this case.
  await writeFile(local('linked.txt'),'fixture source')
  await link(local('linked.txt'),local('linked.twin'))
  const pathRequest=await chat('MAT_UNAVAILABLE 派发一次仅路径交付。')
  const pathTask=await awaitTask(t=>t.kind==='dispatch' && t.originId===pathRequest)
  const unavailable=pathTask.evidence.files.find(f=>f.kind==='files' && f.path.endsWith('linked.txt'))
  assert.ok(unavailable?.unavailable && !unavailable.digest)
  await rename(local('linked.txt'),local('linked.old'))
  await writeFile(local('linked.txt'),'unrelated replacement')
  const denied=async (task,ref)=>{
    const result=await E.page.evaluate(async data=>{
      const response=await fetch('/api/kun',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      return {status:response.status,error:response.ok?'':(await response.json()).error}
    },{action:'download',id:task.sessionId,ref,taskId:task.id})
    assert.equal(result.status,400)
    assert.ok(result.error)
    return E.safe(result.error)
  }
  // Fault injection only in this mkdtemp DSH_HOME. Detach the fixture
  // filename so the native shared, content-addressed object is never written.
  mark('隔离附件目录中模拟同长损坏，校验后还原')
  const digest=sha(original)
  assert.equal(receipt.storedName,basename(invoice))
  const stored=join(E.root,'dsh','attachments','v1','files',digest.slice(0,2),digest,receipt.storedName)
  assert.equal(await realpath(stored),stored)
  assert.deepEqual(await readFile(stored),original)
  assert.equal(original.length,replacement.length)
  const backup=join(E.root,'original-'+randomUUID())
  await rename(stored,backup)
  let damaged
  try {
    await writeFile(stored,replacement,{flag:'wx'})
    damaged=await denied(issue,receipt)
    assert.match(damaged,/完整性/)
  } finally {
    await rename(backup,stored)
  }
  const intact=await download(issue,receipt,original)
  check('同长错误内容拒绝下载，恢复原件后重新下载成功',{expected:digest,substituted:sha(replacement),
    status:400,detail:damaged,recovered:intact.digest})
  mark('仅路径、撤权与原始版本')
  const missing=await denied(pathTask,unavailable)
  assert.match(missing,/原件|路径/)
  await E.api('workspace/archiveSession',{sessionId:actor})
  await until('归档生效',async()=>!(await snapshot()).sessions.some(s=>s.id===actor))
  const archived=await denied(issue,receipt)
  assert.match(archived,/不可访问|权限|已归档|未找到|无法/)
  check('仅路径记录拒绝读取同名替代物，原会话失权后拒绝下载旧版',{missing,archived})
  assert.deepEqual(proof.errors,[])
  proof.passed=true
} catch(error) {
  proof.error={stage,message:E.safe(error.message).slice(0,420)}
  console.error(proof.error)
  if(process.env.KUN_MATERIALS_DEBUG){
    const s=await snapshot().catch(()=>{})
    console.log(E.safe(JSON.stringify(s?.tasks.map(t=>[t.kind,t.title,t.status,t.error,t.evidence?.files?.map(f=>[f.path,f.size,f.unavailable])])??[])))
  }
  process.exitCode=1
} finally {
  await E.finish()
  proof.requests=E.requests
  proof.elapsedMs=Date.now()-started
  proof.calls=trace
  proof.tokens=null
  await E.save('materials-web')
}
