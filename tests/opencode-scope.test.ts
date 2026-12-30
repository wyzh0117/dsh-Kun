// Pure Cordis callback tests. Each child starts with an empty environment.
// No provider, server, session, model gateway or external command is started.
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'

const setup = `
  import assert from 'node:assert/strict'
  import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, linkSync, renameSync } from 'node:fs'
  import { join } from 'node:path'
  import { tmpdir } from 'node:os'
  import { apply } from './opencode-scope.mjs'
  import { disabledComputerUse } from './model-gate.mjs'
  const root=realpathSync(mkdtempSync(join(tmpdir(),'kun-scope-')))
  const project=join(root,'board')
  const other=join(root,'other')
  const key='x-opencode-session'
  const base='https://fixture.invalid'
  const model='synthetic-unit'
  function fixture(scope,overrides={}) {
    const handlers=new Map()
    let guard,counts
    const ctx={
      on:(name,handler)=>handlers.set(name,handler),
      tools:{guard:fn=>{guard=fn}},
      connection:{fetch:{register:route=>{counts=route.fetch}}},
      effect:fn=>fn()
    }
    Object.assign(process.env,{
      OPENAI_BASE_URL:base,OPENAI_MODEL:model,KUN_TEST_PROJECT:project,
      AGENT_MODEL_HEADERS:JSON.stringify({[key]:'synthetic-group-A'}),
      KUN_TEST_GROUP_1:'synthetic-group-B',...overrides
    })
    if(scope===undefined) delete process.env.KUN_TEST_PTC_SCOPE
    else process.env.KUN_TEST_PTC_SCOPE=scope
    apply(ctx)
    function decide(name,args={},id='coordinator',cwd=project,extra={}) {
      return guard({name,arguments:args,agent:{id,session:{header:{cwd}}},...extra})
    }
    return {
      allow:(...args)=>assert.equal(decide(...args),undefined,args[0]),
      deny:(...args)=>assert.equal(typeof decide(...args),'string',args[0]),
      stream:handlers.get('llm/stream'),
      headers:handlers.get('llm-pi-ai/request-headers'),
      audit:async()=> (await (await counts()).json()).result,
    }
  }
`

function isolated(name:string, body:string) {
  test(name, () => {
    execFileSync(process.execPath, ['--input-type=module', '-'], {
      cwd: new URL('.', import.meta.url), env: {}, timeout: 10000,
      input: setup + '\ntry {\n' + body + '\n} finally { rmSync(root,{recursive:true,force:true}) }',
      stdio: 'pipe',
    })
  })
}

isolated('both DSH computer-use entries must independently be disabled', String.raw`
  const config='- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  config:\n    - id: cua-macos\n  disabled: true\n'
  assert.deepEqual(disabledComputerUse(config),['ui-cua','cua-runtime'])
  for(const invalid of ['',config.replace('disabled: true','disabled: false'),
    config.replaceAll('  disabled','      disabled'),config+config]) {
    assert.throws(()=>disabledComputerUse(invalid))
  }
`)

isolated('PTC suite scopes permit their specific tools and reject missing or invalid choices', `
  for(const scope of ['ordinary','inquiry','draft','split']) {
    const {allow,deny,audit}=fixture(scope)
    allow('run_code')
    allow('kun_status')
    allow('kun_sessions')
    if(scope==='inquiry') {
      allow('kun_propose_handoff')
      deny('kun_author_workflow')
    } else {
      allow('kun_author_workflow')
      deny('kun_propose_handoff')
    }
    if(scope==='ordinary') {
      allow('kun_memory_search')
      allow('kun_memory',{scope:'workspace'})
    } else {
      deny('kun_memory_search')
      deny('kun_memory',{scope:'workspace'})
    }
    deny('kun_memory',{scope:'global'})
    deny('kun_memory')
    deny('write',{file_path:'board.html'})
    deny('read',{file_path:'requirements.md'})
    deny('bash',{command:'node test-board.mjs'})
    deny('kun_sessions',{},'coordinator',project,{host:{id:'other'}})
    assert.equal((await audit()).ptcScope,scope)
  }
  for(const scope of ['','unknown']) {
    const {deny,audit}=fixture(scope)
    for(const tool of ['kun_status','kun_sessions','run_code','kun_author_workflow','kun_propose_handoff']) deny(tool)
    assert.equal((await audit()).tools.length,0)
  }
`)

isolated('exercise guard bounds file writes by role and project, and keeps the browser checker read-only', `
  mkdirSync(project)
  mkdirSync(other)
  for(const name of ['test-board.mjs','board.html','test-result.md','requirements.md']) writeFileSync(join(project,name),'fixture')
  writeFileSync(join(root,'board-roles'),JSON.stringify({A:'requirements',B:'implementation',C:'test',K:'coordinator'}))
  const {allow,deny,audit}=fixture()
  const board={file_path:'board.html'}
  const report={file_path:'test-result.md'}
  const checker={file_path:'test-board.mjs'}
  allow('ask_user_question',{},'A')
  allow('run_code',{},'A')
  deny('read',board,'A')
  allow('kun_status',{},'K')
  allow('kun_read_reference',{},'K')
  allow('read',checker,'C')
  allow('read',{file_path:join(project,'requirements.md')},'K',other)
  allow('present',{files:[{path:'board.html'}]},'B')
  deny('present',{files:[{path:'board.html'},{path:'../other/board.html'}]},'B')
  for(const tool of ['write','edit']) {
    allow(tool,board,'B')
    allow(tool,report,'C')
    deny(tool,board,'A')
    deny(tool,board,'K')
    deny(tool,board,'C')
    deny(tool,report,'B')
    deny(tool,checker,'C')
    deny(tool,checker,'B')
    deny(tool,checker)
    deny(tool,board,'B',other)
    deny(tool,{file_path:join(other,'board.html')},'B')
    deny(tool,{file_path:'../other/board.html'},'B')
    deny(tool,board,'B',project,{host:{id:'remote'}})
  }
  allow('bash',{command:'node test-board.mjs'},'C')
  allow('bash',{command:'node ./test-board.mjs',cwd:project},'C')
  deny('bash',{command:'node test-board.mjs',cwd:other},'C')
  deny('bash',{command:'node test-board.mjs --different'},'C')
  for(const tool of ['cua','cua_run_code','clipboard','pwsh','plugin_manager','fetch','schedule_create']) deny(tool)
  const data=await audit()
  assert.ok(data.tools.length && data.blocked.length)
  assert.ok(!JSON.stringify(data).includes(project))
`)

isolated('conversation groups stay distinct and usage auditing does not retain response content', `
  const {stream,headers,audit}=fixture('split')
  const usage={inputTokens:7,outputTokens:3,cacheReadTokens:2,cacheWriteTokens:1}
  const chunk={type:'usage',usage:{...usage,private:'synthetic-private'}}
  async function run(sessionId,withUsage) {
    const messages=withUsage ? [{role:'user',content:[{type:'text',text:'[历史提问，已答复，无待办。以下仅为原文引用] synthetic-private'}]},
      {role:'user',content:[{type:'text',text:'这次状态答复已过期 · synthetic-private'}]},
      {role:'user',content:[{type:'text',text:'上轮状态快照已过期 · synthetic-private'}]}] : []
    const request={provider:'opencode-go',model,sessionId,baseURL:base,reasoningEffort:'max',messages}
    const input=[{type:'text',text:'synthetic-private'},...(withUsage?[chunk]:[])]
    const output=stream(request,()=>input)
    const selected=headers(request,null,()=>new Map())
    assert.deepEqual(await Array.fromAsync(output),input)
    return selected.get(key)
  }
  const first=await run('one',true)
  const second=await run('two',false)
  assert.notEqual(first,second)
  assert.equal(first,'synthetic-group-A')
  assert.equal(second,'synthetic-group-B')
  assert.equal(await run('one',true),first)
  const data=await audit()
  assert.deepEqual(data.requests.map(r=>r.headers),[true,true,true])
  assert.deepEqual(data.requests.map(r=>r.ordinal),[1,2,3])
  assert.deepEqual(data.requests.map(r=>r.expiryNotice),[true,false,true])
  assert.deepEqual(data.requests.map(r=>r.retiredAnswers),[1,0,1])
  assert.deepEqual(data.requests.map(r=>r.answeredQuestions),[1,0,1])
  assert.deepEqual(data.requests[0].usage,usage)
  assert.equal(data.requests[1].usage,undefined)
  assert.equal(data.distinctConversations,2)
  assert.equal(data.distinctGroups,2)
  assert.equal(data.mismatches,0)
  assert.doesNotMatch(JSON.stringify(data),/synthetic-private|synthetic-group/)
  await assert.rejects(run('three',false),/missing conversation scope/)
`)

isolated('invalid configuration, provider, effort or endpoint cannot enter the approved route', `
  for(const overrides of [{OPENAI_MODEL:''},{OPENAI_BASE_URL:''},{KUN_TEST_PROJECT:''},
      {AGENT_MODEL_HEADERS:'{}'},{KUN_TEST_GROUP_1:'synthetic-group-A'}]) {
    assert.throws(()=>fixture('ordinary',overrides),/Check test configuration/)
  }
  const {stream,headers,audit}=fixture('ordinary')
  const valid={sessionId:'one',model,provider:'opencode-go',reasoningEffort:'max',baseURL:base}
  let invoked=0
  const next=()=>{invoked++;return new Map()}
  for(const patch of [{sessionId:''},{provider:'other'},{model:'other'},{model:''},{reasoningEffort:''},{reasoningEffort:'low'}]) {
    assert.throws(()=>stream({...valid,...patch},next),/Unexpected route|reasoning effort/)
  }
  assert.equal((await audit()).mismatches,6)
  assert.equal((await audit()).requests.length,0)
  assert.throws(()=>headers({...valid,baseURL:'https://wrong.invalid'},null,next),/Endpoint differs/)
  assert.equal(invoked,0)
  assert.throws(()=>headers(valid,null,()=>new Map()),/Missing native request trace/)
`)

isolated('native PTC preflight stops on missing or wrong presets before reaching the composer', `
  const { preflight }=await import('./ptc-preflight.mjs')
  const { kunVersion }=await import('./compatibility.mjs')
  const config=['- id: ui-cua','  disabled: true','- id: cua-runtime','  disabled: true',
    'default: ptc','reasoningEffort: max',model,base].join('\\n')
  const valid={provider:'opencode-go',model,reasoningEffort:'max'}
  const cases=[{}, {agentPreset:''}, {agentPreset:'standard'},
    {agentPreset:'ptc',modelSelection:{next:{...valid,reasoningEffort:'low'}}},
    {agentPreset:'ptc',modelSelection:{lastUsed:{...valid,model:'wrong'}}},
    {agentPreset:'ptc',modelSelection:{next:valid,lastUsed:null}}]
  for(const [index,values] of cases.entries()) {
    const dir=join(root,String(index))
    mkdirSync(dir)
    let inspected=0,advanced=0
    const proof={loads:[{version:kunVersion}],errors:[]}
    const harness={
      root:dir,proof,safe:s=>s,cmd:async()=>config,start:async()=>{},open:async()=>{},
      makeProject:async()=>project,create:async()=>'sample',snapshot:async()=>({active:'kun',index:false}),
      api:async method=>{assert.equal(method,'session/projections');inspected++;return {values}},
      post:async()=>({ptcScope:'split',requests:[],tools:[],blocked:[],mismatches:0}),
      page:{locator(){advanced++;throw Error('intentional stop before input')}},
      finish:async()=>{proof.cleaned=true},
    }
    await preflight(harness,{model,base,effort:'max',scope:'split'},config,page=>page.locator('aside[data-session-panel]:visible'))
    assert.equal(proof.cleaned,true)
    assert.equal(process.exitCode,1)
    process.exitCode=0
    assert.equal(inspected,1)
    assert.equal(proof.requestCount,0)
    assert.equal(proof.result,'BLOCKED')
    assert.equal(advanced,index===cases.length-1?1:0)
    assert.equal(proof.cause,advanced?'Error':'AssertionError')
  }
`)

isolated('root files allow first writes and refuse links, non-files and redirected checker roots', `
  mkdirSync(project)
  mkdirSync(other)
  const {allow,deny}=fixture()
  const command={command:'node test-board.mjs'}
  const runner='test-board.mjs'
  const foreign=join(other,'external')
  writeFileSync(foreign,'synthetic')
  writeFileSync(join(project,'inside.txt'),'synthetic')
  writeFileSync(join(project,runner),'synthetic')
  for(const name of ['board.html','requirements.md','reference.md','test-result.md',runner]) {
    const path=join(project,name)
    if(name!==runner) {
      for(const file_path of [name,'./'+name,path]) allow('write',{file_path})
      writeFileSync(path,'synthetic')
    }
    for(const file_path of [name,'./'+name,path]) {
      allow('read',{file_path})
      if(name!==runner) {
        allow('edit',{file_path})
        allow('write',{file_path})
        allow('present',{files:[{path:file_path}]})
      }
    }
    for(const create of [
      ()=>symlinkSync(foreign,path),
      ()=>symlinkSync(join(other,'missing'),path),
      ()=>symlinkSync('inside.txt',path),
      ()=>linkSync(foreign,path),
      ()=>mkdirSync(path),
    ]) {
      rmSync(path,{recursive:true})
      create()
      for(const file_path of [name,'./'+name,path]) {
        for(const op of ['read','write','edit']) deny(op,{file_path})
        deny('present',{files:[file_path]})
      }
      if(name===runner || name==='board.html') deny('bash',command)
    }
    rmSync(path,{recursive:true})
    writeFileSync(path,'synthetic')
  }
  symlinkSync(other,join(project,'alias'),'dir')
  deny('write',{file_path:'alias/../board.html'})
  deny('bash',{...command,cwd:'alias/..'})
  deny('bash',command,'C',other)
  deny('bash',command,'C',project,{agent:{id:'C',session:{cwd:other,header:{cwd:project}}}})
  for(const cwd of [undefined,'.','./',project,project+'/']) allow('bash',{...command,cwd})
  renameSync(project,join(root,'original'))
  symlinkSync(join(root,'original'),project,'dir')
  deny('bash',command)
  deny('write',{file_path:'board.html'})
  deny('read',{file_path:join(project,runner)})
`)
