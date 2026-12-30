import assert from 'node:assert/strict'
import test from 'node:test'
import type { Catalog } from '../src/host/directory.js'
import { queryStatus as queryWithRefresh } from '../src/host/status.js'
import type { Directory, KunState, SessionRow, Task } from '../src/shared/protocol.js'

const active = 'session-kun'
const queryStatus=(catalog:Catalog,directory:Directory,state:KunState,input:Record<string,unknown>)=>
  queryWithRefresh(catalog,directory,state.active,input,async()=>({directory,state}))
const workspace = (id:string) => ({id,name:id,path:'/fixture/' + id})
const row = (id:string, workspaceId = 'alpha', fields:Partial<SessionRow> = {}):SessionRow =>
  ({id,workspaceId,title:id,updatedAt:0,running:false,live:false,blank:false,continuedQuestions:0,...fields})
const reading = (sessionId:string, completedTurn = 0, readTurn = 0, manualUnread = false) =>
  ({sessionId,completedTurn,readTurn,manualUnread,failed:false})
const idle = {running:false,pendingInput:[]}
type Reading = ReturnType<typeof reading>
type NativeState = {running:boolean;pendingInput:string[]}

function fixture(readings:Reading[] | Error = [], native:Record<string,NativeState | Error> = {}, pending?:{event:string;agentId:string}[]) {
  const calls = {baselines:0,finalized:0,states:[] as string[]}
  const state:KunState = {
    active, chats:[{id:active,title:'Kun',createdAt:1}], history:[], tasks:[], events:[],
    flowRevision:0, flows:{workflows:[],runs:[],templates:[]},
  }
  const forbidden = () => assert.fail('Status query tried to activate a Session, read its history, or alter its read state')
  const catalog = {
    signal:new AbortController().signal,
    ctx:{
      get(name:string) {
        if (name==='typertGateway') return pending && {getPendingRemoteEvents:()=>pending}
        assert.equal(name,'sessionStatus')
        return {
          async *follow() {
            calls.baselines++
            try {
              if (readings instanceof Error) throw readings
              yield {type:'baseline',items:readings}
              assert.fail('Status query waited for a reading delta after the initial baseline')
            } finally { calls.finalized++ }
          },
          mark:forbidden,
        }
      },
      sessionController:{
        state:async ({sessionId}:{sessionId:string}) => {
          calls.states.push(sessionId)
          const value = native[sessionId] ?? (sessionId === active ? idle : undefined)
          assert.ok(value,'Unexpected state request for ' + sessionId)
          if (value instanceof Error) throw value
          return value
        },
        events:forbidden,
        readHistory:forbidden,
        resolveAgent:forbidden,
      },
      sessionQuery:{readSession:forbidden},
      sessions:{get:forbidden},
    },
  } as unknown as Catalog
  return {catalog,state,calls}
}

test('an authoritative empty reading baseline and idle Sessions produce trusted zero activity',async () => {
  const {catalog,state,calls} = fixture()
  const directory:Directory = {workspaces:[workspace('alpha')],sessions:[row('cold')]}
  const result = await queryStatus(catalog,directory,state,{})
  assert.deepEqual(result.totals,{sessions:1,running:0,waiting:0,knownWaiting:0,unread:0,requests:0,approvals:0,questions:0,otherRequests:0,continuedQuestions:0,tickets:0,errors:0})
  assert.deepEqual(result.missing,{reading:false,pendingSkipped:false,pendingSessions:0,kunPending:false})
  assert.equal(result.kun.unread,false)
  assert.equal(result.kun.running,false)
  assert.deepEqual(result.items,[])
  assert.equal(result.matched,0)
  assert.equal(result.nextOffset,null)
  assert.deepEqual(calls,{baselines:1,finalized:1,states:[active]})
})

test('unread-only uses the reading baseline, keeps Kun separate, and excludes hidden reminders',async () => {
  const {catalog,state,calls} = fixture([reading(active,1,0),reading('visible',2,2),reading('unlisted',7,2)],{visible:new Error('unavailable')})
  const directory:Directory = {
    workspaces:[workspace('alpha')],
    sessions:[row('visible','alpha',{live:true,running:true})],
  }
  const result = await queryStatus(catalog,directory,state,{filter:'unread'})
  assert.equal(result.kun.unread,true)
  assert.equal(result.totals.unread,0)
  assert.equal(result.missing.reading,false)
  assert.match(result.scope,/等待用户交互的普通会话数尚未核实/u)
  assert.doesNotMatch(result.scope,/当前没有普通会话/u)
  assert.equal(result.missing.pendingSkipped,false)
  assert.equal(result.totals.waiting,null)
  assert.equal(result.matched,0)
  assert.deepEqual(calls.states,[active,'visible'])
})

test('a failed reading baseline and one unavailable state preserve the other verified results',async () => {
  const {catalog,state,calls} = fixture(new Error('reading service unavailable'),{
    visible:{running:true,pendingInput:['approval','approval','other']},
    partial:new Error('Session state unavailable'),
  })
  const directory:Directory = {
    workspaces:[workspace('alpha')],
    sessions:[row('visible','alpha',{live:true,running:true}),row('partial','alpha',{live:true,running:true}),row('cold')],
  }
  const result = await queryStatus(catalog,directory,state,{filter:'all'})
  assert.equal(result.totals.running,2)
  assert.equal(result.totals.waiting,null)
  assert.equal(result.totals.knownWaiting,1)
  assert.equal(result.totals.unread,null)
  assert.deepEqual(result.missing,{reading:true,pendingSkipped:false,pendingSessions:1,kunPending:false})
  assert.deepEqual(result.items.find(s => s.id === 'visible')?.waiting,['approval'])
  assert.equal(result.items.find(s => s.id === 'partial')?.waiting,null)
  assert.deepEqual(result.items.find(s => s.id === 'cold')?.waiting,[])
  assert.ok(result.items.every(s => s.unread === null))
  assert.equal(result.kun.unread,null)
  assert.deepEqual(calls.states.sort(),[active,'partial','visible'].sort())
  assert.equal(calls.finalized,1)
})

test('workspace filters and paging scale to a cold 30 by 48 directory using metadata only',async () => {
  const projects = Array.from({length:30},(_,i) => workspace('workspace-' + i))
  const sessions = projects.flatMap((w,i) => Array.from({length:48},(_,j) => row(w.id + '-session-' + j,w.id,{updatedAt:i*48+j})))
  const {catalog,state,calls} = fixture([reading(sessions.at(-1)!.id,0,0,true)])
  const directory:Directory = {workspaces:projects,sessions}
  const first = await queryStatus(catalog,directory,state,{filter:'all',limit:100})
  assert.match(first.scope,/filter=all.*limit=100.*offset=0.*nextOffset/u)
  assert.equal(first.totals.sessions,1440)
  assert.equal(first.totals.unread,1)
  assert.equal(first.items[0].unread,true)
  assert.equal(first.matched,1440)
  assert.equal(first.nextOffset,100)
  assert.deepEqual(first.items.map(item => item.id),sessions.slice(-100).reverse().map(s => s.id))
  const second = await queryStatus(catalog,directory,state,{filter:'all',offset:first.nextOffset,limit:100})
  assert.match(second.scope,/filter=all.*limit=100.*offset=100.*nextOffset/u)
  assert.deepEqual(second.items.map(item => item.id),sessions.slice(-200,-100).reverse().map(s => s.id))
  const filtered = await queryStatus(catalog,directory,state,{filter:'all',workspaceId:'workspace-29',offset:46,limit:5})
  assert.equal(filtered.totals.sessions,48)
  assert.equal(filtered.matched,48)
  assert.equal(filtered.nextOffset,null)
  assert.deepEqual(filtered.items.map(item => item.id),['workspace-29-session-1','workspace-29-session-0'])
  assert.deepEqual(calls.states,[active,active,active])
})

test('receipt summaries count accessible historical tasks per Session and select the latest',async () => {
  const {catalog,state} = fixture()
  const task = (id:string, sessionId:string, createdAt:number, fields:Partial<Task> = {}):Task => ({
    id,sessionId,createdAt,title:'fixture',chatId:active,workspaceId:'alpha',kind:'dispatch',status:'accepted',...fields,
  })
  state.tasks = [
    task('dispatch-latest','receiver',20,{status:'completed',endedAt:21,evidence:{replySeq:10,exits:[],files:[]}}),
    task('dispatch-old','receiver',10,{status:'failed',endedAt:11}),
    task('dispatch-cleared','receiver',30,{cleared:true}),
    task('dispatch-unavailable','receiver',31,{workspaceId:'unlisted'}),
    task('other-workspace','other',15,{workspaceId:'beta'}),
    task('kun-old',active,12,{kind:'chat',workspaceId:undefined}),
    task('kun-latest',active,18,{kind:'chat',workspaceId:undefined,status:'running'}),
    task('archived-kun','previous-kun',22,{kind:'chat',workspaceId:undefined}),
  ]
  const directory:Directory = {
    workspaces:[workspace('alpha'),workspace('beta')],
    sessions:[row('receiver'),row('other','beta'),row('none')],
  }
  const result = await queryStatus(catalog,directory,state,{filter:'all',workspaceId:'alpha'})
  const receiver = result.items.find(s => s.id === 'receiver')
  assert.equal(receiver?.receiptCount,2)
  assert.deepEqual(receiver?.lastReceipt,{id:'dispatch-latest',status:'已返回'})
  const none = result.items.find(s => s.id === 'none')
  assert.equal(none?.receiptCount,0)
  assert.equal(none?.lastReceipt,null)
  assert.equal(result.kun.recipientCandidate,false)
  assert.ok(result.items.every(s=>s.recipientCandidate && s.id!==active))
  assert.equal(result.kun.receiptCount,2)
  assert.deepEqual(result.kun.lastReceipt,{id:'kun-latest',status:'运行中'})
  assert.match(result.scope,/kun\.id.*kun\.lastReceipt.*Kun 自身.*普通会话.*委托/u)
  assert.match(result.scope,/tasks\[\].id.*workspaceId/u)
  assert.equal(result.items.some(s => s.id === 'other'),false)
})

test('project comparisons report all visible counts for paged projects and reject malformed page arguments',async()=>{
  const {catalog,state}=fixture([reading('a',1,0),reading('b',2,1)])
  const directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('a'),row('b'),row('c','beta')]}
  const result=await queryStatus(catalog,directory,state,{filter:'all',limit:1})
  assert.deepEqual(result.projectTotals,[{workspaceId:'alpha',name:'alpha',sessions:2,running:0,waiting:0,unread:2,requests:0,approvals:0,questions:0,otherRequests:0,continuedQuestions:0,tickets:0,errors:0}])
  for(const offset of ['1',false,null]) await assert.rejects(queryStatus(catalog,directory,state,{offset}),/offset/)
})

test('exact Session status includes idle rows, never changes a global count or reveals a hidden recipient',async()=>{
  const {catalog,state,calls}=fixture([reading('a',2,0)])
  const directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('a'),row('b','beta')]}
  const one=await queryStatus(catalog,directory,state,{sessionId:'b'})
  assert.deepEqual(one.items.map(s=>s.id),['b'])
  assert.equal(one.totals.waiting,0)
  assert.equal(one.totals.sessions,1)
  assert.equal(one.totals.unread,0)
  assert.match(one.scope,/仅指定会话.*不能代表全局/)
  const full=await queryStatus(catalog,directory,state,{filter:'all',limit:1})
  assert.equal(full.totals.sessions,2)
  assert.equal(full.projectTotals.length,1)
  assert.equal(full.projectTotals[0]?.workspaceId,full.items[0]?.workspaceId)
  assert.match(full.scope,/projectTotals.*本页/u)
  assert.equal(full.totals.unread,1)
  assert.match(full.scope,/所有可见项目/)
  assert.doesNotMatch(full.scope,/不能代表全局/)
  for(const sessionId of ['b','absent','',null,active]) {
    await assert.rejects(queryStatus(catalog,directory,state,{sessionId,workspaceId:'alpha'}),/无法核实/)
  }
  assert.deepEqual(calls.states,[active,active])
  assert.equal(calls.baselines,2)
})
test('a missing role affects only the affected project; unknown is not a verified zero',async()=>{
  const {catalog,state,calls}=fixture()
  const directory:Directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('verified'),row('other','beta')],
    unverified:[{workspaceId:'alpha',count:1}]}
  const all=await queryStatus(catalog,directory,state,{filter:'all'})
  assert.match(all.scope,/等待用户交互的普通会话数尚未核实/u)
  assert.deepEqual(all.totals,{sessions:null,knownSessions:2,unverifiedPresets:1,running:null,waiting:null,knownWaiting:0,unread:null,requests:null,approvals:null,questions:null,otherRequests:null,continuedQuestions:null,tickets:null,errors:null})
  assert.deepEqual(all.items.map(s=>s.id),['verified','other'])
  assert.equal(all.projectTotals.find(p=>p.workspaceId==='alpha')?.sessions,null)
  assert.equal(all.projectTotals.find(p=>p.workspaceId==='beta')?.sessions,1)
  assert.equal((await queryStatus(catalog,directory,state,{workspaceId:'alpha'})).totals.waiting,null)
  assert.equal((await queryStatus(catalog,directory,state,{workspaceId:'beta'})).totals.waiting,0)
  assert.equal((await queryStatus(catalog,directory,state,{sessionId:'verified'})).totals.sessions,1)
  assert.deepEqual(calls.states,[active,active,active,active])
})
test('totalsOnly omits Session identities and receipts, even with an unread filter',async()=>{
  const {catalog,state}=fixture([reading('restricted-title',2)],{'restricted-title':{running:true,pendingInput:['question']}})
  const directory:Directory={workspaces:[workspace('alpha')],sessions:[row('restricted-title','alpha',{live:true})]}
  const counts=await queryStatus(catalog,directory,state,{totalsOnly:true,filter:'unread'})
  assert.deepEqual(counts.totals,{sessions:1,running:1,waiting:1,knownWaiting:1,unread:1,requests:null,approvals:0,questions:null,otherRequests:0,continuedQuestions:0,tickets:0,errors:0})
  assert.match(counts.scope,/只有数量.*哪些会话.*省略 totalsOnly/u)
  assert.equal(counts.missing.pendingSkipped,false)
  assert.deepEqual(counts.items,[])
  assert.equal(counts.nextOffset,null)
  assert.doesNotMatch(counts.scope,/limit=\d|offset=\d|nextOffset/u)
  assert.equal(counts.matched,null)
  assert.doesNotMatch(JSON.stringify(counts),/restricted-title|session-kun|lastReceipt|alpha/u)
  await assert.rejects(queryStatus(catalog,directory,state,{totalsOnly:'true'}),/totalsOnly/)
  const normal=await queryStatus(catalog,directory,state,{totalsOnly:false})
  assert.match(normal.scope,/项目与名称/u)
  assert.equal(normal.items[0]?.id,'restricted-title')
})

test('waiting status, native reminders and Kun are independent across changes',async()=>{
  const ids=['waiting-read','waiting-unread','idle-unread','idle-read']
  const readings=[reading(active,1),reading('waiting-unread',3,0),reading('idle-unread',0,0,true)]
  const waiting={running:true,pendingInput:['question']}
  const {catalog,state}=fixture(readings,{'waiting-read':waiting,'waiting-unread':waiting})
  const dir:Directory={workspaces:[workspace('alpha')],sessions:ids.map((id,i)=>row(id,'alpha',{live:i<2,running:i<2}))}
  const first=await queryStatus(catalog,dir,state,{filter:'all'})
  assert.deepEqual(first.totals,{sessions:4,running:2,waiting:2,unread:2,knownWaiting:2,requests:null,approvals:0,questions:null,otherRequests:0,continuedQuestions:0,tickets:0,errors:0})
  assert.equal(first.kun.unread,true)
  const signals=(page:typeof first)=>Object.fromEntries(page.items.map(s=>[s.id,[s.running,s.waiting,s.unread]]))
  assert.deepEqual(signals(first),{
    'waiting-read':[true,['question'],false],'waiting-unread':[true,['question'],true],
    'idle-unread':[false,[],true],'idle-read':[false,[],false],
  })
  readings.splice(0,readings.length,reading('waiting-read',1),reading('idle-read',1))
  const next=await queryStatus(catalog,dir,state,{filter:'all'})
  assert.equal(next.kun.unread,false)
  assert.deepEqual(next.totals,first.totals)
  for(const id of ids) {
    assert.equal(signals(next)[id][2],!signals(first)[id][2])
    assert.deepEqual(signals(next)[id].slice(0,2),signals(first)[id].slice(0,2))
  }
  const filtered=await queryStatus(catalog,dir,state,{filter:'unread'})
  assert.deepEqual(new Set(filtered.items.map(i=>i.id)),new Set(['waiting-read','idle-read']))
})

test('repeated totals reflect the current native request, including a resolved and a new question',async()=>{
  const native = {worker:{running:true,pendingInput:['question']}}
  const {catalog,state,calls} = fixture([],native)
  const directory = {workspaces:[workspace('alpha')],sessions:[row('worker','alpha',{running:true,live:true})]}
  const counts = async()=>queryStatus(catalog,directory,state,{totalsOnly:true})
  const pending = await counts()
  native.worker = {running:false,pendingInput:[]}
  const resolved = await counts()
  const repeated = await counts()
  native.worker = {running:true,pendingInput:['question']}
  const next = await counts()
  assert.deepEqual([pending,resolved,repeated,next].map(r=>r.totals.waiting),[1,0,0,1])
  for (const positive of [pending,next]) assert.match(positive.scope,/当前有 1 个普通会话在等待用户交互/u)
  for (const zero of [resolved,repeated]) assert.match(zero.scope,/当前没有普通会话在等待用户交互/u)
  assert.deepEqual([pending,resolved,repeated,next].map(r=>r.totals.running),[1,0,0,1])
  assert.deepEqual(calls.states.filter(id=>id==='worker'),Array(4).fill('worker'))
  assert.equal(calls.baselines,4)
  assert.equal(calls.finalized,4)
})

test('a page showing just one project still belongs to the combined directory',async()=>{
  const {catalog,state} = fixture()
  const directory:Directory={workspaces:[workspace('alpha'),workspace('beta')],
    sessions:[row('one','alpha',{updatedAt:3}),row('two','alpha',{updatedAt:2}),row('three','beta',{updatedAt:1})]}
  const page=(params:Record<string,unknown>)=>queryStatus(catalog,directory,state,{filter:'all',limit:2,...params})
  const mixed=await page({})
  assert.deepEqual(mixed.items.map(s=>s.workspaceId),['alpha','alpha'])
  assert.equal(mixed.nextOffset,2)
  assert.match(mixed.scope,/所有可见项目.*合并分页.*本页.*同一项目/u)
  assert.match(mixed.scope,/该项目共有 2 个普通会话。所有可见项目合计，普通会话共 3 个/u)
  assert.match(mixed.scope,/sessions.*普通会话数.*未统计项目个数/u)
  const next=await page({offset:mixed.nextOffset})
  assert.deepEqual(next.items.map(s=>s.workspaceId),['beta'])
  assert.match(next.scope,/合并分页/u)
  assert.match(next.scope,/该项目共有 1 个普通会话/u)
  const unknown=await queryStatus(catalog,{...directory,unverified:[{workspaceId:'alpha',count:1}]},state,{filter:'all',limit:1})
  assert.equal(unknown.projectTotals[0]?.sessions,null)
  assert.match(unknown.scope,/该项目的普通会话数尚未核实/u)
  assert.doesNotMatch(unknown.scope,/该项目共有/u)
  const local=await page({workspaceId:'alpha'})
  assert.deepEqual(local.items,mixed.items)
  assert.equal(local.nextOffset,null)
  assert.match(local.scope,/仅指定项目/u)
  assert.doesNotMatch(local.scope,/该项目共有/u)
  const combined=await page({limit:3})
  const count=await queryStatus(catalog,directory,state,{totalsOnly:true})
  for(const other of [local,combined,count]) assert.doesNotMatch(other.scope,/合并分页.*同一项目/u)
})

test('explicit cross-project status matches global scope and a contradictory scope never widens the result',async()=>{
  const {catalog,state,calls} = fixture()
  const directory:Directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('one'),row('two','beta')]}
  const ask=(params:Record<string,unknown>)=>queryStatus(catalog,directory,state,params)
  for(const params of [{allWorkspaces:true,workspaceId:'alpha'},{allWorkspaces:false},
    {allWorkspaces:'true'},{allWorkspaces:null,sessionId:'one'}]) {
    await assert.rejects(ask(params),/allWorkspaces/)
  }
  assert.equal(calls.baselines,0)
  await assert.rejects(ask({filter:'pending',workspaceId:'alpha'}),err=>{
    assert.ok(err instanceof Error)
    assert.match(err.message,/filter.*waiting/)
    assert.doesNotMatch(err.message,/limit|offset|totalsOnly|alpha|pending/)
    return true
  })
  for(const input of [{limit:0},{offset:-1}]) {
    await assert.rejects(ask(input),err=>{
      assert.ok(err instanceof Error)
      assert.equal(err.message.includes('offset'),'offset' in input)
      assert.equal(err.message.includes('limit'),'limit' in input)
      assert.doesNotMatch(err.message,/filter|totalsOnly/)
      return true
    })
  }
  const local=await ask({totalsOnly:true,workspaceId:'alpha'})
  assert.match(local.scope,/仅指定项目.*不能代表全局/)
  assert.equal(local.totals.sessions,1)
  assert.deepEqual(local.items,[])
  const page = {filter:'all',limit:1,offset:1}
  assert.deepEqual(await ask({...page,allWorkspaces:true}),await ask(page))
  assert.deepEqual(await ask({allWorkspaces:false,workspaceId:'alpha'}),await ask({workspaceId:'alpha'}))
  assert.equal((await ask({allWorkspaces:true,sessionId:'two'})).totals.sessions,1)
  await assert.rejects(ask({allWorkspaces:true,sessionId:'missing'}),/无法核实/)
})

test('recheck after sampling removes revoked workspaces, receipts, unread flags and pending rows from every aggregate',async()=>{
  const {catalog,state,calls}=fixture([reading('revoked',3)],{revoked:{running:true,pendingInput:['question']}})
  const open:Directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('ok'),row('revoked','beta',{live:true,running:true})]}
  const latest:Directory={workspaces:[workspace('alpha')],sessions:[row('ok')]}
  state.tasks.push({chatId:active,id:'receipt-hidden',sessionId:'revoked',workspaceId:'beta',status:'completed',title:'hidden',kind:'dispatch',createdAt:1})
  const query=(input:Record<string,unknown>)=>queryWithRefresh(catalog,open,active,input,async()=>({directory:latest,state}))
  const page=await query({filter:'all'})
  assert.deepEqual(page.items.map(r=>r.id),['ok'])
  assert.equal(page.matched,1)
  assert.deepEqual(page.totals,{sessions:1,running:0,unread:0,waiting:0,knownWaiting:0,requests:0,approvals:0,questions:0,otherRequests:0,continuedQuestions:0,tickets:0,errors:0})
  assert.deepEqual(page.totals,(await query({totalsOnly:true})).totals)
  assert.doesNotMatch(JSON.stringify(page),/revoked|beta|receipt-hidden|"question"/)
  await assert.rejects(query({workspaceId:'beta'}),/不可见/)
  await assert.rejects(query({sessionId:'revoked'}),/无法核实/)
  assert.equal(calls.baselines,4)
  assert.equal(calls.finalized,4)
})

test('a refreshed directory controls preset eligibility and task visibility, even for a live original row',async()=>{
  const {catalog,state}=fixture([reading('old',1)],{old:idle})
  const base:Directory={workspaces:[workspace('alpha')],sessions:[row('old','alpha',{live:true}),row('ok')]}
  const changed:Directory={workspaces:base.workspaces,sessions:[row('ok')],unverified:[{workspaceId:'alpha',count:1}]}
  state.tasks.push({chatId:active,id:'cleared-late',sessionId:'ok',workspaceId:'alpha',status:'completed',title:'secret',kind:'dispatch',createdAt:1})
  const page=await queryWithRefresh(catalog,base,active,{filter:'all'},async()=>({directory:changed,state:{...state,tasks:[]}}))
  assert.deepEqual(page.items.map(r=>[r.id,r.receiptCount]),[['ok',0]])
  assert.equal(page.totals.sessions,null)
  assert.equal(page.totals.unread,null)
  assert.equal(page.totals.knownSessions,1)
  assert.doesNotMatch(JSON.stringify(page),/old|cleared-late/)
})

test('new rows are resampled once, a moving target cannot hide a verified neighboring project',async()=>{
  const {catalog,state,calls}=fixture([reading('new',1),reading('ok',1)])
  const before:Directory={workspaces:[workspace('alpha'),workspace('beta')],sessions:[row('ok')]}
  const after:Directory={...before,sessions:[...before.sessions,row('new','beta')]}
  const stable=await queryWithRefresh(catalog,before,active,{filter:'all'},async()=>({directory:after,state}))
  assert.equal(calls.baselines,2)
  assert.equal(stable.totals.unread,2)
  let checks=0
  const moved=await queryWithRefresh(catalog,before,active,{filter:'all'},async()=>({
    directory:++checks===1?after:{...before,sessions:[...before.sessions,row('another','beta')]},state,
  }))
  assert.equal(checks,2)
  assert.equal(moved.unstable,1)
  assert.equal(moved.totals.sessions,2)
  assert.equal(moved.totals.unread,null)
  assert.equal(moved.totals.waiting,null)
  assert.equal(moved.totals.knownWaiting,0)
  assert.equal(moved.projectTotals.find(p=>p.workspaceId==='alpha')?.unread,1)
  assert.equal(moved.projectTotals.find(p=>p.workspaceId==='beta')?.unread,null)
  assert.equal(moved.items.find(r=>r.id==='another')?.waiting,null)
  assert.equal(moved.items.some(r=>r.id==='new'),false)
})

test('a late status response remains scoped to the requesting Kun conversation',async()=>{
  const {catalog,state}=fixture([reading('new-kun',2)])
  const switched={...state,active:'new-kun'}
  const directory:Directory={workspaces:[],sessions:[]}
  const result=await queryWithRefresh(catalog,directory,active,{},async()=>({directory,state:switched}))
  assert.equal(result.kun.id,active)
  assert.equal(result.kun.unread,false)
  assert.doesNotMatch(JSON.stringify(result),/new-kun/)
})

test('plain status labels describe each independent signal without changing the query',async()=>{
  const busy={running:true,pendingInput:['question']}
  const {catalog,state,calls}=fixture([reading('notice',1),reading(active,1)],{busy,[active]:busy})
  const dir:Directory={workspaces:[workspace('alpha')],sessions:[
    row('quiet'),row('notice'),row('busy','alpha',{running:true,live:true}),
  ]}
  const result=await queryStatus(catalog,dir,state,{filter:'all'})
  assert.deepEqual(Object.fromEntries(result.items.map(s=>[s.id,s.stateText])),{
    busy:'运行中，等待用户交互，无未读提醒',
    notice:'未在运行，无待交互项，有未读提醒',
    quiet:'未在运行，无待交互项，无未读提醒',
  })
  assert.equal(result.kun.stateText,'运行中，等待用户交互，有未读提醒')
  assert.deepEqual(calls.states.sort(),[active,'busy'].sort())
  assert.equal(calls.baselines,1)
  const filtered=await queryStatus(catalog,dir,state,{filter:'unread'})
  assert.equal(filtered.items[0]?.stateText,'未在运行，无待交互项，有未读提醒')
  assert.equal(filtered.kun.stateText,'运行中，等待用户交互，有未读提醒')
  const totals=await queryStatus(catalog,dir,state,{totalsOnly:true})
  assert.deepEqual(totals.items,[])
  assert.equal(totals.kun.stateText,'运行中，等待用户交互，有未读提醒')
  assert.doesNotMatch(JSON.stringify(totals),/quiet|notice|busy|session-kun/u)
})

test('unavailable read and pending data never turn into a reassuring negative',async()=>{
  const {catalog,state}=fixture(new Error('reading offline'),{[active]:new Error('pending offline')})
  const result=await queryStatus(catalog,{workspaces:[workspace('alpha')],sessions:[row('cold')]},state,{filter:'all'})
  assert.equal(result.kun.stateText,'运行状态未知，等待状态未知，未读状态未知')
  assert.equal(result.items[0]?.stateText,'未在运行，无待交互项，未读状态未知')
  assert.equal(result.missing.kunPending,true)
  assert.equal(result.missing.reading,true)
})

test('running and unread totals say which ordinary sessions are counted, even on a filtered page',async()=>{
  const {catalog,state,calls}=fixture([reading('notice',1),reading(active,1)],{[active]:{running:true,pendingInput:[]},'in-progress':{running:true,pendingInput:[]}})
  const dir:Directory={workspaces:[workspace('alpha')],sessions:[row('quiet'),row('notice'),row('other')]}
  for (const input of [{filter:'all',limit:1},{totalsOnly:true},{filter:'unread'}]){
    const result=await queryStatus(catalog,dir,state,input)
    assert.match(result.scope,/普通会话共 3 个，运行中 0 个，有未读提醒的 1 个。/u)
    assert.equal(result.kun.running,true)
  }
  dir.sessions.push(row('in-progress','alpha',{running:true,live:true}))
  const activePage=await queryStatus(catalog,dir,state,{filter:'all',limit:1})
  assert.match(activePage.scope,/普通会话共 4 个，运行中 1 个，有未读提醒的 1 个。/u)
  assert.equal(calls.baselines,4)
  const restricted=await queryStatus(catalog,{...dir,unverified:[{workspaceId:'alpha',count:1}]},state,{totalsOnly:true})
  assert.match(restricted.scope,/普通会话总数未知，运行中数量未知，有未读提醒的数量未知。/u)
  assert.doesNotMatch(restricted.scope,/运行中 [0-9]/u)
})

test('unavailable reading does not erase the known running total or imply zero unread',async()=>{
  const {catalog,state}=fixture(new Error('unavailable'))
  const query=await queryStatus(catalog,{workspaces:[workspace('alpha')],sessions:[row('idle')]},state,{})
  assert.match(query.scope,/普通会话共 1 个，运行中 0 个，有未读提醒的数量未知。/u)
})

test('one snapshot separates distinct waiting sessions, requests, other events, open tickets and native errors',async()=>{
  const requests=[
    {agentId:'a',event:'approval/request'}, {agentId:'a',event:'approval/request'},
    {agentId:'a',event:'user-questions/request'}, {agentId:'b',event:'other/request'},
    {agentId:active,event:'user-questions/request'}, {agentId:'hidden',event:'approval/request'},
  ]
  const readings=[{...reading('a',2),failed:true},{...reading('b',2,2),failed:true},reading(active,1)]
  const {catalog,state,calls}=fixture(readings,{[active]:{running:true,pendingInput:['question']}},requests)
  const directory={workspaces:[workspace('alpha')],sessions:['a','b'].map(id=>row(id,'alpha',{running:true,live:true}))}
  state.tasks=['a','b','hidden'].map(sessionId=>({
    id:sessionId,chatId:active,sessionId,workspaceId:'alpha',kind:'dispatch',ticketId:sessionId==='hidden'?'hidden':'t',
    title:'fixture',createdAt:1,status:'running',
  }))
  const page=await queryStatus(catalog,directory,state,{filter:'waiting'})
  assert.deepEqual(page.items.map(s=>[s.id,s.waiting,s.requests,s.otherRequests]),[['a',['approval','question'],3,0]])
  assert.deepEqual(page.totals,{sessions:2,running:2,waiting:1,knownWaiting:1,unread:1,errors:2,requests:3,approvals:2,questions:1,otherRequests:1,continuedQuestions:0,tickets:1})
  assert.deepEqual(page.combined,{sessions:3,running:3,waiting:2,unread:2,errors:2,requests:4,approvals:2,questions:2,otherRequests:1,continuedQuestions:null,tickets:1})
  assert.equal(page.kun.requests,1)
  assert.doesNotMatch(JSON.stringify(page),/hidden/)
  assert.deepEqual(calls.states,[active])
  const errors=await queryStatus(catalog,directory,state,{filter:'error'})
  assert.deepEqual(errors.items.map(s=>s.id),['a','b'])
  assert.match(errors.items[1].stateText,/另有其他请求/)
  requests.splice(0)
  readings[0].failed=false
  const update=await queryStatus(catalog,directory,state,{filter:'unread',totalsOnly:true})
  assert.equal(update.combined.requests,0)
  assert.equal(update.combined.errors,1)
  assert.equal(update.combined.unread,2)
})

test('session pending kinds never stand in for a request count without a gateway snapshot',async()=>{
  const {catalog,state}=fixture([],{worker:{running:true,pendingInput:['other']}})
  const directory={workspaces:[workspace('alpha')],sessions:[row('worker','alpha',{live:true,running:true})]}
  const result=await queryStatus(catalog,directory,state,{filter:'all'})
  assert.equal(result.totals.waiting,0)
  assert.equal(result.totals.requests,0)
  assert.equal(result.totals.otherRequests,null)
  assert.deepEqual(result.items[0].waiting,[])
})

test('a continued question remains answerable without making its Session run or wait',async()=>{
  const {catalog,state}=fixture([],{},[])
  const directory={workspaces:[workspace('alpha')],sessions:[row('worker','alpha',{continuedQuestions:2})]}
  const result=await queryStatus(catalog,directory,state,{})
  assert.equal(result.totals.running,0)
  assert.equal(result.totals.waiting,0)
  assert.equal(result.totals.requests,0)
  assert.equal(result.totals.continuedQuestions,2)
  assert.match(result.items[0].stateText,/可补答问题/)
  const missing={...directory,sessions:[row('cold','alpha',{continuedQuestions:undefined})]}
  assert.equal((await queryStatus(catalog,missing,state,{})).totals.continuedQuestions,null)
})
