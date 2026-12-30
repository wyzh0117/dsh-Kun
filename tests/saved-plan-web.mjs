// Optional acceptance checks on the current installation. Seed two versions
// of a saved plan through the Host API. There is no old package or database.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {environment,sha,until} from './native-harness.mjs'
import {text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const received=[]
function reply({messages}) {
  const i=messages.findLastIndex(m=>m.role==='user')
  const prompt=text(messages[i]?.content)
  received.push(prompt)
  return {content:'仓库 A 收件 17 件。'}
}
const E=await environment({archive,out,language:'zh',width:1360,height:900,reply})
const {snapshot,proof,button,check}=E
const started=Date.now()
const flow=operation=>E.kun('workflow',{operation})
const counts=s=>({workspaces:s.workspaces.length,sessions:s.sessions.length,requests:E.requests,
  tasks:s.tasks.length,runs:s.flows.runs.length,workflows:s.flows.workflows.length,bindings:s.automation?.bindings.length??0})
let step=''
try {
  await E.start()
  await E.open()
  const {page}=E
  page.setDefaultTimeout(14000)
  await button('否').click()
  const workspaceId=await E.makeProject()
  const target=await E.create(workspaceId,'原接收方')
  const {active:chatId}=await snapshot()
  step='准备两版已有方案，指定原会话与获准固定材料'
  const id=randomUUID(),legacy=randomUUID()
  const version1='按来件单核对仓库 A 的收件数。'
  const version2='按来件单核对仓库 B 的收件数。'
  const bytes=Buffer.from('仓库 A 收件 17 件\n仓库 B 收件 12 件\n')
  const materials=[{kind:'path',path:'delivery.txt',workspaceId}]
  await writeFile(join(E.project,materials[0].path),bytes)
  const node={id:randomUUID(),title:'检查收件',workspaceId,prompt:version1,materials,x:0,y:0,expect:'reply',
    target:{kind:'existing',sessionId:target},delivery:true}
  const original=(await flow({type:'create',id,name:'收件底稿',workspaceId,initial:{chatId,nodes:[node],edges:[]}}))
    .workflows.find(w=>w.id===id)
  await flow({type:'save-template',workflowId:id,graphId:id,selected:[],id:legacy,name:'来件核对'})
  await flow({type:'edit',workflowId:id,base:JSON.stringify(original),
    workflow:{...original,nodes:[{...original.nodes[0],prompt:version2}]}})
  await flow({type:'update-template',workflowId:id,graphId:id,selected:[],templateId:legacy})
  const ready=await snapshot()
  const saved=ready.flows.templates.find(t=>t.id===legacy)
  assert.deepEqual(saved.versions.map(v=>v.version),[1,2])
  const baseline=counts(ready)
  step='T22 从工作流切换器查看旧方案两个版本，不启动、不改变目标'
  await page.locator('[data-conversation-tabs]').getByRole('tab',{name:'工作流'}).click()
  const editor=page.locator('.kun-flow')
  const select=editor.getByLabel('选择工作流',{exact:true})
  const legacyOption={label:'来件核对 · 旧方案'}
  const dialog=page.locator('dialog[open]').last()
  const version=dialog.locator('select[name="version"]')
  await select.selectOption(legacyOption)
  await dialog.getByText('复用旧方案',{exact:true}).waitFor()
  assert.equal(await version.inputValue(),'2')
  await version.selectOption('1')
  await button('取消',dialog).click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await editor.getByRole('button',{name:/模板/}).count(),0)
  assert.deepEqual(counts(await snapshot()),baseline)
  check(step,{versions:saved.versions.map(v=>({version:v.version,prompt:v.workflow.nodes[0].prompt})),
    initial:baseline,afterCancel:counts(await snapshot())})
  step='T22 选第一版复制，原目标和运行授权不随副本传递'
  await select.selectOption(legacyOption)
  await version.selectOption('1')
  await button('复制工作流',dialog).click()
  await dialog.waitFor({state:'hidden'})
  const after=await snapshot()
  const copy=after.flows.workflows.find(w=>w.id!==id)
  assert.ok(copy)
  assert.deepEqual(copy.template,{id:legacy,version:1})
  assert.equal(copy.nodes[0].prompt,version1)
  assert.equal(copy.nodes[0].target.kind,'new')
  // The relative input gets its execution root when the graph is created.
  // A copy must preserve that same physical source after a root reorder.
  assert.deepEqual(original.nodes[0].materials,[{...materials[0],root:E.project}])
  assert.deepEqual(copy.nodes[0].materials,original.nodes[0].materials)
  assert.deepEqual(counts(after),{...baseline,workflows:baseline.workflows+1})
  assert.deepEqual(after.flows.templates,ready.flows.templates)
  assert.deepEqual(after.flows.workflows.find(w=>w.id===id),ready.flows.workflows.find(w=>w.id===id))
  check(step,{copyId:copy.id,source:copy.template,afterCopy:counts(after),
    originalTarget:node.target,copyTarget:copy.nodes[0].target,
    materials:copy.nodes[0].materials.map(m=>({...m,...(m.root && {root:E.safe(m.root)})}))})
  step='T19 明确启动副本后新会话只收所选版本和固定文件'
  await flow({type:'start',workflowId:copy.id,base:JSON.stringify(copy)})
  const final=await until('新会话完成',async()=>{
    const s=await snapshot()
    const run=s.flows.runs.find(r=>r.workflowId===copy.id)
    return run?.attempts[0]?.status==='passed' && s
  },35000)
  const work=final.tasks.filter(t=>t.kind==='workflow')
  assert.equal(work.length,1)
  assert.equal(final.active,chatId)
  assert.equal(final.flows.runs.length,1)
  const [done]=work
  assert.equal(done.ticketId,final.flows.runs[0].id)
  assert.notEqual(done.sessionId,target)
  const users=async id=>(await E.events(id)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
  assert.equal((await users(target)).length,0)
  const messages=await users(done.sessionId)
  assert.equal(messages.length,1)
  const actual=text(messages[0].data.content)
  assert.ok(actual.includes(version1) && !actual.includes(version2))
  assert.deepEqual(messages[0].data.content.filter(p=>p.type==='file').map(p=>p.attachment.attachmentId),['sha256:'+sha(bytes)])
  assert.deepEqual(done.materialRecords.map(r=>r.digest),[sha(bytes)])
  assert.ok(done.acceptedSeq && done.evidence.replySeq)
  assert.equal(E.requests,baseline.requests+1)
  assert.equal(received.length,1)
  check(step,{chatId,counts:counts(final),task:done.id,session:done.sessionId,run:done.ticketId,
    oldMessages:0,actual,seq:messages[0].seq,replySeq:done.evidence.replySeq,digest:sha(bytes),bytes:bytes.length})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch (error) {
  proof.result='FAIL'
  proof.detail=E.safe(step+' · '+error.message).slice(0,600)
  console.log(proof.detail)
  process.exitCode=1
} finally {
  proof.controlledRequests=E.requests
  proof.ms=Date.now()-started
  await E.finish()
  await E.save('saved-plan-web')
}
