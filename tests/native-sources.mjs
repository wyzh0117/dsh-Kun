// node tests/native-sources.mjs <archive.tgz> <output-directory> --desktop|--web [--timed]
// Real DSH schedules and Kun event outlet. The publisher and tool choices are synthetic.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { installAdapter, verifySources, checkPersistence } from './sources-web.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { environment, until } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'
const monitor='请帮我监测没有事件接口的隔离项目每次构建的结果，先告诉我可选方式。'

export async function runSources(archive,out,mode='--web',scope) {
  const started=Date.now()
  assert.ok(archive && out && ['--desktop','--web'].includes(mode))
  const title='隔离项目构建提醒'
  const setup='请为当前对话创建原生自动化任务，每分钟提醒一次，共四次，只发送测试标记。'
  const tick='KUN_SCHEDULE_TICK'
  const subject='隔离项目的构建结果'
  const reason='该项目未提供构建事件接口。'
  let created=0
  function reply({messages,tools}) {
    const i=messages.findLastIndex(m=>m.role==='user' && [setup,tick,monitor].some(key=>text(m.content).includes(key)))
    const prompt=text(messages[i]?.content)
    if (prompt.includes(tick)) return {content:'已收到隔离项目定时提醒。'}
    if (messages.slice(i+1).some(m=>m.role==='tool'))
      return {content:prompt.includes(monitor)?'请选择监测方式。':'已调用原生自动化任务。'}
    const has=name=>tools?.some(t=>t.function?.name===name)
    if (prompt.includes(monitor) && has('kun_monitoring_options'))
      return call('kun_monitoring_options',{subject,reason,evidence:monitor})
    if (prompt.includes(setup) && has('schedule_create')) {
      created++
      const first=new Date(Date.now()+35000).toISOString().slice(0,19).replace(/[-:]/g,'')+'Z'
      return call('schedule_create',{title,prompt:tick,rrule:'DTSTART:'+first+'\nRRULE:FREQ=MINUTELY;COUNT=4',target:'this_session'})
    }
    return {content:'受控响应。'}
  }
  const E=await environment({archive,out,language:'zh',desktop:mode==='--desktop',reply,width:1280,height:820})
  const {button,shot,check,snapshot,api,rpc,input}=E
  const dialog=name=>E.page.getByRole('dialog',{name,exact:true})
  const catalog=()=>rpc('schedule/catalog')
  const open=async()=>{
    E.page.setDefaultTimeout(20000)
    await E.open()
    if ((await snapshot()).index===undefined) await button('否').click()
    await input().waitFor()
  }
  async function sources() {
    const toggle=E.page.locator('[id^=dsh-session-panel-toggle-]:visible').first()
    if (await toggle.getAttribute('aria-expanded')!=='true') await toggle.click()
    await button('信息源',E.page.locator('aside[data-session-panel]:visible')).click()
    await dialog('信息源').waitFor()
  }
  async function clearInput() {
    await input().press('ControlOrMeta+a')
    await input().press('Backspace')
    await until('空草稿',async()=>!(await input().innerText()).trim())
  }
  async function send(value) {
    await input().fill(value)
    await input().press('Enter')
    return until('Kun 回复',async()=>{
      const task=(await snapshot()).tasks.find(t=>t.title===value)
      if (task?.status==='failed') throw Error('未完成 '+value)
      return task?.status==='completed' && task
    })
  }
  async function verifyOptions() {
    const task=await send(monitor)
    assert.equal(task.monitoring?.subject,subject)
    const count=(await snapshot()).tasks.length
    const calls=E.requests
    const panel=dialog('选择监测方式')
    const choose=async()=>{
      await button('选择监测方式').click()
      await panel.getByText(reason).waitFor()
      assert.match(await panel.innerText(),/消耗模型额度.*来源权限/s)
      assert.match(await panel.innerText(),/维护.*读取权限/s)
    }
    const draft='只在出现失败时通知'
    await input().fill(draft)
    await choose()
    await shot('c20-08-monitor','三种选择和各自的调用费用、维护与权限说明。')
    await button('取消',panel).click()
    assert.equal(await input().innerText(),draft)
    await shot('c20-09-cancel','取消后保留原草稿。')
    await choose()
    await button(/^定期让模型检查/,panel).click()
    await E.page.getByText(/已保留当前草稿及接收者/).waitFor()
    assert.equal(await input().innerText(),draft)
    for (const [label,pattern,id] of [[/^定期让模型检查/,/自动化任务定期让模型检查/,'10-periodic'],[/^开发专用插件/,/开发专用 DSH 插件/,'11-plugin']]) {
      await clearInput()
      await choose()
      await button(label,panel).click()
      await until('监测草稿',async()=>pattern.test(await input().innerText()))
      assert.ok((await input().innerText()).includes(subject))
      await shot('c20-'+id,'选中方案仅生成草稿，等待用户确认。')
    }
    await clearInput()
    assert.equal((await snapshot()).tasks.length,count)
    assert.equal(E.requests,calls)
    assert.deepEqual(await catalog(),[])
    check('S01 监测取消和草稿冲突均保留输入，两个选项均不自动执行',{extraModelCalls:0,newTasks:0,newSchedules:0})
  }
  async function schedulePanel() {
    await sources()
    await button('自动化任务',dialog('信息源')).click()
    await E.page.getByText(title,{exact:true}).first().waitFor()
  }
  async function verifySchedule() {
    const {active}=await snapshot()
    await send(setup)
    assert.equal(created,1)
    const list=await catalog()
    assert.equal(list.length,1)
    const [task]=list
    assert.equal(task.title,title)
    assert.equal(task.status,'active')
    assert.equal(task.target.sessionId,active)
    const history=async()=>(await api('schedule/history',{id:task.id,limit:10})).records
    assert.equal((await history()).length,0)
    await schedulePanel()
    await shot('c20-12-schedule','从 Kun 信息源进入 DSH 原生自动化任务，首次运行尚未到期。')
    const first=Date.parse(task.scheduledAt)
    await E.reset()
    const offline=Date.now()
    assert.ok(offline<first)
    const second=first+60000
    console.log('隔离 Host 已停止，等待错过两个原生触发时间。')
    await delay(second+1500-Date.now())
    const restart=Date.now()
    await E.start()
    await open()
    assert.equal((await snapshot()).active,active)
    const receipt=await until('补发最新一次',async()=>(await history())[0])
    assert.equal(Date.parse(receipt.scheduledAt),second)
    assert.ok(Date.parse(receipt.deliveredAt)>=restart)
    assert.equal(receipt.targetSessionId,active)
    assert.equal(receipt.prompt,tick)
    await E.settled(active)
    const deliveries=(await E.events(active)).filter(e=>e.type==='user/message' && e.data.source?.kind==='schedule')
    assert.deepEqual(deliveries.map(e=>e.data.id),[receipt.messageId])
    assert.equal((await history()).length,1)
    assert.equal(Date.parse((await api('schedule/view',{id:task.id})).scheduledAt),first+120000)
    await E.page.getByText('已收到隔离项目定时提醒。',{exact:true}).first().waitFor()
    await shot('c20-13-delivery','重启后原 Kun 对话只收到最近一次到期提醒。')
    await schedulePanel()
    await shot('c20-14-resumed','重启后同一自动化任务按下一次时间继续。')
    assert.equal((await api('schedule/edit',{id:task.id,action:'delete'})).deleted,true)
    assert.deepEqual(await catalog(),[])
    check('S01 原生定时在离线跨两次后仅补最近一次，删除后目录为空',
      {offline,first,second,restart,deliveredAt:receipt.deliveredAt,deliveries:deliveries.length,matchedMessage:true})
  }
  try {
    await E.start()
    await open()
    assert.deepEqual((await snapshot()).sources,[])
    await sources()
    await dialog('信息源').getByText('暂无事件').waitFor()
    assert.equal(await dialog('信息源').locator('.kun-sources-entry').count(),0)
    check('T14 无适配器时信息源不展示专属占位')
    if (scope==='--timed') {
      await button('关闭',dialog('信息源')).click()
      await verifySchedule()
    } else {
      await E.reset()
      const removeAdapter=await installAdapter(E)
      await E.start()
      await open()
      await verifySources(E,{sources,clearInput})
      await verifyOptions()
      if(scope==='--future') await checkPersistence(E,{sources,open,removeAdapter})
      else await verifySchedule()
    }
    assert.deepEqual(E.proof.errors,[])
  } catch(error) {
    const message=E.safe(error.message)
    E.proof.errors.push(message)
    if(E.page && !E.page.isClosed()) await shot('sources-failure','隔离窗口失败位置').catch(()=>{})
    console.error(message,E.safe(error.stack).split('\n').filter(line=>line.includes('native-sources.mjs')).slice(-2))
    process.exitCode=1
  } finally {
    E.proof.scope=scope??'all'
    E.proof.elapsedMs=Date.now()-started
    E.proof.requests=E.requests
    try {await E.finish()} finally {await E.save(scope==='--future'?'sources-integration':'sources-'+E.proof.kind)}
  }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) await runSources(...process.argv.slice(2))
