import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queryEvidence, submittedQuestion } from './ptc-snapshot.mjs'

const workspaceId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const id='session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const taskId='cccccccc-cccc-cccc-cccc-cccccccccccc'
const session={id,workspaceId,title:'类型检查',running:false,blank:true,live:false,updatedAt:123}
const injected={text:'PRIVATE',reply:'PRIVATE',path:'/Users/PRIVATE',headers:{authorization:'Bearer PRIVATE'}}
const clean=value=>assert.doesNotMatch(JSON.stringify(value),/PRIVATE|Bearer|\/Users\//u)
const tool=(name,data,args={})=>({name,arguments:args,content:[{type:'text',text:JSON.stringify(data)},injected]})

test('status retains independent flags, unknowns and project aggregates from the tool',()=>{
  const totals={sessions:null,running:null,waiting:null,unread:null,knownWaiting:1,knownSessions:2,unverifiedPresets:1}
  const missing={reading:true,pendingSkipped:false,pendingSessions:1,kunPending:false}
  const kun={id,unread:null,running:true,waiting:[],recipientCandidate:false,receiptCount:1,lastReceipt:{id:taskId,status:'运行中'}}
  const project={workspaceId,name:'src-test',...totals}
  const row={...session,workspace:'src-test',waiting:['question'],unread:null,recipientCandidate:true}
  const evidence=queryEvidence(tool('kun_status',{
    totals:{...totals,...injected},missing:{...missing,...injected},kun:{...kun,lastReceipt:{...kun.lastReceipt,...injected}},
    items:[{...row,...injected},{...session,waiting:null}],projectTotals:[{...project,...injected}],matched:2,nextOffset:null,
  },{filter:'all',allWorkspaces:true}))
  assert.deepEqual(evidence.snapshot,{totals,missing,kun,projectTotals:[project],matched:2,nextOffset:null,items:[row,{...session,waiting:null}]})
  assert.deepEqual(evidence.counts,{nextOffset:null})
  assert.deepEqual(evidence.options,{filter:'all',allWorkspaces:true})
  clean(evidence)
})

test('totals only returns no invented candidates; an error is never a successful empty page',()=>{
  const raw={totals:{sessions:0,waiting:0},totalsOnly:true,matched:null,items:[],projectTotals:[],nextOffset:null,kun:{unread:false,waiting:[]}}
  const page=queryEvidence({name:'kun_status',output:raw,arguments:{totalsOnly:true}})
  assert.equal(page.snapshot.matched,null)
  assert.equal(page.snapshot.totals.sessions,0)
  assert.deepEqual(page.snapshot.items,[])
  assert.deepEqual(queryEvidence({name:'kun_sessions',isError:true,result:'PRIVATE',arguments:{diagnostics:true}}),
    {params:['diagnostics'],options:{diagnostics:true}})
})

test('directory retains the selected page, workspace and task index, excluding task titles and raw replies',()=>{
  const task={id:taskId,sessionId:id,workspaceId,hasReply:true}
  const workspace={id:workspaceId,name:'src-test'}
  const counts={total:3,totalTasks:4,totalWorkspaces:2,selectedWorkspaceId:workspaceId,nextOffset:2,nextTaskOffset:2,nextWorkspaceOffset:null}
  const options={workspaceId,limit:2,offset:0,taskOffset:0,workspaceOffset:0,query:'类型检查'}
  const result={...counts,sessions:[{...session,...injected}],tasks:[{...task,...injected,title:'PRIVATE'}],workspaces:[{...workspace,...injected}]}
  const page=queryEvidence(tool('kun_sessions',result,options))
  assert.deepEqual(page.counts,counts)
  assert.deepEqual(page.directory,{...counts,items:[session],tasks:[task],workspaces:[workspace]})
  assert.deepEqual(page.params,Object.keys(options))
  assert.deepEqual(page.options,options)
  clean(page)
  const empty=queryEvidence({name:'kun_sessions',result:{total:0,sessions:[],tasks:[],selectedWorkspaceId:null}})
  assert.deepEqual(empty.directory.items,[])
  assert.deepEqual(empty.directory.tasks,[])
  assert.equal(empty.directory.selectedWorkspaceId,null)
})

test('only fixture labels, valid IDs and typed fields leave the projection',()=>{
  const args={sessionId:'PRIVATE',taskId:'Bearer PRIVATE',query:'PRIVATE',PRIVATE:'PRIVATE',limit:'PRIVATE'}
  for(const raw of [
    {sessions:[{title:'PRIVATE',workspaceId:'PRIVATE',id,waiting:['PRIVATE'],running:'PRIVATE'}],workspaces:[{name:'/Users/PRIVATE'}],
      tasks:[{id:'PRIVATE',hasReply:'PRIVATE'}],total:'PRIVATE'},
    {reply:'PRIVATE',turn:1,source:injected},{available:true,calls:[injected],total:3,errors:0,omitted:0},
  ]) {
    const item=queryEvidence(tool('kun_sessions',raw,args))
    clean(item)
    assert.equal(!!item.directory,!!raw.sessions)
    assert.deepEqual(item.options,{})
  }
  clean(queryEvidence(tool('kun_status',{totals:{unread:'PRIVATE'},missing:{reading:'PRIVATE'},kun:{lastReceipt:{status:'PRIVATE'}}})))
})

test('original user event contains the entire submitted question but excludes appended references',()=>{
  const text='合成问题'.repeat(40)+'请核对最后一行'
  const task={id:taskId,title:text.slice(0,96),messageSeq:11}
  const event={seq:11,type:'user/message',data:{source:{kind:'user',rpcId:taskId},content:[{type:'text',text},{type:'text',text:'PRIVATE'}]}}
  assert.equal(submittedQuestion([event],task,text),text)
  for(const events of [[],[event,event],[{...event,seq:10}],[{...event,data:{...event.data,source:{kind:'user',rpcId:'PRIVATE'}}}]])
    assert.throws(()=>submittedQuestion(events,task,text),/原生接收/)
  assert.throws(()=>submittedQuestion([event],task,'PRIVATE'),err=>!err.message.includes('PRIVATE'))
})

test('malformed wrapped output cannot leak through parser diagnostics',()=>{
  assert.throws(()=>queryEvidence({name:'kun_sessions',content:[{type:'text',text:'Bearer PRIVATE'}]}),
    err=>err.message.includes('JSON')&&!err.message.includes('PRIVATE'))
})

test('record only fixed status descriptions and exclude any appended free text',()=>{
  const visible='未在运行，无待交互项，无未读提醒'
  const unknown='运行状态未知，等待状态未知，未读状态未知'
  const page=queryEvidence(tool('kun_status',{totals:{sessions:3},
    kun:{stateText:unknown},
    items:[{stateText:visible},{stateText:visible+' PRIVATE'},{stateText:'PRIVATE'}],
    scope:'仅指定会话，不能代表全局。',
  })).snapshot
  assert.deepEqual(page.kun,{stateText:unknown})
  assert.deepEqual(page.items,[{stateText:visible},{},{}])
  assert.equal(Object.hasOwn(page,'range'),false)
  clean(page)
})
