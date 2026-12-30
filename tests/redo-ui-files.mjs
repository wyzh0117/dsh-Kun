// Real installed Web renderer. Only the model responses and the contents of
// the disposable project's two files are synthetic.
import assert from 'node:assert/strict'
import {readFile,rename,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {environment,until,sha} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const started=Date.now()
const paths=['record.md','blob.bin']
let workspaceId,sessionId,stage=''
const reply=async body=>{
  const messages=body.messages??[]
  const user=messages.findLastIndex(m=>m.role==='user' && /UI_(?:FILE|PRESENT)_[12]/.test(text(m.content)))
  const [,op,v]=text(messages[user]?.content).match(/UI_(FILE|PRESENT)_([12])/)??[]
  const tool=messages.slice(user+1).find(m=>m.role==='tool')
  if (op==='FILE') return tool ? {content:'请查收 [第'+v+'次记录](record.md) 和 [第'+v+'次二进制](blob.bin)。'} :
    v==='2'?call('kun_dispatch',{workspaceId,sessionId,selection:'原件执行者',title:'第2次交付',text:'UI_PRESENT_2 交付项目中 record.md 与 blob.bin 两个现有文件。'}):
    call('kun_author_workflow',{workspaceId,name:'首版原件工作流',start:true,nodes:[
      {id:'deliver',title:'第1次交付',sessionId,prompt:'UI_PRESENT_1 交付项目中 record.md 与 blob.bin 两个现有文件。',
        expect:'file',requiredFiles:paths,delivery:true}]})
  if (op==='PRESENT') return tool ? {content:'已交付 [记录](record.md) 和 [二进制](blob.bin)。'} :
    call('present',{files:paths.map(path=>({path,description:'合成文件 '+path}))})
  return {content:'收到。'}
}
const E=await environment({archive,out,language:'zh',reply})
const {check,button,input,snapshot}=E
const step=name=>{stage=name;console.log('→',name)}
const versions=[1,2].map(v=>[Buffer.from('# 版本 '+v+'\n原件记录 '+v+'\n'),Buffer.from([0,3,v,255,0,127,198,v,0])])
try {
  step('T24 准备同名交付')
  await E.start()
  E.page.setDefaultTimeout(20000)
  await E.open()
  await button('否').click()
  const active=(await snapshot()).active
  workspaceId=await E.makeProject()
  sessionId=await E.create(workspaceId,'原件执行者')
  for(const v of [1,2]) {
    for(const [index,path] of paths.entries()) await writeFile(join(E.project,path),versions[v-1][index])
    await input().fill('UI_FILE_'+v+' 请让原件执行者提交 record.md 与 blob.bin。')
    await input().press('Enter')
    const task=await until('第'+v+'次完整交付',async()=>(await snapshot()).tasks.find(t=>
      t.kind===(v===1?'workflow':'dispatch')&&t.title==='第'+v+'次交付'&&t.status==='completed'&&t.evidence?.files.filter(f=>f.digest).length===2))
    await E.settled(active)
    await E.settled(sessionId)
    assert.equal(task.sessionId,sessionId)
    check('原生 present 后已留存两份原件 · 第'+v+'次',{digests:task.evidence.files.map(f=>f.digest)})
  }
  for (const path of paths) await rename(join(E.project,path),join(E.project,path+'.moved'))
  step('T24 移走源文件并重启')
  await E.reset()
  await E.start()
  E.page.setDefaultTimeout(20000)
  await E.open()
  const {page}=E
  const dialog=page.locator('dialog[open]').last()
  const close=async()=>{await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})}
  const download=async(v,index,as)=>{
    await button('下载原件',dialog).waitFor()
    const name=as?'导出-'+v+'-'+paths[index]:paths[index]
    if(as) {
      await button('另存为',dialog).click()
      await dialog.getByLabel('另存文件名').fill(name)
    }
    const [file]=await Promise.all([page.waitForEvent('download'),button(as?'确认另存':'下载原件',dialog).click()])
    assert.equal(file.suggestedFilename(),name)
    const bytes=await readFile(await file.path())
    assert.deepEqual(bytes,versions[v-1][index])
    check(stage+' · 第'+v+'次 '+name,{sha256:sha(bytes),bytes:bytes.length})
  }
  const link=(v,i,where=E.viewport())=>where.getByText('第'+v+'次'+(i?'二进制':'记录'),{exact:true}).first()
  step('T24 聊天正文链接')
  for (const [v,i] of [[1,0],[2,1]]) {
    const target=link(v,i)
    await target.click()
    await download(v,i,false)
    await close()
  }
  step('T24 任务收件箱回查另存')
  for(const [v,i] of [[2,0],[1,1]]) {
    await button('任务收件箱').click()
    await button(/^已结束/,dialog).click()
    const group=dialog.locator('.kun-request-group').filter({hasText:'第'+v+'次交付'})
    await button('查看原件',group).click()
    await dialog.locator('.kun-entry').filter({hasText:paths[i]}).click()
    await download(v,i,true)
    await close()
  }
  step('T24 工作流单次运行记录')
  const tabs=page.locator('[data-conversation-tabs]')
  await tabs.getByRole('tab',{name:'工作流',exact:true}).click()
  const runs=page.getByLabel('查看运行记录')
  await runs.selectOption({index:1})
  await button('blob.bin',page.locator('.kun-flow .kun-flow-trajectory')).click()
  await download(1,1,false)
  await close()
  await tabs.getByRole('tab',{name:'对话',exact:true}).click()
  step('T24 历史对话正文链接')
  await button('开启新对话').click()
  await button('确认开启',dialog).click()
  await until('归档完成',async()=>(await snapshot()).active!==active)
  await button(/^更多操作$|^More actions$/).click()
  await page.getByText('历史对话',{exact:true}).last().click()
  await dialog.locator('[draggable=true] button').first().click()
  await link(1,0,dialog).click()
  await download(1,0,false)
  await button('引用文件',dialog).click()
  step("T24 草稿中的历史文件引用")
  await page.locator('.kun-reference-chip').filter({hasText:paths[0]}).waitFor()
  await button('查看引用原件 · record.md').or(page.getByTitle('查看引用原件 · record.md')).first().click()
  await download(1,0,false)
  check('T24 历史原件能转入当前草稿并回查')
  assert.deepEqual(E.proof.errors,[])
} catch(error) {
  E.proof.errors.push(E.safe(stage+' · '+error.message).slice(0,500))
  if(E.page) await E.shot('files-failure',stage).catch(()=>{})
  throw Error(E.safe(stage+' · '+error.message))
} finally {
  E.proof.elapsedMs=Date.now()-started
  E.proof.requests=E.requests
  try {await E.finish()} finally {await E.save('redo-ui-files')}
}
