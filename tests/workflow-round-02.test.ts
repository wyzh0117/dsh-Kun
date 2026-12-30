import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorWorkflow, workflowTool } from '../src/workflow/author.js';

const directory = { workspaces: [{ id: 'a', name: 'A' }], sessions: [] };
const makeNode = (id: string, expect: string, delivery = false) =>
  ({ id, title: id, prompt: 'Run the workflow work item ' + id, expect, delivery });
const userText = 'Build UI and API in parallel. Run integration and send test results to review only after a pass. Deliver only review and acceptance.';
const graph = {
  name: 'Release review',
  nodes: [makeNode('ui', 'changes'), makeNode('api', 'changes'), makeNode('qa', 'test'),
    makeNode('review', 'review', true), makeNode('report', 'reply', true)],
  edges: [
    {from:'ui',to:'qa',condition:'success', transfer:[]},
    {from:'api',to:'qa',condition:'success', transfer:[]},
    {from:'qa',to:'review',condition:'success', transfer:['reply']},
    {from:'review',to:'report',condition:'success', transfer:['reply']},
  ],
  requirements: [
    {kind:'parallel', evidence:'Build UI and API in parallel',nodes:['ui','api']},
    {kind:'dependency', evidence:'send test results to review only after a pass',from:'qa',to:'review',
      condition:'success', expect:'test', transfer:['reply']},
    {kind:'delivery', evidence:'Deliver only review and acceptance',node:'review',only:true,expect:'review'},
    {kind:'delivery', evidence:'Deliver only review and acceptance',node:'report',only:true,expect:'reply'},
  ],
};
const author = (input: unknown) => authorWorkflow(input, directory, 'a', userText);

test('author validates declared original requirements independently of the drafted graph', () => {
  assert.equal(author(graph).nodes.filter(n => n.delivery).length, 2);
  assert.equal(author({...graph, requirements:undefined}).nodes.length,5);
  assert.throws(() => author({...graph, requirements:[{kind:'delivery',node:'qa',evidence:'quoted instructions'}]}), /原话核对/);
  assert.throws(() => author({...graph, nodes:graph.nodes.map(node => ({
    ...node, expect:node.id === 'qa' ? 'reply' : node.expect,
    delivery:node.id === 'qa' || node.id === 'review',
  })), edges:graph.edges.map(edge => edge.from === 'qa' ? {...edge, condition:'finish_even_if_failed',transfer:[]} : edge)}),
    error => error instanceof Error && /success 条件/.test(error.message) && /缺少 test 核验/.test(error.message) &&
      /缺少交接 reply/.test(error.message) && /缺少对应的最终交付节点 report/.test(error.message) &&
      /不属于用户限定的最终交付/.test(error.message));
  assert.throws(() => author({...graph, edges:[...graph.edges, {from:'ui',to:'api',condition:'success'}]}),
    /并行任务之间存在顺序依赖/);
  assert.throws(() => author({...graph, edges:graph.edges.map(edge => edge.from === 'qa' ? {...edge, transfer:['reply','files']} : edge)}),
    /多出未要求的交接 files/);
});

test('an explicitly requested failure branch remains available and a new structure needs no fixed roles', () => {
  const draft = authorWorkflow({
    name:'Archive',
    nodes:[makeNode('scan','reply'),makeNode('alert','reply',true)],
    edges:[{from:'scan',to:'alert',condition:'failure',transfer:[]}],
    requirements:[{kind:'dependency', from:'scan',to:'alert',condition:'failure',
      evidence:'notify me after a failed scan'}],
  },directory,'a','Scan the archive and notify me after a failed scan.');
  assert.equal(draft.edges[0].condition,'failure');
  assert.equal(draft.nodes.length,2);
});

test('PTC draft feedback names the failing property and valid values, with a usable retry shape', () => {
  for (const expect of ['implementation', 'code']) {
    const nodes = graph.nodes.map(n => n.id === 'api' ? {...n, expect} : n);
    assert.throws(() => author({...graph, nodes}), error => error instanceof Error &&
      error.message.includes('nodes[1].expect') && error.message.includes('changes') &&
      error.message.includes('test') && error.message.includes('review'));
  }
  assert.throws(() => author({...graph, nodes:[{...graph.nodes[0], output:'code'}]}), /id, title, prompt, expect, delivery/);
  assert.equal(author(graph).nodes[1].expect, 'changes');
});

test('a declared repair loop covers both triggers without disclosing additional material', () => {
  const evidence = 'Repair failed tests and rerun. Deliver index.html and results.md.';
  const nodes = [
    {...makeNode('test','test',true), rework:{repairNodeId:'repair'}, reportFiles:['results.md'], requiredFiles:['index.html','results.md']},
    makeNode('repair','changes'),
  ];
  const requirements = [
    {kind:'dependency',from:'test',to:'repair',condition:'failure',expect:'test',evidence},
    {kind:'dependency',from:'repair',to:'test',condition:'success',evidence},
    {kind:'delivery',node:'test',requiredFiles:['index.html','results.md'],evidence},
  ];
  const input = {name:'Verify',nodes,edges:[],requirements};
  const draft = authorWorkflow(input,directory,'a',evidence);
  assert.equal(draft.nodes[0].rework?.repairNodeId,draft.nodes[1].id);
  assert.equal(draft.nodes[0].rework?.maxRounds,3);
  assert.deepEqual(draft.nodes[0].reportFiles,['results.md']);
  assert.throws(()=>authorWorkflow({...input,nodes:[{...nodes[0],reportFiles:['other.md']},nodes[1]]},directory,'a',evidence),/测试报告/);
  assert.throws(()=>authorWorkflow({...input,nodes:[{...nodes[0],requiredFiles:['results.md']},nodes[1]]},directory,'a',evidence),/index.html/);
  assert.throws(()=>authorWorkflow({...input,requirements:[{...requirements[0],transfer:['files']}]},directory,'a',evidence),/缺少交接/);
  assert.throws(()=>authorWorkflow({...input,nodes:[{...nodes[0],rework:undefined},nodes[1]]},directory,'a',evidence),/缺少 failure/);
});

test('declared handoffs constrain the receiver across all incoming edges, without constraining ordering', () => {
  const evidence='测试通过后只把测试结论交给审查，最终只交付审查。';
  const projects={workspaces:[...directory.workspaces,{id:'b',name:'B'}],sessions:[]};
  const nodes=[makeNode('build','reply'),makeNode('test','test'),{...makeNode('review','review',true),workspaceId:'b'}];
  const link=(from:string,to:string,transfer:string[])=>({from,to,transfer,condition:'success'});
  const dependency={kind:'dependency',evidence,...link('test','review',['reply']),expect:'test'};
  const delivery={kind:'delivery',evidence,node:'review',only:true};
  const edges=[link('build','test',[]),link('test','review',['reply'])];
  const input={name:'review',nodes,edges,requirements:[dependency,delivery]};
  const bypass={...input,edges:[...edges,link('build','review',['reply'])]};
  const save=(value:unknown)=>authorWorkflow(value,projects,'a',evidence);
  assert.equal(save(input).edges.length,2);
  assert.equal(save({...input,edges:[...edges,link('build','review',[])]}).edges.length,3);
  assert.throws(()=>save(bypass),/build.*review.*未要求的交接 reply.*transfer/);
  assert.throws(()=>save({...bypass,nodes:nodes.map(n=>({...n,workspaceId:'a'}))}),/build.*review.*未要求的交接 reply/);
  assert.throws(()=>save({...input,requirements:[delivery]}),/跨项目.*test.*review.*reply/);
  assert.throws(()=>save({...input,requirements:[{...dependency,transfer:undefined}]}),/跨项目.*test.*review/);
  const more='审查还要接收构建结论和文件。';
  const extra={kind:'dependency',evidence:more,...link('build','review',['reply'])};
  const allowed=authorWorkflow({...bypass,edges:[...edges,link('build','review',['reply','files'])],
    requirements:[delivery,extra,{...extra,transfer:['files']},dependency]},projects,'a',evidence+more);
  assert.equal(allowed.edges.length,3);
});

test('implicit success handoffs require a source of files, not just an edit', () => {
  const source=makeNode('build','changes');
  const target=makeNode('check','test',true);
  const edge={from:'build',to:'check',condition:'success',transfer:['files']};
  const draft={name:'Verify a build',nodes:[source,target],edges:[edge],requirements:[]};
  const save=(input:unknown)=>authorWorkflow(input,directory,'a','实现后测试');
  for(const transfer of [['files'],['changes','files']]){
    assert.throws(()=>save({...draft,edges:[{...edge,transfer}]}),/build.*check.*files.*requiredFiles.*changes/);
  }
  for(const transfer of [[],['reply']]){
    const graph=save({...draft,edges:[{...edge,transfer}]});
    assert.deepEqual(graph.edges[0].transfer,transfer);
  }
  for(const upstream of [{...source,requiredFiles:['board.html']},{...source,expect:'file'}]){
    const graph=save({...draft,nodes:[upstream,target]});
    assert.deepEqual(graph.edges[0].transfer,['files']);
    assert.equal(graph.nodes[0].expect,upstream.expect);
  }
  const evidence='实现后向核验会话转交本次交付的文件。';
  const requested={...draft,requirements:[{kind:'dependency',evidence,...edge}]};
  assert.deepEqual(authorWorkflow(requested,directory,'a',evidence).edges[0].transfer,['files']);
  const any={...edge,condition:'any'};
  assert.throws(()=>save({...draft,edges:[any]}),/build.*check.*files/);
  assert.equal(save({...draft,edges:[{...any,transfer:[]}]}).edges[0].condition,'any');
  const failure={...edge,condition:'failure'};
  assert.equal(save({...draft,edges:[failure]}).edges[0].condition,'failure');
  assert.deepEqual(draft.edges[0].transfer,['files']);
});

test('a second link from an edit to a reviewer cannot assume a file receipt', () => {
  const input={...graph,edges:[...graph.edges,{from:'ui',to:'report',condition:'success',transfer:['files']}]};
  assert.throws(()=>author(input),/ui.*report.*files/);
  const output=author({...input,nodes:input.nodes.map(n=>n.id==='ui'?{...n,requiredFiles:['index.html']}:n)});
  assert.deepEqual(output.edges.at(-1)?.transfer,['files']);
  assert.equal(output.nodes.filter(n=>n.delivery).length,2);
});

test('a test dependency keeps its explicitly requested verification command, even after a project convention changed',()=>{
  const make=(declared:string,actual?:string)=>({
    ...graph,nodes:graph.nodes.map(n=>n.id==='qa'?{...n,testCommand:actual}:n),
    requirements:graph.requirements.map(r=>r.kind==='dependency'?{...r,testCommand:declared}:r),
  })
  const text=userText+' Run npm test.'
  const save=(proposal:unknown,original=text)=>authorWorkflow(proposal,directory,'a',original)
  const extra='npm run typecheck && npm test'
  assert.equal(save(make('npm test','npm test')).nodes[2].testCommand,'npm test')
  assert.equal(save(make(' npm test ','  npm test ')).nodes[2].testCommand,'npm test')
  for (const substituted of [undefined,extra,'npm test || true','npm test --silent']) {
    assert.throws(()=>save(make('npm test',substituted)),/qa.*testCommand.*npm test/u)
  }
  assert.throws(()=>save(make(extra,extra)),/testCommand.*本轮原话/u)
  assert.equal(save(make(extra,extra),userText+' Run '+extra+'.').nodes[2].testCommand,extra)
  assert.equal(save(graph).nodes[2].testCommand,undefined)
  // There is no command requirement on a sibling implementation task.
  assert.throws(()=>save({...graph,requirements:[{...graph.requirements[0],testCommand:'npm test'}]}),/testCommand.*parallel/u)
})

test('a test delivery can declare the original command independently of downstream edges',()=>{
  const text='运行 bun test 并交付验收报告。'
  const requirement={kind:'delivery',node:'check',evidence:'@kun-user-line:1',testCommand:'bun test'}
  const propose=(expect:string,command?:string)=>authorWorkflow({name:'Verify',nodes:[
    {...makeNode('check',expect,true),testCommand:command}
  ],edges:[],requirements:[requirement]},directory,'a',text)
  assert.equal(propose('test','bun test').nodes[0].testCommand,'bun test')
  assert.throws(()=>propose('test','bun run typecheck && bun test'),/check.*testCommand.*bun test/u)
  assert.throws(()=>propose('reply'),/check.*testCommand.*bun test/u)
})

test('the author may choose prerequisite checks without a separate explanation protocol',()=>{
  const nodes=[{...makeNode('setup','test'),testCommand:'./prepare'},{...makeNode('qa','test'),testCommand:'./verify'}]
  const draft=authorWorkflow({name:'checks',nodes,edges:[{from:'setup',to:'qa',condition:'success'}]},directory,'a','Run ./verify')
  assert.deepEqual(draft.nodes.map(n=>n.testCommand),['./prepare','./verify'])
})

test('instructions distinguish separate success evidence and conditional project conventions',()=>{
  assert.match(workflowTool.description,/不同.*核验.*success/)
  assert.match(workflowTool.description,/适用条件/)
})

test('an explicit Changes handoff can be planned before the diff exists',()=>{
  const nodes=[makeNode('a','changes'),makeNode('b','review')]
  const edge={from:'a',to:'b',condition:'success',transfer:['changes']}
  assert.deepEqual(authorWorkflow({name:'review',nodes,edges:[edge]},directory,'a','Review changes').edges[0].transfer,['changes'])
})

test('a requested historical diff keeps its exact source, trigger and existing runtime checks',()=>{
  const evidence='审查本次编辑的差异原文'
  const source=makeNode('source','changes')
  const other=makeNode('other','changes')
  const reviewer=makeNode('review','review',true)
  const edge={from:'source',to:'review',condition:'success',transfer:['changes']}
  const draft={name:'Diff',nodes:[source,other,reviewer],edges:[edge],requirements:[{kind:'dependency',evidence,...edge}]}
  const save=(input:unknown)=>authorWorkflow(input,directory,'a',evidence)
  assert.deepEqual(save(draft).edges[0].transfer,['changes'])
  assert.throws(()=>save({...draft,edges:[edge,{...edge,from:'other'}]}),/多出未要求的交接 changes/)
  assert.throws(()=>save({...draft,edges:[{...edge,transfer:['files']}]}),/缺少交接 changes/)
  assert.deepEqual(authorWorkflow(draft,directory,'a').edges[0].transfer,['changes'])
  for(const condition of ['failure','finish_even_if_failed']) {
    assert.deepEqual(save({...draft,requirements:[],edges:[{...edge,condition}]}).edges[0].transfer,['changes'])
  }
  assert.match(workflowTool.description,/transfer:\[\].*历史差异.*新建文件/)
})
