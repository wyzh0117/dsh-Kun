// Test-only Cordis observer in a disposable DSH Profile. Each independent
// conversation has a unique grouping ID issued by an agent-model exec launch.
// The native DSH adapter resolves its credential by reference and sends directly.
import { isAbsolute, resolve } from 'node:path'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
export const name='kun-acceptance-scope'
export const inject=['tools','connection','llm']
export function apply(ctx) {
  const base=process.env.OPENAI_BASE_URL
  const model=process.env.OPENAI_MODEL
  const headers=JSON.parse(process.env.AGENT_MODEL_HEADERS)
  const session='x-opencode-session'
  const pool=[headers[session]]
  for (let n=1;process.env['KUN_TEST_GROUP_'+n];n++) {
    pool.push(process.env['KUN_TEST_GROUP_'+n])
    delete process.env['KUN_TEST_GROUP_'+n]
  }
  const assigned=new Map()
  const project=process.env.KUN_TEST_PROJECT
  const audit={requests:[],blocked:[],tools:[],mismatches:0}
  if (!base || !model || !project || !headers[session] || new Set(pool).size!==pool.length) throw Error('Check test configuration')
  const check=({provider,model:id,sessionId})=>{
    if (!sessionId || id!==model || provider!=='opencode-go' || (!assigned.has(sessionId) && !pool.length)) {
      audit.mismatches++
      throw Error('Unexpected route or missing conversation scope')
    }
    if (!assigned.has(sessionId)) assigned.set(sessionId,pool.shift())
    return assigned.get(sessionId)
  }
  ctx.on('llm/stream',(request,next)=>{
    check(request)
    if (request.reasoningEffort!=='max') {
      audit.mismatches++
      throw Error('Expected the requested reasoning effort')
    }
    const entry={ordinal:audit.requests.length+1,sessionId:request.sessionId,purpose:request.purpose,provider:request.provider,
      model:request.model,effort:request.reasoningEffort,at:Date.now(),headers:false}
    // Presence only, measured at the native LLM boundary. Never store
    // prompts, message bodies, authorization values or model reasoning.
    entry.expiryNotice=request.messages.some(m=>m.role==='user' && Array.isArray(m.content) &&
      m.content.some(b=>b.type==='text' && b.text.includes('状态快照已过期')))
    entry.retiredAnswers=request.messages.filter(m=>m.role==='user' && Array.isArray(m.content) &&
      m.content.some(b=>b.type==='text' && b.text.includes('这次状态答复已过期'))).length
    entry.answeredQuestions=request.messages.filter(m=>m.role==='user' && Array.isArray(m.content) &&
      m.content.some(b=>b.type==='text' && b.text.includes('历史提问，已答复，无待办'))).length
    audit.requests.push(entry)
    // The SDK's four usage buckets are disjoint. A missing usage chunk
    // remains missing. Never copy provider payloads, reasoning or headers.
    const stream=next()
    return (async function* measured() {
      for await (const chunk of stream) {
        if (chunk.type==='usage') {
          const {inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens}=chunk.usage
          entry.usage={inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens}
        }
        yield chunk
      }
    })()
  },{global:true})
  ctx.on('llm-pi-ai/request-headers',(request,initial,next)=>{
    const group=check(request)
    if (request.baseURL!==base) throw Error('Endpoint differs from agent-model')
    const selected=next()
    for (const [key,value] of Object.entries(headers)) selected.set(key,key===session?group:value)
    const entry=audit.requests.findLast(r=>!r.headers && r.sessionId===request.sessionId)
    if (!entry) throw Error('Missing native request trace')
    entry.headers=true
    return selected
  },{global:true})
  // Keep native permission checks. Limit exercise operations to its own board
  // and a fixed offline browser test. No network, generic shell, or host settings.
  const query=new Set(['run_code','ask_user_question','kun_status','kun_sessions','kun_memory','kun_memory_search',
    'kun_read_reference','kun_propose_handoff','kun_author_workflow','kun_workflows'])
  // The legacy PTC suites use a single Kun conversation. Intersect their
  // minimal tool sets with the normal exercise policy. Unknown suites deny all.
  const ptcScope=process.env.KUN_TEST_PTC_SCOPE
  const ptcAllowed=new Set()
  if (['ordinary','inquiry','split','draft'].includes(ptcScope)) {
    for (const tool of ['run_code','kun_status','kun_sessions']) ptcAllowed.add(tool)
    ptcAllowed.add(ptcScope==='inquiry'?'kun_propose_handoff':'kun_author_workflow')
    if (ptcScope==='ordinary') {
      ptcAllowed.add('kun_memory_search')
      ptcAllowed.add('kun_memory')
    }
  }
  const paths=['board.html','test-result.md','requirements.md','reference.md']
  // The harness supplies a canonical project root. Check the actual entry
  // each time, including dangling symlinks and names linked to another file.
  // A path containing intermediate directories is never a root-level name.
  const rootFile=(file,leaf,mayCreate=false)=>{
    const path=resolve(project,leaf)
    if (file!==leaf && file!=='./'+leaf && file!==path) return false
    try {
      if (realpathSync(project)!==project || !lstatSync(project).isDirectory()) return false
      const stat=lstatSync(path,{throwIfNoEntry:false})
      return stat ? stat.isFile() && stat.nlink===1 : mayCreate
    } catch { return false }
  }
  ctx.tools.guard(exec=>{
    const {name,arguments:args,agent}=exec
    const safeFile=file=>paths.some(p=>rootFile(file,p,name==='write'))
    const dirs=[agent?.session?.header?.cwd,agent?.session?.cwd].filter(dir=>dir!=null)
    const inProject=dirs.length>0 && dirs.every(dir=>dir===project)
    const inputFile=args?.file_path ?? args?.filePath ?? args?.path
    // Synthetic project roles restrict only this exercise. A provides text,
    // B may edit the page, C may write the report. No tool response is faked.
    const roles=resolve(project,'../board-roles')
    const role=existsSync(roles)?JSON.parse(readFileSync(roles,'utf8'))[agent?.id]:undefined
    const outsideRole=role==='requirements' && !['run_code','ask_user_question'].includes(name) ||
      role && ['write','edit'].includes(name) && (!['implementation','test'].includes(role) ||
        !safeFile(inputFile) || resolve(project,inputFile)!==resolve(project,role==='implementation'?'board.html':'test-result.md'))
    const exact=!outsideRole && exec.host===undefined && (query.has(name) ||
      name==='read' && safeFile(inputFile) && isAbsolute(inputFile) ||
      name==='read' && inProject && rootFile(inputFile,'test-board.mjs') ||
      name==='present' && Array.isArray(args?.files) && args.files.length>0 &&
        args.files.every(f=>safeFile(f?.path ?? f) && isAbsolute(f?.path ?? f)) ||
      inProject && (
      ['read','write','edit'].includes(name) && safeFile(inputFile) ||
      name==='bash' && ['node test-board.mjs','node ./test-board.mjs'].includes(args?.command?.trim()) &&
        (args.cwd==null || ['.','./',project,project+'/'].includes(args.cwd)) &&
        rootFile('test-board.mjs','test-board.mjs') && rootFile('board.html','board.html') ||
      name==='present' && Array.isArray(args?.files) && args.files.every(file=>safeFile(file?.path ?? file))
    ))
    const item={name,sessionId:agent?.id,keys:Object.keys(args??{}).slice(0,10),inProject,ptc:!!exec.parent}
    const allowed=ptcScope===undefined || (ptcAllowed.has(name) &&
      (name!=='kun_memory' || args?.scope==='workspace'))
    if (exact && allowed) { audit.tools.push(item);return }
    audit.blocked.push(item)
    return outsideRole ? 'This operation exceeds your assigned role. Follow the user’s request without it.' :
      'This operation is unavailable in the isolated programming workspace. Answer directly when tools are unnecessary.'
  })
  ctx.effect(()=>ctx.connection.fetch.register({
    path:'/api/kun-test-counts',methods:['POST'],requestBody:'buffered',
    fetch:()=>Response.json({result:{...audit,ptcScope,distinctConversations:assigned.size,
      distinctGroups:new Set(assigned.values()).size}}),
  }))
}
