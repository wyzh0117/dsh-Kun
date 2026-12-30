// Real isolated DSH Web. The local fixture supplies model replies only.
// Directory changes go through DSH's Workspace API, never a Kun override.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises'
import { environment, sha, until } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const gates=new Map(),calls=[],name='ledger.txt'
const command='test "$(cat ledger.txt)" = B01'
let stage,workspaceId,chatId,A,B,scheduleId,redirect
const authorization="只给换源项改用第二目录的同名材料，继续这次原任务"
const writes={LEFT:'left',RIGHT:'right',FIRST:'one',SECOND:'two'}
const hold=tag=>gates.set(tag,Promise.withResolvers())
const reply=async ({messages})=>{
  const i=messages.findLastIndex(m=>m.role==='user' && /DIR_[A-Z]+/.test(text(m.content)))
  const tag=text(messages[i]?.content).match(/DIR_([A-Z]+)/)?.[1]??'OTHER'
  const tools=messages.slice(i+1).filter(m=>m.role==='tool')
  calls.push({tag,tools:tools.length,at:Date.now()})
  if (!tools.length) {
    await gates.get(tag)?.promise
    if (tag==='REDIRECT') return call('kun_tasks',redirect)
    if (tag==='MISS') return call('write',{file_path:join(A,'mismatch.txt'),content:'only A'})
    if (tag==='PATCH') return call('apply_patch',{input:[
      '*** Begin Patch','*** Update File: north/ledger.txt','@@','-N0','+N1',
      '*** Update File: south/ledger.txt','@@','-S0','+S1','*** End Patch'].join('\n')})
    if (tag==='WRONG') return call('bash',{command:'test -f ledger.txt',workdir:A,description:'反例，故意在 A 核验同名文件'})
    if (tag==='BEFORE') return call('present',{files:[{path:name,description:'原目录旧账目'}]})
    if (tag==='TEST') return call('bash',{command,description:'核实本目录账目'})
    if (writes[tag]) return call('bash',{command:'echo '+writes[tag]+' >> '+(tag==='FIRST'?'nested/':'')+'result.txt',description:'追加已分工的合成结果'})
  }
  if (tag==='TEST' && tools.length===1) return call('present',{files:[{path:name,description:'已测试的合成账目'}]})
  return {content:tag==='TEST'?'[账目](./ledger.txt)':'已记录 '+tag}
}
const E=await environment({archive,out,language:'zh',reply})
const {kun,snapshot,api,check,proof}=E
const step=label=>{stage=label;console.log('→',label)}
const automation=request=>kun('automation',{request})
const flow=operation=>kun('workflow',{operation})
const wait=predicate=>until(stage,async()=>predicate(await snapshot()),45000)
const memory=request=>kun('memory',{request})
const scope=workspaceId=>({kind:'workspace',workspaceId})
const list=async workspaceId=>(await memory({action:'list',scope:scope(workspaceId)})).records
const node=(id,extra={})=>({id,title:id,x:0,y:0,delivery:false,prompt:'DIR_'+id+' 核实清单',workspaceId,target:{kind:'new'},...extra})
const save=async(nodes,edges=[])=>{
  const id=randomUUID()
  const value=await flow({type:'create',id,name:stage,workspaceId,initial:{chatId,nodes,edges}})
  return value.workflows.find(g=>g.id===id)
}
const launch=async g=>(await flow({type:'start',workflowId:g.id,base:JSON.stringify(g)})).runs.find(r=>r.workflowId===g.id)
const graph=async id=>(await snapshot()).flows.workflows.find(g=>g.id===id)
const attempt=(s,run,id)=>s.flows.runs.find(r=>r.id===run.id)?.attempts.findLast(a=>a.nodeId===id)
const done=(run,id)=>wait(s=>{
  const a=attempt(s,run,id)
  if (['blocked','finished','failed'].includes(a?.status)) throw Error(id+' '+a.status+' '+a.result?.summary)
  return a?.status==='passed' && s.tasks.find(t=>t.id===a.id)
})
const release=async run=>{
  const g=await graph(run.workflowId)
  const [edge]=g.edges
  await flow({type:'confirm-edge',base:JSON.stringify(g),workflowId:g.id,runId:run.id,edgeId:edge.id,
    attemptId:attempt(await snapshot(),run,edge.from).id,confirmed:true})
}
const gate=(from,to)=>({id:'gate',from,to,condition:'custom',rule:'确认后继续',transfer:[]})
const evidence=async (task,expected)=>{
  const event=(await E.events(task.sessionId)).find(e=>e.type==='user/message' && e.seq===task.messageSeq)
  assert.equal(event.data.source.rpcId,task.id)
  const actual=event.data.content.filter(c=>c.type==='file').map(c=>c.attachment.attachmentId)
  assert.deepEqual(actual,expected.map(s=>'sha256:'+sha(s)))
  assert.deepEqual(task.materialRecords.map(r=>r.digest),expected.map(sha))
  return {id:task.id,ticket:task.ticketId,session:task.sessionId,seq:event.seq,
    versions:task.materialRecords.map(r=>({kind:r.source.kind,root:r.root && E.safe(r.root),at:r.at,digest:r.digest}))}
}
const upload=async content=>{
  const receiptId=await E.page.evaluate(async ({sessionId,content})=>{
    const response=await fetch('/api/session/uploadFileBinary?'+new URLSearchParams({sessionId,name:'ledger.txt'}),{
      method:'POST',headers:{'Content-Type':'application/octet-stream'},body:new TextEncoder().encode(content)})
    return (await response.json()).value.receiptId
  },{sessionId:chatId,content})
  return kun('stage-material',{chatId,receiptId})
}
try {
  step('D01 项目、原生会话与记忆')
  await E.start()
  await kun('index',{enabled:false})
  chatId=(await snapshot()).active
  A=E.project
  B=join(E.root,'secondary')
  const C=join(E.root,'control'),nested=join(A,'nested')
  for (const dir of [B,C,nested]) await mkdir(dir)
  for (const [dir,value] of [[A,'A01'],[B,'B01']]) await writeFile(join(dir,name),value)
  const {workspace}=await api('workspace/create',{path:A})
  workspaceId=workspace.workspaceId
  const mount=async (...paths)=>{
    await api('workspace/updateEnvironment',{environmentId:workspace.defaultEnvironmentId,resources:paths.map(path=>({kind:'dir',path}))})
    assert.deepEqual((await snapshot()).workspaces.find(w=>w.id===workspaceId).paths,paths)
  }
  await mount(A,B)
  const other=await E.makeProject(C)
  const old=await E.create(workspaceId,'旧会话')
  await memory({action:'save',draft:{scope:scope(workspaceId),title:'账期规则',body:'核验到店日期。',condition:''}})
  await mount(B,A)
  const newer=await E.create(workspaceId,'新会话')
  for (const [id,cwd] of [[old,A],[newer,B]]) {
    await E.prompt(id,'DIR_OPEN 核对目录')
    await E.settled(id)
    const row=(await snapshot()).sessions.find(s=>s.id===id)
    assert.deepEqual([row.workspaceId,row.startDirectory,row.cwd],[workspaceId,cwd,cwd])
  }
  assert.deepEqual((await list(workspaceId)).map(r=>r.title),['账期规则'])
  assert.equal((await list(other)).length,0)
  assert.equal((await snapshot()).active,chatId)
  check(stage,{workspaceId,old,newer,order:['B','A'],startAndCurrent:['A','B'],memoryCounts:[1,0]})

  step('D02 在次目录执行测试，读取收件箱、交付原件与引用')
  await mount(A,B)
  const test=await launch(await save([node('TEST',{cwd:B,expect:'test',testCommand:command,testFiles:[name],requiredFiles:[name]}),
    node('ACCEPT',{cwd:B})],[gate('TEST','ACCEPT')]))
  const verified=await done(test,'TEST')
  const exit=verified.evidence.exits.find(e=>e.command===command)
  assert.deepEqual([exit.cwd,exit.code,exit.testFiles[0].digest],[B,0,sha('B01')])
  const ref=verified.evidence.files.find(f=>f.kind==='files')
  assert.deepEqual([ref.root,ref.digest],[B,sha('B01')])
  const original=()=>kun('artifact',{id:verified.sessionId,ref,taskId:verified.id})
  assert.equal((await original()).text,'B01')
  assert.equal((await kun('result',{id:verified.id})).files.find(f=>f.kind==='files').digest,ref.digest)
  const citation=await kun('freeze-reference',{id:verified.sessionId,workspaceId})
  assert.equal(await kun('reference-file',{id:verified.sessionId,workspaceId,path:name,citation}),join(B,name))
  await writeFile(join(A,name),'A02')
  await release(test)
  const accepted=await done(test,'ACCEPT')
  const wrong=await launch(await save([node('WRONG',{cwd:B,expect:'test',testCommand:'test -f ledger.txt',testFiles:[name]})]))
  const mismatch=await wait(s=>attempt(s,wrong,'WRONG')?.status==='finished' && attempt(s,wrong,'WRONG'))
  const rejectedExit=(await snapshot()).tasks.find(t=>t.id===mismatch.id).evidence.exits[0]
  assert.deepEqual([rejectedExit.cwd,rejectedExit.code,rejectedExit.testFiles[0].digest],[A,0,sha('A02')])
  for (const [dir,body] of [['north','N0'],['south','S0']]) {
    await mkdir(join(B,dir))
    await writeFile(join(B,dir,name),body+'\n')
  }
  const patch=await done(await launch(await save([node('PATCH',{cwd:B,expect:'changes',writeFiles:['north/ledger.txt','south/ledger.txt']})])),'PATCH')
  const edits=patch.evidence.files.filter(f=>f.kind==='changes' && f.index===undefined && f.path)
  const pathNames=edits.map(f=>E.safe(f.path))
  assert.equal(edits.length,2,JSON.stringify(pathNames))
  for(const change of edits) {
    const hunks=JSON.parse((await kun('artifact',{id:patch.sessionId,ref:change,taskId:patch.id})).text)
    assert.deepEqual([...new Set(hunks.map(h=>h.path))],[change.path])
    assert.equal(hunks[0].newText.trim(),change.path.includes('north')?'N1':'S1')
  }
  const changedElsewhere=await launch(await save([node('MISS',{cwd:B,expect:'changes',writeFiles:['mismatch.txt']})]))
  const wrongEdit=await wait(s=>attempt(s,changedElsewhere,'MISS')?.status==='finished' && attempt(s,changedElsewhere,'MISS'))
  assert.equal(await readFile(join(A,'mismatch.txt'),'utf8'),'only A')
  const lateRef={kind:'task',id:verified.id,sessionId:verified.sessionId,workspaceId,label:'reply',seq:verified.evidence.replySeq}
  const openReply=citation=>kun('reference-file',{id:verified.sessionId,workspaceId,path:name,citation})
  assert.equal(await openReply(lateRef),join(B,name))
  await assert.rejects(openReply({...lateRef,seq:exit.seq}))
  check(stage,{outsideEdits:{id:wrongEdit.id,status:wrongEdit.status},patch:{task:patch.id,paths:pathNames,seq:edits[0].seq},rejected:{id:mismatch.id,code:rejectedExit.code,cwd:E.safe(rejectedExit.cwd),status:mismatch.status},
    id:verified.id,ticket:test.id,session:verified.sessionId,cwd:E.safe(exit.cwd),command:exit.command,code:exit.code,
    testDigest:exit.testFiles[0].digest,originalDigest:ref.digest,afterChangeInA:accepted.id})

  step('D03 固定来源、执行时最新、跟随主目录、上传与历史原件')
  const files=[{kind:'path',workspaceId,path:name,root:A},{kind:'latest',workspaceId,path:name,root:A},
    {kind:'latest',workspaceId,path:name,followPrimary:true},await upload('user'),
    {kind:'delivery',taskId:verified.id,path:ref.path,seq:ref.seq}]
  const weekly=await launch(await save([node('BEFORE',{materials:files}),node('AFTER',{materials:files})],[gate('BEFORE','AFTER')]))
  const first=await done(weekly,'BEFORE')
  const sourceA=first.evidence.files.find(f=>f.kind==='files')
  assert.equal(sourceA.digest,sha('A02'))
  const originalA=()=>kun('artifact',{id:first.sessionId,ref:sourceA,taskId:first.id})
  const before=await evidence(first,['A02','A02','A02','user','B01'])
  const scheduled=await save([node('SCHEDULED',{cwd:A,delivery:true,materials:[
    {kind:'latest',workspaceId,path:name},{kind:'latest',workspaceId,path:name,followPrimary:true}]})])
  scheduleId=(await api('schedule/create',{title:'每期核对来源',prompt:'提醒核对。',target:{kind:'session',sessionId:chatId},
    timing:{kind:'every',every_seconds:3600}})).id
  const preview=await automation({action:'preview',mode:'run',scheduleId,workflowId:scheduled.id})
  const [terms]=preview.nodes
  assert.ok(terms.project.includes(A) && terms.materials[0].includes(A) && terms.materials[1].includes('跟随主目录'))
  assert.ok(terms.model.includes('kun-request-fixture'))
  await automation({action:'bind',token:preview.token,confirmed:true})
  await mount(B,A)
  await writeFile(join(A,name),'A03')
  await writeFile(join(B,name),'B02')
  await E.reset()
  await E.start()
  assert.equal((await snapshot()).active,chatId)
  assert.equal((await original()).text,'B01')
  await release(weekly)
  const second=await done(weekly,'AFTER')
  const after=await evidence(second,['A02','A03','B02','user','B01'])
  assert.equal(before.versions[0].at,after.versions[0].at)
  await automation({action:'run',scheduleId})
  const receipt=await wait(s=>s.automation?.receipts.find(r=>r.scheduleId===scheduleId && r.outcome==='completed'))
  const history=(await api('schedule/history',{id:scheduleId,limit:5})).records
  assert.equal(history.length,1)
  assert.equal(receipt.messageId,history[0].messageId)
  const periodic=await done({id:receipt.runId},'SCHEDULED')
  assert.equal(periodic.cwd,A)
  check(stage,{before,after,restarted:true,scheduleId,messageId:receipt.messageId,
    preview:terms.materials.map(s=>E.safe(s)),periodic:await evidence(periodic,['A03','B02'])})
  await automation({action:'unbind',scheduleId})
  assert.equal((await api('schedule/edit',{id:scheduleId,action:'delete'})).deleted,true)
  scheduleId=undefined

  step('D04 移除来源，只恢复受阻分支')
  const byRoot=root=>[{kind:'latest',workspaceId,path:name,root}]
  const partial=await save([node('REMOVED',{materials:byRoot(A)}),node('CHANGE',{materials:byRoot(A)}),node('AVAILABLE',{materials:byRoot(B)})])
  await mount(B)
  const blocked=await launch(partial)
  const available=await done(blocked,'AVAILABLE')
  const held=await wait(s=>attempt(s,blocked,'REMOVED')?.status==='blocked' && attempt(s,blocked,'REMOVED'))
  assert.match(held.result.summary,/目录/)
  assert.equal((await snapshot()).sessions.find(s=>s.id===old).cwd,A)
  assert.equal((await original()).text,'B01')
  assert.equal((await originalA()).text,'A02')
  await assert.rejects(kun('reference-file',{id:old,workspaceId,path:name}))
  await assert.rejects(kun('reference-file',{id:first.sessionId,workspaceId,path:sourceA.path}))
  const lost=await wait(s=>attempt(s,blocked,'CHANGE')?.status==='blocked' && attempt(s,blocked,'CHANGE'))
  assert.deepEqual(lost.result.blockedMaterial,{index:0,workspaceId,path:name,root:A})
  redirect={action:'retry',runId:blocked.id,nodeId:'CHANGE',attemptId:lost.id,redirects:[{index:0,root:B,authorization}]}
  await kun('send',{message:{chatId,id:randomUUID(),text:'DIR_REDIRECT '+authorization,mode:'queue'}})
  await wait(s=>attempt(s,blocked,'CHANGE')?.id!==lost.id)
  const redirected=await done(blocked,'CHANGE')
  assert.equal(redirected.sessionId,lost.sessionId)
  assert.equal(redirected.ticketId,blocked.id)
  assert.equal((await graph(partial.id)).nodes.find(n=>n.id==='CHANGE').materials[0].root,A)
  const saved=(await snapshot()).flows.runs.find(r=>r.id===blocked.id)
  assert.deepEqual(saved.attempts.find(a=>a.id===lost.id),lost)
  assert.equal(saved.attempts.find(a=>a.id===held.id).status,'blocked')
  assert.equal(calls.filter(c=>c.tag==='CHANGE').length,1)
  await mount(B,A)
  await flow({type:'retry',workflowId:partial.id,runId:blocked.id,base:JSON.stringify(await graph(partial.id)),nodeId:'REMOVED',attemptId:held.id})
  const resumed=await done(blocked,'REMOVED')
  assert.equal(calls.filter(c=>c.tag==='AVAILABLE').length,1)
  await api('workspace/archiveSession',{sessionId:first.sessionId})
  await assert.rejects(originalA())
  await api('workspace/archiveSession',{sessionId:verified.sessionId})
  await assert.rejects(original())
  check(stage,{held:held.id,prior:{id:lost.id,ticket:blocked.id,session:lost.sessionId,originalRoot:E.safe(lost.result.blockedMaterial.root)},redirected:await evidence(redirected,['B02']),removedOriginal:sourceA.digest,available:await evidence(available,['B02']),resumed:await evidence(resumed,['A03']),archivedDenied:true})

  step('D05 并行屏障与同文件别名')
  const writer=(tag,cwd,target='result.txt')=>node(tag,{cwd,writeFiles:[target]})
  for (const tag of ['LEFT','RIGHT']) hold(tag)
  const parallel=await launch(await save([writer('LEFT',A),writer('RIGHT',B)]))
  await wait(()=>['LEFT','RIGHT'].every(tag=>calls.some(c=>c.tag===tag)))
  const barrier=Date.now()
  for (const tag of ['LEFT','RIGHT']) gates.get(tag).resolve()
  const distinct=await Promise.all(['LEFT','RIGHT'].map(tag=>done(parallel,tag)))
  for (const [root,tag] of [[A,'LEFT'],[B,'RIGHT']]) assert.equal(await readFile(join(root,'result.txt'),'utf8'),writes[tag]+'\n')
  await mount(B,A,nested)
  hold('FIRST')
  const firstRun=await launch(await save([writer('FIRST',A,'nested/result.txt')]))
  await wait(()=>calls.some(c=>c.tag==='FIRST'))
  const secondRun=await launch(await save([writer('SECOND',nested)]))
  await wait(s=>attempt(s,secondRun,'SECOND')?.status==='claimed')
  assert.ok(!calls.some(c=>c.tag==='SECOND'))
  gates.get('FIRST').resolve()
  const one=await done(firstRun,'FIRST')
  const two=await done(secondRun,'SECOND')
  assert.ok(calls.find(c=>c.tag==='SECOND').at>=one.endedAt)
  assert.equal(await readFile(join(nested,'result.txt'),'utf8'),'one\ntwo\n')
  await symlink(C,join(A,'escape'))
  const outside=await launch(await save([writer('OUTSIDE',A,'escape/result.txt')]))
  const rejected=await wait(s=>attempt(s,outside,'OUTSIDE')?.status==='blocked' && attempt(s,outside,'OUTSIDE'))
  assert.ok(!calls.some(c=>c.tag==='OUTSIDE'))
  check(stage,{barrier,parallel:distinct.map(t=>t.id),serial:[one.id,two.id],firstEnded:one.endedAt,denied:rejected.result.summary,
    requests:calls.filter(c=>c.tag in writes)})
  proof.passed=true
} catch(error) {
  process.exitCode=1
  proof.error={stage,message:E.safe(error.message).slice(0,480)}
  console.error(proof.error)
  const s=await snapshot().catch(()=>undefined)
  if (s) console.error(E.safe(JSON.stringify({calls,tasks:s.tasks.map(t=>[t.title,t.status,t.error]),
    attempts:s.flows.runs.flatMap(r=>r.attempts).map(a=>[a.nodeId,a.status,a.result?.summary])})).slice(-1500))
} finally {
  for (const gate of gates.values()) gate.resolve()
  if(scheduleId) {
    await automation({action:'unbind',scheduleId}).catch(()=>{})
    await api('schedule/edit',{id:scheduleId,action:'delete'}).catch(()=>{})
  }
  await E.finish()
  proof.requests=E.requests
  await E.save('directories-web')
}
