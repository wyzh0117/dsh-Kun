// Real Web and native tools, with a loopback provider and disposable unborn
// Git worktrees. No repository commits or external Git remotes are needed.
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {environment,sha,until} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const file='ledger.txt', sides=['A','B']
const title={A:'北仓核账',B:'南仓核账'}
const initial={A:'North: 170',B:'South: 261'}
const verified=side=>initial[side]+' verified\n'
const testCommand=side=>'test "$(cat ledger.txt)" = "'+verified(side).trim()+'"'
const gate=Promise.withResolvers(),arrivals=[]
let workspaceId,stage='准备合成工作树'
const reply=async({messages=[]})=>{
  const i=messages.findLastIndex(m=>m.role==='user' && /WORKTREE_(ASSIGN|BRANCH_[AB])/.test(text(m.content)))
  const prompt=text(messages[i]?.content)
  const side=prompt.match(/WORKTREE_BRANCH_([AB])/)?.[1]
  const count=messages.slice(i+1).filter(m=>m.role==='tool').length
  if(side) {
    if(!count) {
      arrivals.push({side,at:Date.now()})
      await gate.promise
      return call('bash',{command:'echo " verified" >> ledger.txt',description:'给本仓账本追加核对标记'})
    }
    if(count===1) return call('bash',{command:testCommand(side),description:'核对仓库、金额与标记'})
    if(count===2) return call('present',{files:[{path:file,description:title[side]+'原件'}]})
    return {content:'已核对并提交[本仓账本](./ledger.txt)。'}
  }
  if(prompt.includes('WORKTREE_ASSIGN')) {
    if(!count) return call('kun_author_workflow',{workspaceId,start:true,name:'双仓核账',nodes:sides.map(id=>({
      id,title:title[id],cwd:roots[id],prompt:'WORKTREE_BRANCH_'+id+' 给本仓 ledger.txt 追加核对标记，验证后交付。',
      expect:'test',testCommand:testCommand(id),testFiles:[file],writeFiles:[file],requiredFiles:[file],delivery:true,
    }))})
    return {content:'[北仓核账原件](<'+join(roots.A,file)+'>) 与 [南仓核账原件](<'+join(roots.B,file)+'>)。'}
  }
  return {content:'已收到。'}
}
const E=await environment({archive,out,reply,language:'zh'})
const roots={A:E.project,B:join(E.root,'south')}
const {proof,snapshot,button,input,check}=E
const step=name=>{stage=name;console.log('→',name)}
try {
  const git=(...args)=>E.cmd('git',['-C',roots.A,...args],{GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'})
  await git('init','--quiet','--initial-branch=north')
  await git('worktree','add','--quiet','--orphan','-b','south',roots.B)
  const trees=(await git('worktree','list','--porcelain','-z')).split('\0').filter(l=>l.startsWith('worktree ')).map(l=>l.slice(9))
  assert.deepEqual(trees,[roots.A,roots.B])
  for(const side of sides) await writeFile(join(roots[side],file),initial[side])
  await E.start()
  E.page.setDefaultTimeout(15000)
  await E.open()
  await button('否').click()
  const active=(await snapshot()).active
  const {workspace}=await E.api('workspace/create',{path:roots.A})
  workspaceId=workspace.workspaceId
  const mount=(...dirs)=>E.api('workspace/updateEnvironment',{environmentId:workspace.defaultEnvironmentId,
    resources:dirs.map(path=>({kind:'dir',path}))})
  await mount(roots.A,roots.B)
  assert.deepEqual((await snapshot()).workspaces.find(w=>w.id===workspaceId).paths,trees)
  step('D05 同一项目两棵 Git 工作树并行处理同名账本')
  await input().fill('WORKTREE_ASSIGN 请并行核对北仓与南仓两个工作目录里的 ledger.txt，各自追加核对标记、验证并提交原件。')
  await input().press('Enter')
  await until(stage,()=>sides.every(side=>arrivals.some(row=>row.side===side)),30000)
  for(const side of sides) assert.equal(await readFile(join(roots[side],file),'utf8'),initial[side])
  const barrier=Date.now()
  gate.resolve()
  const tasks=await until('两份原生交付回执',async()=>{
    const state=await snapshot()
    const attempts=state.flows.runs[0]?.attempts??[]
    const failed=attempts.find(a=>['blocked','finished','failed'].includes(a.status))
    if(failed) throw Error(failed.nodeId+' '+failed.status+' '+failed.result?.summary)
    return attempts.length===2 && attempts.every(a=>a.status==='passed') &&
      sides.map(id=>state.tasks.find(t=>t.title===title[id] && attempts.some(a=>a.id===t.id)))
  },45000)
  assert.notEqual(tasks[0].sessionId,tasks[1].sessionId)
  const results=[]
  for(const [index,task] of tasks.entries()){
    const side=sides[index], root=roots[side], expected=sha(verified(side))
    const exit=task.evidence.exits.find(e=>e.command===testCommand(side))
    const ref=task.evidence.files.find(f=>f.kind==='files')
    assert.equal(task.workspaceId,workspaceId)
    assert.deepEqual([task.cwd,exit.cwd,exit.code,ref.root],[root,root,0,root])
    assert.equal(exit.testFiles.find(f=>f.path===file).digest,expected)
    assert.equal(ref.digest,expected)
    assert.equal(await readFile(join(root,file),'utf8'),verified(side))
    results.push({side,session:task.sessionId,task:task.id,seq:ref.seq,cwd:E.safe(exit.cwd),command:exit.command,
      code:exit.code,tested:expected,original:ref.digest})
  }
  await E.settled(active)
  check(stage,{workspaceId,trees:trees.map(E.safe),arrivals,barrier,results})
  step('重排目录，覆盖两个同名文件后重启')
  await mount(roots.B,roots.A)
  const replacements={A:'North: 300 revised\n',B:'South: 400 revised\n'}
  for(const side of sides) await writeFile(join(roots[side],file),replacements[side])
  await E.reset()
  await E.start()
  const {page}=E
  page.setDefaultTimeout(15000)
  await E.open()
  assert.equal((await snapshot()).active,active)
  assert.deepEqual((await snapshot()).workspaces.find(w=>w.id===workspaceId).paths,[roots.B,roots.A])
  const dialog=page.locator('dialog[open]').last()
  const close=async()=>{await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})}
  const download=async(side,shot)=>{
    await button('下载原件',dialog).waitFor()
    await dialog.getByText('来源目录 · '+roots[side],{exact:true}).waitFor()
    await dialog.getByText(verified(side).trim(),{exact:true}).first().waitFor()
    if(shot) await E.shot(shot,stage)
    const [item]=await Promise.all([page.waitForEvent('download'),button('下载原件',dialog).click()])
    assert.equal(item.suggestedFilename(),file)
    const bytes=await readFile(await item.path())
    assert.deepEqual(bytes,Buffer.from(verified(side)))
    const current=await readFile(join(roots[side],file))
    assert.equal(current.toString(),replacements[side])
    check(stage,{side,source:E.safe(roots[side]),sha256:sha(bytes),current:sha(current),file})
  }
  for(const side of ['B','A']){
    step('D02 收件箱查看'+title[side]+'原件')
    await button('任务收件箱').click()
    await button(/^已结束/,dialog).click()
    const group=dialog.locator('.kun-request-group').filter({hasText:'双仓核账'})
    await group.waitFor()
    if(await group.getAttribute('open')===null) await group.locator('summary').click()
    const row=group.locator('.kun-request-inbox-item').filter({hasText:title[side]})
    await button('查看原件',row).click()
    await dialog.getByText('本仓账本',{exact:true}).first().click()
    await download(side,side==='B'?'south-inbox':undefined)
    await close()
  }
  step('D02 历史对话中取回南仓原件')
  await button('开启新对话').click()
  await button('确认开启',dialog).click()
  await until('对话已归档',async()=>(await snapshot()).active!==active)
  await button(/^更多操作$|^More actions$/).click()
  await page.getByText('历史对话',{exact:true}).last().click()
  await dialog.locator('[draggable=true] button').first().click()
  await dialog.getByText('南仓核账原件',{exact:true}).first().click()
  await download('B','south-history')
  step('D02 历史交付引用到新草稿后回查')
  await button('引用文件',dialog).click()
  await page.locator('.kun-reference-chip').filter({hasText:file}).waitFor()
  await button('查看引用原件 · '+file).or(page.getByTitle('查看引用原件 · '+file)).first().click()
  await download('B')
  assert.deepEqual(proof.errors,[])
  proof.passed=true
} catch(error){
  process.exitCode=1
  proof.error={stage,message:E.safe(error.message).slice(0,650)}
  console.error(proof.error)
  if(E.page) {
    const s=await snapshot().catch(()=>undefined)
    if(s) console.error(E.safe(JSON.stringify({arrivals,tasks:s.tasks.map(t=>[t.title,t.status,t.error]),
      attempts:s.flows.runs.flatMap(r=>r.attempts).map(a=>[a.nodeId,a.status,a.result?.summary])})).slice(-1300))
    await E.shot('directory-ui-failure',stage).catch(()=>{})
  }
} finally {
  gate.resolve()
  proof.requests=E.requests
  try { await E.finish() } finally { await E.save('directory-ui-web') }
}
