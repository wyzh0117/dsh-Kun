import * as i18n from '../src/client/i18n.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { transformSync } from 'esbuild'
import * as jsx from 'react/jsx-runtime'
import * as models from '../src/shared/models.js'
import { workflowAccess } from '../src/host/workflow-access.js'
import type { Citation, FileRef, Task } from '../src/shared/protocol.js'
import { emptyWorkflow, newWorkflowNode } from '../src/workflow/model.js'

const file:FileRef={kind:'files',path:'private/note.txt',seq:8}
const task:Task={id:'cleared',sessionId:'source-a',workspaceId:'A',title:'private title',chatId:'kun',
  kind:'workflow',workflowId:'w',createdAt:1,cleared:true,status:'completed',evidence:{files:[file],exits:[]}}
const graph=emptyWorkflow('w','flow','A')
graph.nodes.push({...newWorkflowNode('n',0,0,'A'),target:{kind:'subflow',workflow:emptyWorkflow('nested','inner','B')}})
function snapshot(other=true,source=true) {
  const directory={
    workspaces:(other?['A','B']:['A']).map(id=>({id,name:id,path:id})),
    sessions:source?[{id:'source-a',workspaceId:'A',title:'A',updatedAt:0,running:false,live:true,blank:false}]:[],
  }
  const access=workflowAccess({tasks:[task],flows:{workflows:[graph],templates:[],runs:[]}},directory)
  return {...directory,tasks:access.projectTask(task),flows:access.projectFlows()}
}

// Run Original and its read hook in memory. Inspect the JSX before passive
// effects run, so a cached title or button cannot hide behind later cleanup.
const code=transformSync(readFileSync(new URL('../src/client/panel.tsx',import.meta.url),'utf8'),
  {loader:'tsx',jsx:'automatic',format:'cjs'}).code
function fixture(info:object) {
  const requests:{action:string;input:object;signal:AbortSignal;resolve:(value:unknown)=>void}[]=[]
  let state:unknown, previous:string|undefined, cleanup:(()=>void)|undefined, effect:(()=>void)|undefined
  const hooks={
    useState:()=>[state,(next:unknown)=>{state=next}],
    useEffect:(setup:()=>()=>void,deps:unknown[])=>{
      const key=JSON.stringify(deps)
      if(previous!==key) effect=()=>{cleanup?.();cleanup=setup();previous=key}
    },
  }
  const call=(action:string,input:object,signal:AbortSignal)=>new Promise(resolve=>requests.push({action,input,signal,resolve}))
  const modules:Record<string,unknown>={'./i18n.js':i18n,'../shared/models.js':models,react:hooks,'react/jsx-runtime':jsx,'./api.js':{call},'./markdown.js':{SourceMarkdown:'markdown'}}
  const panel={exports:{} as {Original:(props:object)=>unknown;citationVisible:(state:object,c:Citation)=>boolean}}
  new Function('module','require',code)(panel,(name:string)=>modules[name]??{})
  const cited:Citation[]=[]
  let click:(()=>void)|undefined
  function render(snapshot:object) {
    click=undefined
    const tree=panel.exports.Original({state:snapshot,info,cite:(c:Citation)=>cited.push(c)})
    const result=JSON.stringify(tree,(_key,value)=>{
      if(value?.className==='kun-btn kun-action') click=value.onClick
      return value
    })
    effect?.()
    effect=undefined
    return result
  }
  return {render,requests,citationVisible:panel.exports.citationVisible,cite(){
    assert.ok(click)
    click()
    return cited.at(-1)!
  }}
}

function denied(tree:string) {
  assert.match(tree,/来源不可访问/)
  assert.doesNotMatch(tree,/private|source-a|note.txt|查看回复|打开原会话|引用文件|引用原回复|markdown/)
}

test('open workflow reply and file lose all metadata on nested revocation and reread on restore, including cleared tasks',async()=>{
  for(const attachment of [undefined,file]) {
    const {render,requests}=fixture({type:'result',task,file:attachment})
    const full=snapshot(), limited=snapshot(false)
    // Clearing hides activity cards only. The authorized inbox still retains this receipt.
    assert.deepEqual(full.tasks.map(t=>t.id),[task.id])
    assert.deepEqual(limited.tasks,[])
    assert.equal(limited.sessions.length,1)
    render(full)
    assert.equal(requests[0].action,attachment?'artifact':'result')
    assert.deepEqual(requests[0].input,attachment?{id:'source-a',ref:file,taskId:task.id}:{id:task.id})
    requests[0].resolve({text:'private text',files:attachment?undefined:[file]})
    await Promise.resolve()
    const shown=render(full)
    assert.match(shown,/private text/)
    assert.match(shown,/note.txt/)
    assert.match(shown,attachment?/引用文件/:/引用原回复/)
    denied(render(limited))
    assert.ok(requests[0].signal.aborted)
    assert.equal(requests.length,1)
    assert.doesNotMatch(render(full),/private text/)
    assert.equal(requests.length,2)
    requests[1].resolve({text:'new version'})
    await Promise.resolve()
    assert.match(render(full),/new version/)
  }
})

test('a late response cannot repopulate a revoked or restored original',async()=>{
  const {render,requests}=fixture({type:'result',task})
  render(snapshot())
  denied(render(snapshot(false)))
  render(snapshot())
  requests[0].resolve({text:'private text'})
  await Promise.resolve()
  assert.doesNotMatch(render(snapshot()),/private text/)
  denied(render(snapshot(true,false)))
})

test('ordinary activity files use the source session, never an inferred task from the same path',async()=>{
  const item={...file,sessionId:'source-a',workspaceId:'A',turn:1,title:'note.txt',recordedAt:1}
  const {render,requests}=fixture({type:'item',file:item})
  render(snapshot())
  assert.deepEqual(requests[0].input,{id:'source-a',ref:item})
  requests[0].resolve({text:'ordinary text'})
  await Promise.resolve()
  assert.match(render(snapshot(false)),/ordinary text/)
  assert.equal(requests.length,1)
  denied(render(snapshot(false,false)))
})

test('reply and file buttons pin workflow provenance so draft labels follow projected permissions',async()=>{
  for(const attachment of [undefined,file]) {
    const {render,requests,cite,citationVisible}=fixture({type:'result',task,file:attachment})
    render(snapshot())
    requests[0].resolve({text:'body'})
    await Promise.resolve()
    render(snapshot())
    const source=cite()
    assert.equal(source.workflowId,'w')
    assert.equal(source.workspaceId,'A')
    assert.equal(source.kind,attachment?'file':'task')
    assert.equal(attachment?source.taskId:source.id,task.id)
    assert.equal(attachment?source.id:source.sessionId,task.sessionId)
    assert.equal(citationVisible(snapshot(),source),true)
    assert.equal(citationVisible(snapshot(false),source),false)
    assert.equal(citationVisible(snapshot(true,false),source),false)
    assert.equal(citationVisible(snapshot(),source),true)
  }
})

test('old task labels require a visible task while project files remain independent of sibling projects',()=>{
  const {citationVisible}=fixture({})
  const prior:Citation={kind:'task',id:task.id,label:task.title}
  assert.equal(citationVisible({...snapshot(),tasks:[task]},prior),true)
  assert.equal(citationVisible(snapshot(false),prior),false)
  const own:Citation={kind:'file',id:task.sessionId,label:'note.txt',workspaceId:'A'}
  assert.equal(citationVisible(snapshot(false),own),true)
  assert.equal(citationVisible(snapshot(false,false),own),false)
})
