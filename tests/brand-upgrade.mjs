// Upgrade an existing disposable DSH Web profile with synthetic history.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {join,resolve} from 'node:path'
import {environment,until,sha} from './native-harness.mjs'

const [archive,out,previous]=process.argv.slice(2)
assert.ok(previous && process.env.KUN_LEGACY_DSH_CLI, 'Set KUN_LEGACY_DSH_CLI and pass <new.tgz> <out> <previous.tgz>')
const original=resolve(previous)
const digest=sha(await readFile(original))
assert.equal(digest,'838931209f020901da550d11c2b6bc75f4ad1e7c78b6f6b1b48a74ca61eee92c')
const E=await environment({archive,out,upgradeFrom:{archive:original,cli:process.env.KUN_LEGACY_DSH_CLI},reply:()=>({content:'Original reply · 原文'})})
try{
  for(const name of ['lib/client.js','lib/index.js','package.json','README.md','cordis.patch.yml','Kun-auto.svg','locale/en.json','locale/zh.json']){
    const actual=await readFile(join(E.profile,'node_modules/dsh-kun',name))
    assert.equal(sha(actual),sha(execFileSync('tar',['-xOf',original,'package/'+name])))
  }
  await E.start()
  await E.open()
  await E.button('No').click()
  const {active}=await E.snapshot()
  const workspaceId=await E.makeProject()
  const id=randomUUID()
  const text='历史正文 {0} · Task inbox'
  await E.kun('send',{message:{chatId:active,id,text,mode:'queue'}})
  await until('original reply',async()=> (await E.snapshot()).tasks.find(t=>t.id===id)?.status==='completed')
  const workflowId=randomUUID()
  await E.kun('workflow',{operation:{type:'create',id:workflowId,name:'任务收件箱',workspaceId,
    initial:{chatId:active,nodes:[{id:randomUUID(),x:0,y:0,title:'取消',workspaceId,prompt:'用户原文 · {0}',target:{kind:'new'},expect:'reply',delivery:true}],edges:[]}}})
  const before=await E.snapshot()
  const receipt=before.tasks.find(t=>t.id===id)
  assert.ok(receipt.evidence.replySeq)
  const events=async()=> (await E.events(active)).filter(e=>e.type==='user/message'||e.seq===receipt.evidence.replySeq)
  const history=await events()
  assert.ok(JSON.stringify(history).includes(text))
  E.check('Original Web chat, reply receipt and user workflow saved',{digest})
  await E.reset()
  await E.install(archive)
  await E.start()
  await E.open()
  const after=await E.snapshot()
  assert.equal(after.active,active)
  assert.deepEqual(after.chats,before.chats)
  assert.deepEqual(after.flows,before.flows)
  assert.deepEqual(after.tasks.find(t=>t.id===id)?.evidence,receipt.evidence)
  assert.deepEqual(await events(),history)
  assert.equal(E.requests,1)
  await E.page.getByRole('tab',{name:'Workflows',exact:true}).click()
  await E.page.locator('.kun-flow').getByText('取消',{exact:true}).first().waitFor()
  E.check('Original IDs, history, receipt and user names retained after upgrade')
  assert.deepEqual(E.proof.errors,[])
  E.proof.result='PASS'
}finally{
  await E.finish()
  await E.save('upgrade')
}
