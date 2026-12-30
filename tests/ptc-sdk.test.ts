import assert from 'node:assert/strict'
import test from 'node:test'
import {renderToolsSdk} from '@deepseek-ai/dsh-tool-registry-ptc'
import type {SessionId} from '@deepseek-ai/dsh-session'
import {assertSupportedJsonSchema,projectToolSchema, type ToolDefinition} from '@deepseek-ai/dsh-tools'
import {installAgent} from '../src/host/agent.js'
import type {Catalog} from '../src/host/directory.js'
import type {MemoryStore} from '../src/memory/store.js'

// PTC accepts a tool registration even if *one* unsupported field causes
// the entire parameter object to render as unknown. Test the SDK projection
// after registration, not just the input schema used to build the tool.
async function bindings(ptc=true) {
  const tools=new Map<string,ToolDefinition>()
  const agent={
    id:'kun',
    ctx:{inject:(_:string[],setup:(scope:unknown)=>void)=>setup({
      tools:{
        get:(name:string)=>ptc && name==='run_code' ? {name:'run_code'} : tools.get(name),
        register:(tool:ToolDefinition)=>tools.set(tool.name,tool),
      },
      systemPrompt:{section(){},getSectionOrder:()=>1},
    })},
  }
  const catalog={
    excluded:new Set([agent.id]),
    db:{read:()=>({tasks:[]})},
    ctx:{on(){},effect(){},agents:{list:()=>[agent],get:()=>agent}},
  } as unknown as Catalog
  const installReader=await installAgent(catalog,{} as MemoryStore)
  await installReader(agent.id as SessionId)
  return tools
}

for(const [name,count] of [['kun_dispatch',1],['kun_author_workflow',2],['kun_tasks',2]] as const) {
  test('DSH PTC exposes model choices in '+name,async()=>{
    const tool=(await bindings()).get(name)
    assert.ok(tool)
    const sdk=renderToolsSdk([{...projectToolSchema(tool,false),output:tool.output.schema}])
    const signature=sdk.slice(sdk.indexOf('tools.'+name+': (args:'))
    assert.ok(signature.startsWith('tools.'+name+': (args: {'),signature.slice(0,100))
    const blocks=signature.match(/(?:model|runModel)\?: \{[^}]+\}/g)??[]
    assert.equal(blocks.length,count)
    for(const block of blocks) for(const field of ['authorization: string','provider?: string','model?: string',
      'reasoningEffort?: string','switchSession?: boolean','temporary?: boolean']) assert.ok(block.includes(field),field)
    if (name==='kun_tasks') assert.ok(signature.includes('inputs?:'))
    if (name==='kun_author_workflow') assert.ok(signature.includes('nodes:') && signature.includes('runModel?:'))
  })
}

test('every registered Kun tool has a visible PTC parameter object',async()=>{
  const tools=await bindings()
  assert.ok(tools.has('kun_read_reference'))
  const projected=[...tools.values()].map(t=>({...projectToolSchema(t,false),output:t.output.schema}))
  const sdk=renderToolsSdk(projected)
  const missing=projected.filter(t=>!sdk.includes('tools.'+t.name+': (args: {'))
  assert.deepEqual(missing.map(t=>t.name),[])
  for(const tool of projected) assertSupportedJsonSchema(tool.parameters)
})

test('Standard keeps original pagination, waiting and array constraints',async()=>{
  const tools=await bindings(false)
  const tool=tools.get('kun_tasks')!
  const {properties}=tool.parameters as {properties:Record<string,Record<string,unknown>>}
  assert.equal(properties.waitMs.minimum,0)
  assert.equal(properties.waitMs.maximum,120000)
  assert.equal(properties.inputs.minItems,1)
  assert.equal(properties.limit.maximum,100)
})
