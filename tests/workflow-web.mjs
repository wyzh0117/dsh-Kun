// Standalone editor acceptance. The fixture contains synthetic directory rows, drafts and run snapshots.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('..', import.meta.url))
const evidence = resolve(process.argv[2] ?? join(tmpdir(),'kun-workflow-evidence'))
const temporary = await mkdtemp(join(tmpdir(), 'kun-workflow-editor.'))
const fixture = `
  import { useState } from 'react';
  import { connectLocale } from './src/client/i18n.js';
  import { createRoot } from 'react-dom/client';
  import { WorkflowEditor } from './src/workflow/WorkflowEditor.js';
  import { applyWorkflowAction, emptyWorkflow, newWorkflowNode } from './src/workflow/model.js';
  const workspaces = [{ id: 'fixture', name: '示例项目' }, { id: 'other', name: '另一个示例项目' }];
  const sessions = ['前端修改','集成测试','已有校验会话'].map((title,i)=>({workspaceId:'fixture',id:['first','second','existing'][i],title}));
  window.actions=[];
  function Fixture() {
    const [active, switchLocale] = useState('zh-CN');
    window.switchLocale = switchLocale;
    connectLocale({ getSnapshot: () => ({ active }) });
    const [state, store] = useState({ workflows: [], templates: [], runs: [] });
    const [workflowId, onSelectWorkflow] = useState(null);
    const [tasks,addTasks]=useState([]);
    const [bindings,schedule]=useState([]);
    window.current=state;
    window.lifecycle=()=>{
      const task={...newWorkflowNode('work',0,0,'fixture'),title:'拟稿',prompt:'草拟',target:{kind:'existing',sessionId:'first'}};
      const original={...emptyWorkflow('main','发布','fixture'),version:1,nodes:[task]};
      const revised={...original,version:2,nodes:[{...task,prompt:'修订',title:'修订稿'}]};
      const child={...emptyWorkflow('part','核对','fixture'),version:1,nodes:[{...task,id:'verify',title:'校对'}]};
      const newer={...child,version:2,nodes:[{...child.nodes[0],title:'校对新版'}]};
      const attempt={id:'attempt',receiptId:'attempt',nodeId:task.id,status:'passed',number:1,sessionId:'first',startedAt:new Date().toISOString()};
      window.lifecycleActive=true;
      window.sent=[];
      addTasks([{id:attempt.id,acceptedSeq:1,ticketId:'ticket',sessionId:'first',workspaceId:'fixture',kind:'workflow',status:'completed'}]);
      schedule([{workflowId:'main'}]);
      store({workflows:[revised,newer],templates:[],versions:[original,child],runs:[
        {id:'ticket',workflowId:original.id,workflow:original,status:'running',attempts:[attempt],confirmations:[]}
      ]});
      onSelectWorkflow('main');
    };
    window.receiveRemoteEdit = kind => {
      const workflow = structuredClone(state.workflows.find(g => g.id === workflowId));
      if (kind === 'target') workflow.nodes[0].target = { kind:'existing', sessionId:'existing' };
      else workflow.edges[0].rule = '另一窗口的新条件';
      store(applyWorkflowAction(state,{type:'edit',workflowId,workflow},{workspaces,sessions}));
    };
    return <WorkflowEditor {...{ state, workflowId, workspaces, sessions, onSelectWorkflow, tasks, bindings }}
      onContinue={async (attemptId,text,id)=>{
        window.sent.push({id,text,attemptId});
        if(window.sent.length===1)throw Error('模拟接收回执丢失');
        const task={id,sessionId:'first',followUp:{attemptId},ticketId:'ticket',title:text,status:'accepted',acceptedSeq:2};
        addTasks(list=>[...list,task]);
        return task;
      }}
      onAutomation={id=>document.body.dataset.scheduled=id}
      onOpenSession={id => { document.body.dataset.opened = id; }}
      onAction={action => {
        window.actions.push(action.type);
        if (!window.lifecycleActive && ['start', 'pause', 'resume', 'retry', 'confirm-node', 'confirm-edge'].includes(action.type)) throw new Error('Editor-only fixture');
        store(applyWorkflowAction(state, action, { workspaces, sessions }));
      }} />;
  }
  createRoot(document.querySelector('main')).render(<Fixture />);
`
const checks = []
let browser
try {
  await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: fixture },
    bundle: true, jsx: 'automatic', platform: 'browser', outfile: join(temporary, 'fixture.js'),
  })
  const styles = await readFile(join(root, 'src/workflow/workflow.css'), 'utf8')
  await writeFile(join(temporary, 'index.html'), `<!doctype html><html lang="zh"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Kun 编辑器独立测试</title>
    <style>body{font:14px system-ui;margin:12px}.kun{
      --kun-fg:#22262b;--kun-bg:#f6f7fa;--kun-panel:#fff;--kun-muted:#566473;--kun-line:#d7dce3;
      --kun-accent:#346dbe;--kun-good:#15743b;--kun-danger:#a52727;--kun-hover:#eff2f8
    }${styles}</style><main class="kun"></main></html>`)
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', error => {errors.push(error.message);console.error(error.message)})
  // A loopback document supplies a secure context for crypto.randomUUID.
  await page.route('http://127.0.0.1/editor',route=>route.fulfill({path:join(temporary,'index.html'),contentType:'text/html'}))
  await page.goto('http://127.0.0.1/editor')
  await page.addScriptTag({path:join(temporary,'fixture.js')})
  const dialog = page.getByRole('dialog')
  const button = name => page.getByRole('button', { name, exact: true })
  const dialogButton = name => dialog.getByRole('button', { name, exact: true })
  const save = async () => {
    await dialogButton('保存').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const menu = async label=>{await button('工作流操作').click();await button(label).click()}
  const canvas = page.getByRole('region', { name: '工作流画布' })
  const tasks = page.locator('[data-kun-node]')
  const task = title => canvas.getByRole('group', { name: title, exact: true })
  const workflows = page.getByLabel('选择工作流')

  const blank = '拖入会话，或在聊天中描述工作流'
  await canvas.getByText(blank).waitFor()
  const dropSession = async (id,x,y)=>{
    const transfer=await page.evaluateHandle(id=>{const data=new DataTransfer();data.setData('application/x-dsh-session',id);return data},id)
    await canvas.dispatchEvent('drop',{dataTransfer:transfer,clientX:x,clientY:y})
    await transfer.dispose()
  }
  await dropSession('existing',400,190)
  await task('已有校验会话').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.actions),['create'])
  const starter=await workflows.inputValue()
  await button('＋ 新建工作流').click()
  assert.equal(await dialog.locator('input,textarea,select').count(),1)
  await dialog.getByLabel('名称',{exact:true}).fill('版本复核流程')
  await save()
  await canvas.getByText(blank).waitFor()
  const mainId=await workflows.inputValue()
  assert.deepEqual(await page.evaluate(()=>window.actions),['create','create'])
  assert.equal(await button('模板').count()+await button('＋ 任务').count()+await button('平移').count(),0)
  await dropSession('first',360,260)
  await task('前端修改').waitFor()
  assert.equal(await dialog.count(),0)
  await button('运行').click()
  assert.equal(await dialogButton('确认运行').isDisabled(),true)
  await dialogButton('返回编辑').click()
  await button('编辑 前端修改').click()
  await dialog.getByLabel('任务要求').fill('更新界面')
  const beforeLanguage = await page.evaluate(()=>({actions: window.actions, state: window.current}))
  await page.evaluate(()=>window.switchLocale('en'))
  await dialogButton('Save').waitFor()
  assert.equal(await dialog.getByLabel('Task instructions').inputValue(),'更新界面')
  assert.equal(await dialog.getByLabel('Task name').inputValue(),'前端修改')
  assert.equal(await dialog.locator('select option[value="auto"]').textContent(),'Let Kun choose')
  assert.equal(await dialog.locator('select option[value="session:first"]').textContent(),'前端修改')
  assert.deepEqual(await page.evaluate(()=>({actions: window.actions, state: window.current})),beforeLanguage)
  await page.evaluate(()=>window.switchLocale('zh-CN'))
  assert.equal(await dialog.getByLabel('任务要求').inputValue(),'更新界面')
  checks.push('切换中英文后编辑对话框、未保存文案、原会话和工作流状态保持不变')
  await save()
  const board=await canvas.boundingBox()
  const out=await button('前端修改 输出端口').boundingBox()
  await page.mouse.move(out.x+6,out.y+6)
  await page.mouse.down()
  await page.mouse.move(board.x+board.width-140,board.y+105,{steps:10})
  await page.mouse.up()
  assert.equal(await dialog.count(),0)
  await dropSession('second',1030,250)
  await button('编辑 集成测试').click()
  await dialog.getByLabel('任务要求').fill('检查界面')
  await dialog.locator('summary').click()
  await dialog.getByLabel('通过条件').selectOption('test')
  await dialog.getByLabel('核验命令（与原生命令完全匹配）').fill('npm run test:integration')
  await save()
  await button('前端修改 输出端口').dragTo(button('集成测试 输入端口'))
  await canvas.locator('[data-kun-edge]').waitFor()
  checks.push('两种空白画布，纯名称创建、拖入直接落节点、缺任务要求不可运行、端口拖空与连线')
  await button('运行').click()
  await dialog.getByText(/收到回复即可继续/).waitFor()
  assert.match(await dialog.innerText(),/原始测试命令结果/)
  await dialogButton('返回编辑').click()
  const move = async (x,y,dx,dy) => {
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+dx,y+dy,{ steps: 12 })
    await page.mouse.up()
  }
  await task('前端修改').dblclick({position:{x:54,y:12}})
  assert.equal(await dialog.getByLabel('任务名称').inputValue(),'前端修改')
  await dialogButton('取消').click()
  await canvas.dblclick({ position: {x: board.width / 2, y: board.height - 60} })
  assert.equal(await dialog.count(),0)
  assert.equal(await tasks.count(),2)
  await page.keyboard.down('Shift')
  await move(board.x+8,board.y+56,board.width-16,board.height-112)
  await page.keyboard.up('Shift')
  await canvas.getByText('已选 2 项').waitFor()
  assert.equal(await canvas.locator('.kun-flow-selected').count(),2)
  await mkdir(evidence, {recursive:true})
  await page.locator('main').screenshot({ path: join(evidence,'workflow-editor-selected.png') })
  const boxes=()=>tasks.evaluateAll(list=>list.map(node=>node.getBoundingClientRect().toJSON()))
  const initial=await boxes()
  await move(initial[0].x+initial[0].width/2,initial[0].y+12,10,22)
  const moved=await boxes()
  for (let i=0;i<2;i++) {
    assert.ok(Math.abs(moved[i].x-initial[i].x-10)<2)
    assert.ok(Math.abs(moved[i].y-initial[i].y-22)<2)
  }
  await button('撤销画布编辑').click()
  assert.deepEqual(await boxes(),initial)
  await page.mouse.move(board.x+board.width/2,board.y+board.height/2)
  await page.mouse.wheel(0,100)
  await page.waitForFunction(width=>document.querySelector('[data-kun-node]').getBoundingClientRect().width < width,initial[0].width)
  const zoomed=await boxes()
  await move(board.x+50,board.y+95,25,28)
  const panned=await boxes()
  assert.ok(Math.abs(panned[0].x-zoomed[0].x-25)<2)
  assert.ok(Math.abs(panned[0].y-zoomed[0].y-28)<2)
  await button('适应画布').click()
  assert.deepEqual(await boxes(),initial)
  checks.push('实际双击任务和空白、框选两项后一起拖动与撤销、滚轮缩放、平移和恢复')

  const wire = page.getByRole('button', { name: '前端修改 → 集成测试 · 所有必要上游通过' })
  const line=()=>canvas.locator('[data-kun-edge]').first()
  for (const [condition,label] of [['finish','结束后'],['any','任一通过'],['failure','失败后'],['success','通过后']]) {
    await line().press('Enter')
    await dialog.getByLabel('触发条件').selectOption(condition)
    await save()
    assert.equal(await line().textContent(),label)
    assert.equal(await line().getAttribute('data-wire-kind'),condition==='failure'?'failure':'normal')
  }
  await line().press('Enter')
  await dialog.getByLabel('触发条件').selectOption('rework')
  await dialog.getByLabel('最多轮次').fill('4')
  await dialog.locator('[name=transfer][value=reply]').check()
  await dialog.locator('[name=retryTransfer][value=files]').check()
  await save()
  assert.equal(await canvas.locator('[data-wire-kind=rework]').count(),2)
  await button('修复后复测').press('Enter')
  assert.equal(await dialog.getByLabel('最多轮次').inputValue(),'4')
  assert.equal(await dialog.locator('[name=retryTransfer][value=files]').isChecked(),true)
  await dialogButton('取消').click()
  await button('失败后修复').press('Enter')
  assert.equal(await dialog.locator('[name=transfer][value=reply]').isChecked(),true)
  await dialog.getByLabel('触发条件').selectOption('success')
  await save()
  assert.equal(await canvas.locator('[data-wire-kind=rework]').count(),0)
  assert.equal(await canvas.locator('[data-kun-edge]').count(),1)
  await wire.press('Enter')
  await dialog.getByLabel('触发条件').selectOption('custom')
  await dialog.getByLabel('满足什么条件后继续？').fill('界面改动已核对')
  await dialog.getByRole('checkbox',{name:'交付文件'}).check()
  await save()
  const custom = page.getByRole('button', { name: '前端修改 → 集成测试 · 自定义条件' })
  assert.equal(await custom.count(), 1)
  await button('撤销画布编辑').click()
  assert.equal(await wire.count(), 1)
  await button('重做画布编辑').click()
  assert.equal(await custom.count(), 1)
  await task('集成测试').press('Space')
  await task('前端修改').press('Shift+Space')
  await button('连线').click()
  await page.getByRole('alert').getByText('连线会造成循环依赖').waitFor()
  await button('取消选择').click()
  checks.push('自定义条件、选择交付文件、撤销重做和阻止有环连线')

  assert.equal(await button('撤销画布编辑').isEnabled(),true)
  await button('编辑 前端修改').click()
  await dialog.getByLabel('任务名称').fill('旧窗口的输入')
  await page.evaluate(()=>window.receiveRemoteEdit('target'))
  await dialog.getByText(/工作流已更新/).waitFor()
  assert.equal(await dialogButton('保存').isDisabled(),true)
  assert.equal(await dialog.getByLabel('任务名称').inputValue(),'旧窗口的输入')
  await dialogButton('取消').click()
  assert.equal(await button('撤销画布编辑').isEnabled(),false)
  await button('编辑 前端修改').click()
  assert.equal(await dialog.getByLabel('执行对象').inputValue(),'session:existing')
  await dialogButton('取消').click()
  await custom.press('Enter')
  await page.evaluate(()=>window.receiveRemoteEdit('rule'))
  await dialog.getByText(/工作流已更新/).waitFor()
  assert.equal(await dialogButton('保存').isDisabled(),true)
  await dialogButton('取消').click()
  await custom.press('Enter')
  assert.equal(await dialog.getByLabel('满足什么条件后继续？').inputValue(),'另一窗口的新条件')
  await dialogButton('取消').click()
  await button('取消选择').click()
  checks.push('模拟另一窗口改接收方和条件，旧节点/连线表单不能覆盖，旧撤销不可用')

  await dropSession('existing',700,286)
  await button('已有校验会话').click()
  assert.equal(await page.locator('body').getAttribute('data-opened'),'existing')
  await button('整理布局').click()
  await button('适应画布').click()
  await menu('定时运行')
  assert.equal(await page.locator('body').getAttribute('data-scheduled'),mainId)
  await menu('复制工作流')
  await save()
  const copiedId=await workflows.inputValue()
  assert.notEqual(copiedId,mainId)
  await button('编辑 前端修改').click()
  assert.equal(await dialog.getByLabel('执行对象').inputValue(),'new')
  await dialogButton('取消').click()
  await menu('重命名')
  await dialog.getByLabel('名称',{exact:true}).fill('独立工作流')
  await save()
  await workflows.selectOption(mainId)
  assert.equal(await workflows.locator('option:checked').textContent(),'版本复核流程')
  await page.getByText('嵌入工作流',{exact:true}).click()
  await page.locator('.kun-flow-subflow-picker').getByText('独立工作流').dragTo(canvas)
  await task('独立工作流').waitFor()
  await task('独立工作流').getByRole('button',{name:'独立工作流',exact:true}).click()
  assert.equal(await tasks.count(),3)
  await page.getByRole('navigation',{name:'工作流层级'}).getByText('版本复核流程').click()
  assert.equal(await tasks.count(),4)
  await workflows.selectOption(copiedId)
  await menu('删除工作流')
  assert.match(await dialog.innerText(),/仍在引用的工作流.*版本复核流程/)
  await dialogButton('确认删除').click()
  await workflows.selectOption(mainId)
  await task('独立工作流').waitFor()
  await workflows.selectOption(starter)
  await menu('删除工作流')
  await dialogButton('确认删除').click()
  await workflows.selectOption(mainId)
  checks.push('五类触发、互换普通线和双向返工、分别交接、定时入口、复制隔离、嵌入删除保留子版本')
  for (const [width,height] of [[1280,800],[390,270],[390,840]]) {
    await page.setViewportSize({width,height})
    const trigger=button('工作流操作')
    const pop=page.locator('.kun-flow-menu')
    // The previous open leaves its inline position in place. Wait for the
    // positioning handler on this open before measuring after a resize.
    await pop.evaluate(el=>{
      window.menuReady=new Promise(resolve=> {
        function opened(event) {
          if (event.newState!=='open') return
          el.removeEventListener('toggle',opened)
          resolve(true)
        }
        el.addEventListener('toggle',opened)
      })
    })
    await trigger.press('Enter')
    await pop.waitFor()
    await page.waitForFunction(()=>window.menuReady)
    await page.waitForFunction(()=>document.querySelector('.kun-flow-menu').style.left)
    const rect=await pop.boundingBox()
    assert.ok(rect.x>=0 && rect.y>=0 && rect.x+rect.width<=width && rect.y+rect.height<=height,JSON.stringify({width,height,rect}))
    await button('删除工作流').focus()
    await page.keyboard.press('Escape')
    await pop.waitFor({state:'hidden'})
    assert.equal(await trigger.evaluate(el=>document.activeElement===el),true)
  }
  checks.push('工作流菜单宽、窄、矮窗口可达，Escape 后焦点回到触发按钮')
  await page.setViewportSize({width:1280,height:800})
  await mkdir(evidence, { recursive: true })
  await button('适应画布').click()
  await page.locator('main').screenshot({ path: join(evidence, 'workflow-editor-wide.png') })
  await page.setViewportSize({ width: 390, height: 840 })
  await button('适应画布').click()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await button('编辑 前端修改').click()
  assert.equal(await dialog.getByLabel('任务名称').inputValue(), '前端修改')
  const narrowDialog = await dialog.boundingBox()
  assert.ok(narrowDialog && narrowDialog.width < 390)
  await dialogButton('取消').click()
  await page.locator('main').screenshot({ path: join(evidence, 'workflow-editor-narrow.png') })
  checks.push('390px 窄屏画布及编辑对话框可用，页面没有横向溢出')
  await page.setViewportSize({width:1280,height:800})
  await page.evaluate(()=>window.lifecycle())
  await task('修订稿').waitFor()
  const runs=page.getByLabel('查看运行记录')
  await runs.selectOption('ticket')
  await button('编辑 拟稿').click()
  assert.equal(await dialog.getByLabel('任务名称').isDisabled(),true)
  await dialog.getByText('继续原任务',{exact:true}).click()
  await dialog.getByLabel('补充说明').fill('补充术语')
  await dialogButton('发送到原会话').click()
  await dialog.getByText('模拟接收回执丢失').waitFor()
  await dialogButton('发送到原会话').click()
  await dialog.getByRole('region',{name:'原委托续办记录'}).getByText('补充术语').waitFor()
  const sent=await page.evaluate(()=>window.sent)
  assert.equal(sent.length,2)
  assert.deepEqual(sent[0],sent[1])
  assert.equal(sent[0].attemptId,'attempt')
  assert.equal((await page.evaluate(()=>window.current.runs)).length,1)
  await dialogButton('重新执行').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>window.current.runs[0].retries),['work'])
  await runs.selectOption('')
  await button('再次运行').click()
  assert.equal(await dialog.getByLabel('运行版本').inputValue(),'2')
  await dialogButton('确认运行').click()
  await dialog.waitFor({state:'hidden'})
  const entries=await page.evaluate(()=>window.current.runs)
  assert.equal(entries.length,2)
  assert.equal(entries[0].workflow.version,2)
  assert.notEqual(entries[0].id,'ticket')
  assert.equal(entries[1].workflow.version,1)
  await menu('删除工作流')
  assert.equal(await dialogButton('确认删除').isDisabled(),true)
  assert.match(await dialog.innerText(),/定时绑定/)
  assert.equal(await dialogButton('停止本次运行').count(),2)
  await dialogButton('取消').click()
  checks.push('合成运行 · 从旧版本续办、回执不明时复用请求标识、重做保留原运行、另跑使用现行版，删除同时提示定时与在途工作')
  await page.getByText('嵌入工作流',{exact:true}).click()
  const picker=page.locator('.kun-flow-subflow-picker')
  await picker.getByLabel('嵌入版本 · 核对').selectOption('1')
  await picker.getByRole('button',{name:'核对',exact:true}).click()
  await task('核对').waitFor()
  await button('编辑 核对').click()
  assert.match(await dialog.innerText(),/已固定「核对」v1/)
  const childVersion=()=>page.evaluate(()=>window.current.workflows.find(g=>g.id==='main').nodes[1].target.workflow)
  const oldChild=await childVersion()
  await dialogButton('使用来源流程的新版本').click()
  await dialog.waitFor({state:'hidden'})
  const upgraded=await childVersion()
  assert.equal(upgraded.origin.version,2)
  assert.equal(upgraded.nodes[0].id,oldChild.nodes[0].id)
  assert.equal(upgraded.nodes[0].title,'校对新版')
  assert.equal(await page.evaluate(()=>window.current.runs[0].workflow.nodes.length),1)
  checks.push('选择历史版本嵌入，查看固定版本并主动升级，节点身份稳定且在途快照未改')
  assert.deepEqual(errors, [])
  const result = {
    scope: '独立 React 编辑器，合成目录、草稿及运行快照。未连接 DSH，未执行真实派发、模型调用或定时任务。',
    browser: 'Headless Chromium ' + browser.version(),
    command: 'node tests/workflow-web.mjs',
    result: 'PASS',
    checks,
    evidence: ['workflow-editor-selected.png', 'workflow-editor-wide.png', 'workflow-editor-narrow.png'],
  }
  await writeFile(join(evidence, 'workflow-editor-result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(result.checks.join('\n'))
} finally {
  await browser?.close()
  await rm(temporary, { recursive: true, force: true })
}
