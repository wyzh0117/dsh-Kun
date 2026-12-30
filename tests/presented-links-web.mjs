// A settlement run showed the liaison presenting an existing workspace
// file a second time. Its chat directory cannot vouch for project bytes.
// Verify that an absolute Markdown link also offers the worker's receipt.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { environment, sha, until } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const original=Buffer.from('# 周会\n原稿合计 157 元。\n')
const replacement=Buffer.from('# 周会\n另一期合计 179 元。\n')
const started=Date.now()
let workspaceId,sessionId
const name='statement.md'
const worker='本期账单定稿'
const label='本期定稿原件'
async function reply({messages=[]}) {
  const index=messages.findLastIndex(m=>m.role==='user' && /LEDGER_(WORKER|CHAT)/.test(text(m.content)))
  const request=text(messages[index]?.content)
  const n=messages.slice(index+1).filter(m=>m.role==='tool').length
  if (request.includes('LEDGER_WORKER')) return n
    ? {content:'已提交本期账单。'}
    : call('present',{files:[{path:name,description:'当期原件'}]})
  if (request.includes('LEDGER_CHAT')) {
    if (!n) return call('kun_author_workflow',{workspaceId,name:'核定原件',start:true,nodes:[
      {id:'final',title:worker,sessionId,prompt:'LEDGER_WORKER 提交项目中现有的 statement.md。',
        expect:'file',requiredFiles:[name],delivery:true}]})
    if (n===1) {
      await until('定稿人原件',async()=>(await E.snapshot()).tasks.some(t=>t.title===worker &&
        t.status==='completed' && t.evidence?.files.some(f=>f.digest===sha(original))))
      return call('present',{files:[{path,description:'同一文件的汇总引用'}]})
    }
    return {content:'请查收 ['+label+'](<'+path+'>)。'}
  }
  return {content:'收到。'}
}
const E=await environment({archive,out,language:'zh',reply})
const path=join(E.project,name)
const {proof,check,button,input,snapshot}=E
let stage='建立受控项目'
try {
  await E.start()
  E.page.setDefaultTimeout(16000)
  await E.open()
  await button('否').click()
  workspaceId=await E.makeProject()
  sessionId=await E.create(workspaceId,'定稿人')
  await writeFile(path,original)
  stage='工作流提交原件，Kun 再次呈现同一路径'
  await input().fill('LEDGER_CHAT 请让定稿人交账单，并在回复里附上该份账单。')
  await input().press('Enter')
  const rows=await until('两份回执',async()=>{
    const {tasks}=await snapshot()
    return tasks.length===2 && tasks.every(t=>t.status==='completed') && tasks
  },45000)
  const chat=rows.find(t=>t.kind==='chat')
  const source=rows.find(t=>t.kind==='workflow')
  const own=chat.evidence.files.find(f=>f.path===path)
  const file=source.evidence.files.find(f=>f.digest===sha(original))
  assert.equal(source.originId,chat.id)
  assert.equal(source.sessionId,sessionId)
  assert.ok(own && own.unavailable && !own.digest)
  assert.ok(file)
  check('T24 同轮汇总只有路径，项目执行者有原件',{chat:chat.id,task:source.id,sessionId,workerSeq:file.seq,
    chatSeq:own.seq,unavailable:own.unavailable,originalSha256:file.digest,originalBytes:file.size})
  stage='覆盖同名文件并重启'
  await writeFile(path,replacement)
  await E.reset()
  await E.start()
  const {page}=E
  page.setDefaultTimeout(16000)
  await E.open()
  const dialog=page.locator('dialog[open]').last()
  const link=()=>E.viewport().getByText(label,{exact:true}).first().click()
  stage='正文选择只有路径的汇总项'
  await link()
  const entries=dialog.locator('.kun-entry').filter({hasText:name})
  await entries.nth(1).waitFor()
  assert.equal(await entries.count(),2)
  await entries.filter({hasText:'LEDGER_CHAT'}).click()
  await dialog.getByText(/无法验证|只保留了交付路径|仅有原路径/).first().waitFor()
  check('T24 汇总项提示原件无法验证，未以当前同名文件替代',{entries:2,replacementSha256:sha(replacement)})
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  stage='从同一正文选择执行者的留存原件'
  await link()
  await entries.filter({hasText:worker}).click()
  const [download]=await Promise.all([page.waitForEvent('download'),button('下载原件',dialog).click()])
  const bytes=await readFile(await download.path())
  assert.equal(download.suggestedFilename(),name)
  assert.deepEqual(bytes,original)
  assert.notDeepEqual(bytes,replacement)
  assert.deepEqual(await readFile(path),replacement)
  check('T24 工作流原件可从同一绝对链接取回，未覆盖现件',{file:name,sha256:sha(bytes),bytes:bytes.length})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch (error) {
  proof.result='FAIL'
  proof.failure=E.safe(stage+' · '+error.message).slice(0,440)
  console.error(proof.failure)
  await E.shot('presented-links-failure',stage).catch(()=>{})
  process.exitCode=1
} finally {
  proof.requests=E.requests
  proof.ms=Date.now()-started
  try {await E.finish()} finally {await E.save('presented-links-web')}
}
