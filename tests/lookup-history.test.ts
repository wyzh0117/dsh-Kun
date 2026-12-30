import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Directory, Task } from '../src/shared/protocol.js'
import { previousLookups, validateLookup } from '../src/host/lookup-history.js'

const task=(id:string):Task=>({id,sessionId:'kun',chatId:'kun',kind:'chat',title:'private',workspaceId:'alpha',status:'completed',createdAt:10})
const direct=(seq:number,rpcId:string)=>({seq,type:'user/message',data:{source:{kind:'user',rpcId}}})
const call=(seq:number,name:string,callId:string)=>({seq,type:'tool/call',data:{callId,name,arguments:'{"filter":"running"}',turn:1,step:1}})
const result=(seq:number,id:string,source:number)=>({seq,type:'tool/result',sourceEventSeqs:[source],surfaceOp:'append',
  data:{turn:1,step:1,message:{toolCallId:id,content:[{type:'text',text:'private status'}]}}})
const nested=(seq:number,args:unknown,isError=false,rootCallId='r')=>({seq,type:'tool/ptc-dispatch',
  data:{rootCallId,name:'kun_sessions',arguments:args,isError,content:[{type:'text',text:isError?'Error: 传入的是会话 ID。private':'private answers'}]}})
const fixture=()=>{
  const prior:Task={...task('prior'),turn:1,messageSeq:1,evidence:{files:[],exits:[],endSeq:11}}
  const now:Task={...task('now'),status:'running'}
  const target:Task={...task('visible'),sessionId:'a',kind:'dispatch'}
  const events:unknown[]=[direct(1,'prior'),call(2,'run_code','r'),nested(3,{query:'private'}),nested(4,{taskId:'visible'}),
    nested(5,{taskId:'private session',secretKey:'private'},true),nested(6,{taskId:'visible'},false,'stranger'),
    call(7,'kun_status','s'),result(8,'s',3),result(9,'s',7),direct(12,'now'),nested(13,{taskId:'visible'})]
  const allowed=new Set(['prior','now','visible'])
  const directory:Directory={
    workspaces:[{id:'alpha',name:'Now',path:'/private/work'}],
    sessions:[{id:'a',title:'Current',workspaceId:'alpha',updatedAt:1,running:false,live:false,blank:false}],
  }
  const audit=()=>previousLookups(events as SessionEvent[],now,[prior,now,target],allowed,directory)
  return {prior,now,allowed,events,audit,target,directory}
}

test('diagnostics reconstructs the last direct request from native and nested events without exposing arguments, queries or private results',()=>{
  const {audit,allowed}=fixture()
  const response=audit()
  assert.equal(response.available,true)
  assert.equal(response.total,4)
  assert.equal(response.errors,1)
  assert.deepEqual(response.calls?.map(t=>[t.seq,t.keys]),[[3,['query']],[4,['taskId']],[5,['taskId','other']],[9,['filter']]])
  assert.deepEqual(response.calls?.[1]?.target,{taskId:'visible',workspaceId:'alpha'})
  assert.match(response.calls?.[2]?.reason??'',/会话 ID/)
  assert.doesNotMatch(JSON.stringify(response),/private|secretKey|stranger/)
  allowed.delete('visible')
  assert.doesNotMatch(JSON.stringify(audit()),/visible|alpha/)
})

test('diagnostics fails closed for a missing or shared turn, another scope, loss of access or a newer direct request',()=>{
  for (const change of [
    ({prior})=>{prior.evidence!.ambiguous=true}, ({prior})=>{prior.evidence!.endSeq=12},
    ({prior})=>{prior.sessionId='other'}, ({now})=>{now.workspaceId='other'},
    ({allowed})=>{allowed.delete('now')}, ({allowed})=>{allowed.delete('prior')},
    ({events})=>{events.splice(-2,0,direct(11,'separate'))}, ({events})=>{events.shift()},
  ] as ((f:ReturnType<typeof fixture>)=>void)[]) {
    const f=fixture()
    change(f)
    assert.equal(f.audit().available,false)
  }
})

test('diagnostics is opt-in and rejects guesses, mixed queries or ambiguous filters',()=>{
  for(const input of [{diagnostics:'yes'},{diagnostics:true,taskId:'a'},{sessionId:42},{sessionId:' '},{sessionId:'x',taskId:'x'},{badFilter:true},{taskId:'x',query:'work'},{taskId:'x',offset:2}])
    assert.throws(()=>validateLookup(input),/diagnostics|taskId/)
  for(const input of [{diagnostics:true},{},{sessionId:'x'},{workspaceId:'a',taskId:'x'},{query:'title',limit:3}])
    assert.doesNotThrow(()=>validateLookup(input))
})

function diagnosisFor(args:Record<string,unknown>,text:string) {
  const {events,audit}=fixture()
  const failed=nested(5,args,true)
  failed.data.content=[{type:'text',text}]
  events[4]=failed
  const response=audit()
  assert.ok(response.available)
  return response.calls.find(c=>c.seq===5)!
}

test('historical directory help is not the reason for the failed query',()=>{
  const first=diagnosisFor({allWorkspaces:true,filter:'all',limit:2},
    'Error: kun_sessions 清单仅支持 sessionId、query、workspaceId、allWorkspaces、offset、workspaceOffset、taskOffset、limit。项目、会话和任务统一使用 limit 控制页长。读取原答只传 {taskId: 任务 id, workspaceId: 项目 id}，不要试 index。诊断上轮只传 diagnostics=true。')
  assert.equal(first.reason,'把状态筛选参数用于会话清单')
  assert.deepEqual(first.keys,['allWorkspaces','filter','limit'])
  const unknown=diagnosisFor({unlistedField:'private'},'Error: kun_sessions 清单仅支持 query。读取原答只传 taskId。')
  assert.equal(unknown.reason,'包含不支持的参数')
  assert.deepEqual(unknown.keys,['other'])
  assert.doesNotMatch(JSON.stringify(unknown),/unlistedField|private/)
})

test('describe only misplaced status keys, never values, alternatives or unrelated arguments',()=>{
  for(const offending of [{filter:'confidential'},{totalsOnly:false},{filter:'activity',totalsOnly:true}]){
    const input={...offending,allWorkspaces:true,limit:10}
    assert.throws(()=>validateLookup(input),err=>{
      assert.ok(err instanceof Error)
      for(const key of ['filter','totalsOnly'])
        assert.equal(err.message.includes(key),Object.hasOwn(offending,key))
      assert.doesNotMatch(err.message,/confidential|allWorkspaces|limit|activity|true|false|\{.*\}/)
      assert.match(err.message,/kun_sessions.*不支持状态筛选.*kun_status/u)
      const saved=diagnosisFor(input,'Error: '+err.message)
      assert.equal(saved.reason,'把状态筛选参数用于会话清单')
      assert.deepEqual(saved.keys,Object.keys(input))
      return true
    })
  }
  assert.doesNotThrow(()=>validateLookup({allWorkspaces:true,limit:10}))
})

test('correct a status argument in the right tool and preserve real mixed-reply errors',()=>{
  for (const input of [{filter:'all'},{totalsOnly:true}]) {
    assert.throws(()=>validateLookup(input),/kun_sessions.*kun_status/u)
    assert.throws(()=>validateLookup(input),error=>{
      assert.ok(error instanceof Error)
      const entry=diagnosisFor(input,'Error: '+error.message)
      assert.equal(entry.reason,'把状态筛选参数用于会话清单')
      assert.deepEqual(entry.keys,Object.keys(input))
      return true
    })
  }
  assert.throws(()=>validateLookup({query:'private',taskId:'visible'}),error=>{
    assert.ok(error instanceof Error)
    const mixed=diagnosisFor({query:'private',taskId:'visible'},'Error: '+error.message)
    assert.equal(mixed.reason,'原答与搜索参数混用')
    assert.deepEqual(mixed.target,{taskId:'visible',workspaceId:'alpha'})
    assert.doesNotMatch(JSON.stringify(mixed),/private/)
    return true
  })
  assert.doesNotThrow(()=>validateLookup({allWorkspaces:true,offset:2,limit:2}))
})

test('diagnosis reports only supported error evidence from the failed dispatch',()=>{
  const unknown=diagnosisFor({query:'private'},'Error: unknown\n    at 查询项目不可用')
  assert.equal(unknown.reason,'调用失败，具体原因无法核对')
  const missing=diagnosisFor({workspaceId:'private'},'Error: ToolCallError: 查询项目不可用。请省略或改用可见项目的 workspaceId。\n    at private')
  assert.equal(missing.reason,'项目不可见或标识无效')
  const disallowed=diagnosisFor({filter:'all'},'Error: 工具不可用。')
  assert.equal(disallowed.reason,'调用失败，具体原因无法核对')
  assert.doesNotMatch(JSON.stringify([missing,unknown,disallowed]),/private/)
})

test('an unsupported plural field gives a safe singular correction without exposing submitted keys or values',()=>{
  const input={sessionIds:['private-session'],privateLabel:'private-data'}
  let failure=''
  assert.throws(()=>validateLookup(input),err=>{
    failure=String(err)
    return /sessionIds.*sessionId([^s]|$)/u.test(failure)
  })
  const record=diagnosisFor(input,failure)
  assert.deepEqual(record.keys,['sessionIds','other'])
  assert.match(record.reason??'',/sessionId/u)
  assert.doesNotMatch(JSON.stringify([record,failure]),/private/)
})

test('the position in a turn is independent of native event sequences and survives truncation',()=>{
  const {prior,events,audit}=fixture()
  prior.evidence!.endSeq=510
  events.splice(1,events.length-1,call(2,'run_code','r'),
    ...Array.from({length:40},(_,i)=>nested(110+i*10,{query:'private'})),direct(512,'now'))
  const response=audit()
  assert.equal(response.available,true)
  assert.equal(response.total,40)
  assert.equal(response.omitted,8)
  assert.equal(response.calls?.length,32)
  assert.deepEqual(response.calls?.map(row=>[row.ordinal,row.seq]),
    Array.from({length:32},(_,i)=>[9+i,190+i*10]))
  assert.doesNotMatch(JSON.stringify(response),/private/)
})

test('diagnosis distinguishes conversation, directory, original reply, native sequence and query order',()=>{
  const {events,allowed,target,audit}=fixture()
  target.evidence={files:[],exits:[],replySeq:15}
  const directory=nested(3,{sessionId:'a',workspaceId:'alpha'})
  const original=nested(4,{taskId:'visible',workspaceId:'alpha'})
  directory.data.content[0].text=JSON.stringify({totalTasks:21,tasks:[{id:'visible',sessionId:'a',workspaceId:'alpha',title:'private'}]})
  original.data.content[0].text=JSON.stringify({reply:'private answer',source:{kind:'originalReply',replySeq:15}})
  events[2]=directory
  events[3]=original
  const response=audit()
  assert.ok(response.available)
  assert.equal(response.conversationTurn,'第 1 轮对话')
  assert.deepEqual(response.calls.map(c=>[c.operation,c.taskIndexesOnPage,c.originalReplyVerified]),[
    ['查询会话与委托索引',1,undefined],['核实原答',undefined,true],['核实原答',undefined,undefined],['查询状态',undefined,undefined],
  ])
  assert.doesNotMatch(JSON.stringify(response),/private|totalTasks/)
  function recorded() {
    const result=audit()
    assert.ok(result.available)
    return result.calls
  }
  original.data.content[0].text=JSON.stringify({reply:null})
  assert.equal(recorded()[1].originalReplyVerified,false)
  original.data.content[0].text=JSON.stringify({reply:'private',source:{kind:'originalReply',replySeq:123}})
  assert.equal(recorded()[1].originalReplyVerified,undefined)
  original.data.content[0].text=JSON.stringify({reply:'private',source:{kind:'originalReply',replySeq:15}})
  target.cleared=true
  assert.equal(recorded()[0].taskIndexesOnPage,undefined)
  target.cleared=false
  const row={id:'visible',sessionId:'a',workspaceId:'alpha'}
  for(const hidden of [{...row,id:'another'},{...row,workspaceId:'other'},{...row,sessionId:'other'},null]) {
    directory.data.content[0].text=JSON.stringify({tasks:[row,hidden]})
    assert.equal(recorded()[0].taskIndexesOnPage,undefined)
  }
  allowed.delete('visible')
  assert.doesNotMatch(JSON.stringify(audit()),/visible|alpha|private|"originalReplyVerified"|"taskIndexesOnPage"/)
})

test('diagnostic receipt ownership comes only from a revalidated reply and a matching current directory entry',()=>{
  const {events,allowed,target,audit,directory}=fixture()
  const result=nested(4,{taskId:'visible',workspaceId:'alpha'})
  result.data.content[0].text=JSON.stringify({reply:'private answer',title:'private title',sessionId:'forged',workspaceName:'private',
    source:{kind:'originalReply',replySeq:15}})
  events[3]=result
  target.evidence={files:[],exits:[],replySeq:15}
  const source=()=>{
    const data=audit()
    assert.ok(data.available)
    return data.calls[1]?.verifiedRecipient
  }
  assert.deepEqual(source(),{sessionId:'a',workspaceId:'alpha',workspaceName:'Now'})
  assert.doesNotMatch(JSON.stringify(audit()),/private|forged|Current/)
  directory.workspaces[0].name='Renamed'
  assert.equal(source()?.workspaceName,'Renamed')
  const project=directory.workspaces.shift()!
  assert.equal(source(),undefined)
  directory.workspaces.push(project)
  directory.sessions[0].workspaceId='different'
  assert.equal(source(),undefined)
  directory.sessions[0].workspaceId='alpha'
  target.evidence.replySeq=16
  assert.equal(source(),undefined)
  target.evidence.replySeq=15
  target.evidence.ambiguous=true
  assert.equal(source(),undefined)
  target.evidence.ambiguous=false
  allowed.delete('visible')
  assert.doesNotMatch(JSON.stringify(audit()),/Renamed|visible|alpha|"verifiedRecipient"/)
})
