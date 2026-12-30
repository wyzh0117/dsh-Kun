// Exercise Kun's suggested wait *inside* DSH's native PTC runtime. The
// unconfirmed edge holds a real run open, without a slow fake network call.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {environment,until} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
let workspaceId,problem
const main='检查合同，签字后再归档。'
function program(name,args) {
  return call('run_code',{code:'inspect(await tools.'+name+'('+JSON.stringify(args)+'))',description:'核对本次合成合同的签字和归档进度'})
}
async function reply({messages,tools}) {
  if (!messages.some(m=>m.role==='user' && text(m.content).includes(main))) return {content:'合同内容已核实。'}
  const results=messages.filter(m=>m.role==='tool')
  const runtime=tools.find(t=>t.function.name==='run_code')
  if (!runtime) {problem='missing run_code';return {content:'未提供运行工具。'}}
  if (!results.length) {
    proof.defaultMs=Number(JSON.stringify(runtime.function.parameters).match(/default\s+(\d+)/i)?.[1])||null
    return program('kun_author_workflow',{name:'合同核对',workspaceId,start:true,nodes:[
      {id:'review',title:'初核',prompt:'核价并报告。'},
      {id:'archive',title:'归档',prompt:'核实签字后的副本。',delivery:true},
    ],edges:[{from:'review',to:'archive',condition:'custom',rule:'用户确认已签字',transfer:[]}]})
  }
  if (results.length===1) {
    const waitMs=Number(text(results[0].content).match(/waitMs\s*:\s*(\d+)/)?.[1])
    const [run]=(await E.snapshot()).flows.runs
    if (!run || !waitMs) {problem='no wait example or run';return {content:'需要核对工具返回。'}}
    proof.example={runId:run.id,waitMs}
    console.log('PTC',proof.defaultMs,'wait',waitMs)
    return program('kun_tasks',{action:'inspect',runId:run.id,waitMs})
  }
  return {content:'等待用户确认签字。'}
}
const E=await environment({archive,out,language:'zh',preset:'ptc',reply})
const {proof,check}=E
const began=Date.now()
try {
  await E.start()
  workspaceId=await E.makeProject()
  const chatId=(await E.snapshot()).active
  const id=randomUUID()
  await E.kun('send',{message:{id,chatId,text:main,mode:'queue'}})
  const first=await until('初核回执',async()=>{
    if (problem) throw Error(problem)
    const snap=await E.snapshot()
    const run=snap.flows.runs[0]
    return proof.example && run?.attempts[0]?.status==='passed' && run.attempts[0]
  },45000)
  check('T05 首步完成，确认前不得归档',{id,task:first.id,attempt:first.number})
  const settled=await until('等待操作返回',async()=>{
    const snap=await E.snapshot()
    return snap.tasks.find(t=>t.id===id)?.status==='completed' && snap
  },175000)
  const events=await E.events(chatId)
  const timed=events.find(e=>e.type==='tool/ptc-dispatch-start' && e.data.name==='kun_tasks')
  const result=events.find(e=>e.type==='tool/result' && e.seq>timed?.seq)
  const inspect=events.find(e=>e.type==='tool/ptc-dispatch' && e.data.name==='kun_tasks')
  const run=settled.flows.runs[0], graph=settled.flows.workflows[0]
  assert.equal(settled.flows.runs.length,1)
  assert.equal(run.id,proof.example.runId)
  assert.equal(run.attempts.length,1)
  assert.equal(run.attempts[0].id,first.id)
  assert.ok(timed && result)
  proof.observed={start:timed.seq,end:result.seq,ms:result.time-timed.time,
    returned:!!inspect && !inspect.data.isError && JSON.stringify(inspect.data.content).includes(run.id),
    nativeError:!!(result.data.error || result.data.message?.isError),
    timeout:/timed out|timeout|deadline|超时/i.test(JSON.stringify(result.data.message?.content))}
  assert.equal(proof.observed.nativeError,false,'the native PTC program did not return normally')
  assert.ok(proof.observed.returned)
  assert.ok(proof.observed.ms>=proof.example.waitMs-200)
  check('T05 默认 PTC 时限内按启动回执示例等待，仍能读取当前运行',{...proof.example,...proof.observed})
  await E.kun('workflow',{operation:{type:'confirm-edge',base:JSON.stringify(graph),workflowId:graph.id,runId:run.id,
    edgeId:graph.edges[0].id,attemptId:first.id,confirmed:true}})
  const done=await until('归档回执',async()=>{
    const r=(await E.snapshot()).flows.runs[0]
    return r.attempts[1]?.status==='passed' && r
  },30000)
  assert.equal(done.attempts.length,2)
  const messages=[]
  for (const task of done.attempts) {
    const inputs=(await E.events(task.sessionId)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
    assert.equal(inputs.length,1)
    messages.push({id:task.id,sessionId:task.sessionId,seq:inputs[0].seq})
  }
  check('T10 用户确认后原运行归档一次，初核不重做',{id:done.id,messages})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.detail=E.safe(error.message).slice(0,300)
  console.log(proof.detail,proof.observed)
  process.exitCode=1
} finally {
  proof.controlledRequests=E.requests
  proof.ms=Date.now()-began
  await E.finish()
  await E.save('ptc-wait-web')
}
