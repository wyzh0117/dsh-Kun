// Exercise the installed Web Host or macOS application through a disposable Profile.
// Only the renderer launched by this fixture is connected. No daily browser storage.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { tmpdir } from 'node:os'
import { fixture, next, text } from './requests-provider.mjs'
import { assertHost, fixturePreset, kunVersion, packageFiles } from './compatibility.mjs'
import { redactTestOutput } from './redact.mjs'

const installed = '/Applications/DeepSeek Harness.app/Contents'
const targetCLI = process.env.KUN_DSH_CLI || 'dsh'
const executable = join(installed, 'MacOS/DeepSeek Harness')
const execute = promisify(execFile)
export const sha = data => createHash('sha256').update(data).digest('hex')
export async function installedPackage(profile,archive) {
  const dir=join(profile,'node_modules','dsh-kun')
  const manifest=JSON.parse(await readFile(join(dir,'package.json'),'utf8'))
  assert.equal(manifest.icon, 'media/brand/Kun-auto.svg')
  assert.equal(manifest.version, kunVersion)
  const paths=(await execute('/usr/bin/tar',['-tzf',resolve(archive)])).stdout.trim().split('\n')
  assert.deepEqual(paths.sort(),packageFiles.map(name=>'package/'+name).sort())
  const files={}
  for (const name of packageFiles) {
    files[name]=sha(await readFile(join(dir,name)))
    const raw=await execute('/usr/bin/tar',['-xOf',resolve(archive),'package/'+name],{encoding:'buffer',maxBuffer:8*1024*1024})
    assert.equal(files[name],sha(raw.stdout))
  }
  return {build:sha(await readFile(archive)),version:manifest.version,files}
}
export async function until(label, check, timeout = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = await check()
    if (value) return value
    await pause(95)
  }
  throw Error('等待超时 · ' + label)
}

// Uses the public bundled initializer, like the real Desktop first run.
function initDesktop() {
  const { createRequire } = require('node:module')
  const { join } = require('node:path')
  const local = createRequire(join(process.argv[1], 'package.json'))
  const { initProfile, resolveProfileDir } = local('@deepseek-ai/dsh-app-boot')
  const { PROFILE_TEMPLATES } = local('@deepseek-ai/dsh-official-bundles')
  const profile = resolveProfileDir('desktop', process.env.DSH_HOME)
  require('node:assert/strict').equal(profile, join(process.cwd(), 'dsh', 'profiles', 'desktop'))
  initProfile(profile, [...PROFILE_TEMPLATES.web.bundles, '@deepseek-ai/dsh-desktop-host'])
}

export const sampleReply = '# 看板需求\n\n| 编号 | 状态 |\n| --- | --- |\n| T1 | 待办 |\n| T2 | 进行中 |\n| T3 | 完成 |\n\n- 共 3 项\n- 完成 1 项\n\n' +
  '~~~js\nconst count = tasks.filter(task => task.done).length\n~~~\n\n[需求说明](./requirements.md)'
export function controlled(body) {
  const prompt = text(body.messages?.findLast(m=>m.role==='user' && /表格|KUN_FIXTURE_/u.test(text(m.content)))?.content)
  if (prompt.includes('KUN_FIXTURE_')) return next(body)
  return {content: prompt.includes('表格') ? sampleReply : '已核对编程任务。'}
}
export async function environment({ archive, out, upgradeFrom, desktop = false, preset = 'standard', reply = controlled,
  setup, language = 'en', theme = 'light', width = 1440, height = 930, beforeStart, initial = true, systemFocus = false }) {
  assert.ok(archive && out)
  let cli = upgradeFrom?.cli ?? targetCLI
  archive = resolve(archive)
  out = resolve(out)
  await mkdir(out,{recursive:true})
  const root = await realpath(await mkdtemp(join(process.env.KUN_TEST_ROOT || tmpdir(), 'kun-host-')))
  const kind = desktop ? 'desktop' : 'web'
  const env = {
    PATH:process.env.PATH, HOME:join(root,'home'), TMPDIR:join(root,'tmp'), DSH_HOME:join(root,'dsh'),
    XDG_CONFIG_HOME:join(root,'config'), XDG_CACHE_HOME:join(root,'cache'), XDG_DATA_HOME:join(root,'data'),
    DSH_AGENTS_HOME:join(root,'agents'), DSH_TELEMETRY_DISABLED:'1', npm_config_cache:join(root,'npm'),
    ZDOTDIR:join(root,'home'), DSH_DESKTOP_UPDATE_JOURNAL_DIR:join(root,'update'),
  }
  const profile = join(env.DSH_HOME,'profiles',kind)
  const project = join(root,'mini-board')
  const cfg = join(profile,'cordis.patch.yml')
  const shell = join(root,'window-data')
  const proof = { kind, build:sha(await readFile(archive)), package:basename(archive), time:new Date().toISOString(),
    node:process.version, preset, theme, language, model:setup ? 'remote' : 'controlled', loads:[], screens:[], checks:[], errors:[] }
  const safe = v=>redactTestOutput(v).replaceAll(root,'<fixture>').replaceAll(archive,'<archive>')
    .replaceAll(process.env.HOME,'<home>').replace(/wss?:\/\/127\.0\.0\.1:[^\s]+/gu,'<debug>')
  const cmd = async (file,args,extra={}) => (await execute(file,args,{
    cwd:root, env:{...env,...extra}, maxBuffer:4*1024*1024,
  })).stdout
  let server, child, closed, browser, page, requests=0, binding, log=''
  let desktopWindow
  const check = (name,details={}) => { proof.checks.push({name,...details}); console.log('✓',name) }
  const install = async file => {
    cli = targetCLI
    await cmd(cli,['plugin','--profile',kind,'add',resolve(file)])
    proof.loads.push(await installedPackage(profile,file))
  }
  const reset = async () => {
    if (desktop && child?.exitCode===null && child.signalCode===null) {
      // Request a normal quit from the exact isolated application instance.
      const pid=child.pid
      const request=execute('/usr/bin/osascript',['-l','JavaScript','-e',
        'ObjC.import("AppKit");const app=$.NSRunningApplication.runningApplicationWithProcessIdentifier('+pid+');if(app && ObjC.unwrap(app.bundleIdentifier)==="com.deepseek.dsh") app.terminate'],{timeout:8000})
        .catch(()=>{})
      // A scheduled reminder or an in-flight test job causes a native
      // confirmation sheet. Confirm only this fixture's exact quit prompt.
      const done=await Promise.race([closed.then(()=>true),pause(900,false,{ref:false})])
      if (!done && child.exitCode===null && child.signalCode===null) {
        const quit=await execute('/usr/bin/swift',[fileURLToPath(new URL('./mac-quit.swift',import.meta.url)),String(pid),'confirm'],{timeout:7000}).catch(()=>undefined)
        if (quit?.stdout.trim()==='confirmed') proof.nativeQuitConfirmations=(proof.nativeQuitConfirmations??0)+1
      }
      await request
    } else if (child?.exitCode===null) child.kill('SIGTERM')
    if (closed) await Promise.race([closed,pause(12000,null,{ref:false}).then(()=>{throw Error('测试进程尚未退出 · '+child.pid)})])
    await browser?.close().catch(()=>{})
    browser = undefined
    child = undefined
    page = undefined
    closed = undefined
  }
  const finish = async () => {
    if (server) { server.close(); server.closeAllConnections() }
    await reset()
    await rm(root,{recursive:true,force:true})
    proof.cleaned = true
  }
  const shot = async (id,caption,channel=page) => {
    await channel.evaluate(()=>document.fonts.ready)
    const data = await channel.screenshot({path:join(out,id+'.png'),animations:'disabled',scale:'css'})
    proof.screens.push({id,caption,sha256:sha(data),width:await channel.evaluate(()=>innerWidth),height:await channel.evaluate(()=>innerHeight)})
  }
  async function resize(w,h) {
    if (!desktop) await page.setViewportSize({width:w,height:h})
    else {
      const desktopCommand = async args => JSON.parse((await execute('agent-desktop',
        ['--session','kun-r3',...args]).catch(e=>{ if (e.stdout) return e; throw e })).stdout)
      const locate = async () => {
        const {data} = await desktopCommand(['list-windows','--app','DeepSeek Harness'])
        return data?.find(item=>item.pid===child.pid && item.visible && (!desktopWindow || desktopWindow===item.id))
      }
      const current = await until('独立应用窗口',locate,15000)
      desktopWindow = current.id
      if (w>=1450 && current.bounds.x!==0) {
        // AX limits width at the visible right edge. Use the full display
        // for the dual-pane comparison without changing monitor scaling.
        await desktopCommand(['move-window','--window-id',desktopWindow,'--x','0','--y',String(current.bounds.y)])
      }
      if (current.bounds.width!==w || current.bounds.height!==h) {
        const reply = await desktopCommand(['resize-window','--window-id',desktopWindow,'--width',String(w),'--height',String(h)])
        const actual = await locate()
        if (!actual || !reply.ok && reply.error?.disposition.delivery==='not_delivered')
          throw Error('窗口大小未改变 · '+reply.error?.code)
        await until('窗口与视图同步',()=>page.evaluate(({width,height})=>innerWidth===width && innerHeight===height,actual.bounds))
      }
    }
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
  }
  async function start() {
    if (child) await reset()
    log = ''
    desktopWindow=undefined
    let address
    const front = async () => Number((await execute('/usr/bin/osascript',['-l','JavaScript','-e',
      'ObjC.import("AppKit");$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier'])).stdout)
    const previous = desktop ? await front() : undefined
    const launch=desktop ? [executable,['--user-data-dir='+shell,'--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--lang='+language]]
      : [cli,['--profile','web','--host','127.0.0.1','--port','0','--no-open']]
    await beforeStart?.({root,env,profile,cfg})
    child=spawn(...launch,{cwd:root,env,stdio:['ignore','pipe','pipe']})
    closed=once(child,'exit')
    for (const source of [child.stdout,child.stderr]) source.on('data',chunk=>{
      log=(log+chunk).slice(-10000)
      if (!address) address=log.match(desktop ? /ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+/i : /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
    })
    await until('启动 '+kind,()=>{
      if (child.exitCode!==null) throw Error(kind+' 已退出 '+child.exitCode)
      return address
    },Number(process.env.KUN_HOST_START_MS??90000))
    if (desktop) {
      // Preserve native blur/focus for the explicit macOS reactivation test.
      browser=await chromium.connectOverCDP(address,{noDefaults:systemFocus})
      const context=browser.contexts()[0]
      page=await until('独立 Desktop 主窗口',()=>context.pages().find(p=>p.url().startsWith('dsh-app:')||p.url().startsWith('http://127.0.0.1:')),40000)
      proof.desktop={isolated:true, shell:await browser.version(), protocol:new URL(page.url()).protocol}
    } else {
      browser=await chromium.launch({headless:true})
      page=await browser.newPage({locale:language==='zh'?'zh-CN':'en-US',colorScheme:theme,viewport:{width,height}})
      const origin=new URL(address).origin
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
      await page.goto(address,{waitUntil:'commit'})
    }
    binding=page
    page.setDefaultTimeout(7000)
    page.on('pageerror',e=>proof.errors.push(safe(e.message).slice(0,300)))
    if (initial) await ready()
    if (desktop && previous && previous!==child.pid) {
      const current = await front()
      if (current===child.pid) {
        await execute('/usr/bin/osascript',['-l','JavaScript','-e',
          'ObjC.import("AppKit");const app=$.NSRunningApplication.runningApplicationWithProcessIdentifier('+previous+');if($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier==='+child.pid+' && app) app.activateWithOptions(2)'])
        await until('恢复前台',async()=>await front()!==child.pid,3000)
      }
      proof.focusReturned=(await front())===previous
    }
  }
  async function ready() {
    await page.getByRole('button',{name:/^kun$/i}).first().waitFor({timeout:Number(process.env.KUN_HOST_START_MS??90000)})
    const proceed=page.getByRole('button',{name:language==='zh'?'继续':'Continue',exact:true}).and(page.locator('button:not(.kun button)')).first()
    if (await proceed.isVisible()) {
      await proceed.click({timeout:30000})
      await proceed.waitFor({state:'hidden',timeout:30000})
    } else {
      await page.addLocatorHandler(proceed,async()=>{
        if (await proceed.isEnabled()) await proceed.click({timeout:30000})
        await proceed.waitFor({state:'hidden',timeout:30000})
      },{times:1})
    }
    await resize(width,height)
  }
  const post = async (route,data={}) => {
    const result=await page.evaluate(async ({route,data})=>{
      const response=await fetch('/api/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)})
      if (response.status===404) return {status:404}
      const res=await response.json()
      return {status:response.status,result:res.result,error:res.error}
    },{route,data})
    if(result.status!==200) throw Error(route+' '+result.status+' '+(result.error||''))
    return result.result
  }
  const rpc = async (method,args={}) => {
    const value=await post(method,{type:'client-request',rpcId:randomUUID(),method,payload:{args}})
    if (!value.ok) throw Error(method+' '+value.error?.code+' '+value.error?.message)
    return value.value
  }
  const api=(method,request={})=>rpc(method,{request})
  const kun=(action,params={})=>post('kun',{action,...params})
  // The native default is one backwards page. Pin the cut while walking
  // older pages so a long task or a compaction cannot hide its first input.
  const events=async sessionId=>{
    const address={kind:'session',sessionId}
    let page=await api('session/events',{address})
    const result=[]
    for (;;) {
      const events=page.records.filter(r=>r.type==='event').map(r=>r.event)
      if (result.length) assert.ok(events.length && events.at(-1).seq<result[0].seq)
      result.unshift(...events)
      if (!page.hasMore) return result
      const beforeSeq=events[0]?.seq
      assert.ok(beforeSeq>0 && Number.isSafeInteger(page.cursor),'incomplete Session page')
      page=await api('session/events',{address,beforeSeq,throughSeq:page.cursor})
    }
  }
  const create=async (workspaceId,title,preset) => {
    const {sessionId}=await api('session/create',{workspaceId,...(preset&&{agentPreset:preset})})
    await api('session/rename',{sessionId,title})
    return sessionId
  }
  const prompt=async(sessionId,value)=>api('session/prompt',{sessionId,requestId:randomUUID(),content:[{type:'text',text:value}],mode:'queue'})
  const settled=async(sessionId,reason='idle')=>{
    const state=await api('session/wait',{sessionId,timeoutMs:30000})
    assert.equal(state.reason,reason)
    return state
  }
  const snapshot=()=>kun('snapshot')
  const button=(name,where=page)=>where.getByRole('button',{name,exact:typeof name==='string'}).first()
  const row=id=>page.locator('[data-row-key="session:'+id+'"]')
  const viewport=()=>page.locator('[data-conversation-variant=main]').first()
  const input=()=>viewport().locator('[data-composer-input]').first()
  const open=async ()=>{await button(/^kun$/i).click();await button(language==='zh'?'任务收件箱':'Task inbox').waitFor()}
  const makeProject=async(path=project)=>{
    const {workspace:w}=await api('workspace/create',{path})
    return w.id??w.workspaceId
  }
  async function save(name) {await writeFile(join(out,name+'.json'),JSON.stringify(proof,null,2)+'\n')}
  const result={ get page(){return page}, get pid(){return child?.pid}, get browser(){return browser}, get requests(){return requests},
    get loaded(){return binding}, get windows(){return browser?.contexts()[0]?.pages().map(p=>new URL(p.url()).protocol)},
    debug:()=>setup?'Remote log hidden':safe(log).split('\n').filter(l=>l.length<500&&/error|failed|warning|denied/i.test(l)).slice(-6),
    get cli(){return cli},proof,project,root,profile,cfg,safe,check,shot,save,resize,post,rpc,api,kun,events,create,prompt,settled,snapshot,button,row,viewport,input,open,makeProject,start,ready,reset,finish,install,cmd}
  try {
    for (const d of ['tmp','home','dsh','agents','docs','window-data','mini-board']) await mkdir(join(root,d))
    // A host rooted under the source checkout must never resolve the
    // enclosing dsh-kun self-reference instead of the installed archive.
    await writeFile(join(root,'package.json'),JSON.stringify({name:'kun-web-fixture',private:true}))
    await writeFile(join(project,'requirements.md'),'# 任务看板\n\nT1、T2、T3，离线使用。\n')
    proof.host=(await cmd(targetCLI,['--version'])).trim()
    assertHost(proof.host)
    if (desktop) await cmd(executable,['--expose-internals','--input-type=commonjs','-e','('+initDesktop.toString()+')()',join(installed,'Resources/app.asar/dsh')],{ELECTRON_RUN_AS_NODE:'1'})
    if (upgradeFrom) {
      assert.ok(!desktop && !setup && upgradeFrom.cli)
      proof.originalHost=(await cmd(cli,['--version'])).trim()
      assert.equal(proof.originalHost,'0.4.0-rc.1')
      await cmd(cli,['plugin','--profile',kind,'add',resolve(upgradeFrom.archive)])
    } else await install(archive)
    let provider
    if (setup) provider=await setup({env,root,profile,project,cmd,cli,kind})
    else {
      env.KUN_FIXTURE_RESPONSE='synthetic-only'
      server=fixture(body=>{requests++;return reply(body)})
      server.listen(0,'127.0.0.1')
      await once(server,'listening')
      provider=[
        '- id: agent-default-model','  config:','    provider: kun-fixture','    model: kun-request-fixture',
        '- id: llm-pi-ai','  config:','    providers:','      kun-fixture:','        displayName: 受控响应',
        '        api: openai-completions','        apiKeyEnv: KUN_FIXTURE_RESPONSE','        baseURL: http://127.0.0.1:'+server.address().port+'/v1',
        '        models:','          - id: kun-request-fixture','            name: 受控响应','            contextWindow: 64000',
      ]
    }
    await writeFile(cfg,[
      '- id: ui-cua','  disabled: true','- id: cua-runtime','  disabled: true',
      ...fixturePreset(proof.originalHost ?? proof.host, preset),
      '- id: ui-theme','  config:','    preference: '+theme,
      '- id: locale','  config:','    preference: '+language,
      ...provider,
      '- id: session-title-llm','  disabled: true','- id: workspace-controller','  config:',
      '    documentsDirectory: '+join(root,'docs'),'',
    ].join('\n'))
    return result
  } catch (error) {
    await finish()
    if (setup) throw Error('Isolated profile preparation failed (' + (error.code || error.name) + ')')
    throw Error(safe(error.message))
  }
}
