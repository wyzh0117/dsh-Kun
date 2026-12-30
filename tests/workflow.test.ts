import assert from 'node:assert/strict';
import test from 'node:test';
import { authorNotes, authorWorkflow, workflowReceipt, workflowTool } from '../src/workflow/author.js';
import {
  applyWorkflowAction, attachmentHandoffs, dependencyNotes, emptyWorkflow, instantiateWorkflowTemplate, latestAttempt, newWorkflowEdge,
  newWorkflowNode, nextRework, readyDependencies, staleWorkflowHandoffs, templateExecutionExpands, validateWorkflow,
  untakenFailureBranches, workflowOutcome,
} from '../src/workflow/model.js';
import type { WorkflowAttempt, WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowRun, WorkflowState } from '../src/workflow/model.js';

const at = '2026-12-19T00:00:00Z';
const workspace = 'project';
const options = {
  now: at,
  workspaces: [{ id: workspace, name: 'Project' }, { id: 'other', name: 'Other' }],
  sessions: [{ id: 'session', workspaceId: workspace, title: 'Integration' }],
};
const task = (id: string): WorkflowNode => ({ ...newWorkflowNode(id, 0, 0, workspace), title: id, prompt: 'Complete the task' });
const flow = (nodes: WorkflowNode[], edges: WorkflowEdge[] = []): WorkflowDefinition => ({
  ...emptyWorkflow('flow', 'Integration checks', workspace), nodes, edges,
});
const attempt = (nodeId: string, status: WorkflowAttempt['status'], number = 1): WorkflowAttempt => ({
  id: `${nodeId}-try-${number}`, nodeId, number, status, startedAt: at,
});
const run = (...attempts: WorkflowAttempt[]): WorkflowRun => ({ workflowId: 'flow', status: 'running', attempts, confirmations: [] });
const state = (workflow: WorkflowDefinition, active?: WorkflowRun): WorkflowState => ({
  workflows: [workflow], templates: [], runs: active ? [active] : [],
});

test('a reply chain passes the immediate reply, leaving an intentional summary or a direct handoff to the author', () => {
  const check = { ...task('test'), expect:'test' as const };
  const review = { ...task('review'), expect:'review' as const };
  const report = { ...task('report'), delivery:true };
  const reply = (from:string,to:string):WorkflowEdge => ({...newWorkflowEdge(from+'-'+to,from,to),transfer:['reply']});
  const viaReview = [reply('test','review'),reply('review','report')];
  const chain = flow([check,review,report],viaReview);
  const receipt = workflowReceipt(chain);
  assert.ok(receipt.review?.some(s=>s.includes('直接上游') && s.includes('原件')));
  assert.ok(receipt.review?.some(s=>['「test」','「report」','「review」','转述'].every(part=>s.includes(part))));
  assert.deepEqual(receipt.dependencies,[['test','success','review',['reply']],['review','success','report',['reply']]]);
  const direct = {...chain,edges:[...viaReview,reply('test','report')]};
  assert.ok(authorNotes(direct).every(s=>!s.includes('直接上游')));
  assert.deepEqual(chain.edges,viaReview);
  assert.match(workflowTool.description,/直接上游/);
});

test('draft feedback flags detached outputs and weak test edges without rewriting intentional branches', () => {
  const check = { ...task('test'), expect:'test' as const, rework:{ repairNodeId:'repair', maxRounds:3 } };
  const review = { ...task('review'), delivery:true };
  const report = { ...task('report'), delivery:true };
  const edge = newWorkflowEdge('e','test','review');
  const graph = validateWorkflow(flow([check,review,report,task('repair')], [{...edge,condition:'finish'}]));
  const notes = dependencyNotes(graph);
  assert.equal(notes.length, 2);
  assert.ok(notes.some(n=>n.includes('report')) && notes.some(n=>n.includes('review')));
  assert.deepEqual(workflowReceipt(graph).review,authorNotes(graph));
  assert.ok(authorNotes(graph).some(n=>n.includes('reply')));
  assert.ok(authorNotes({...graph,nodes:graph.nodes.map(n=>({...n,delivery:true}))}).some(n=>n.includes('delivery=false')));
  assert.equal(graph.edges[0]?.condition,'finish');
  assert.deepEqual(dependencyNotes({ ...graph, edges:[edge,newWorkflowEdge('e2','review','report')] }),[]);
  assert.deepEqual(dependencyNotes({ ...graph, edges:[] }),[]);
});

test('the start button cannot dispatch a different draft from the one inspected', () => {
  const draft = flow([task('front')]);
  const start = { type:'start' as const, workflowId:draft.id, base:JSON.stringify(draft) };
  const revised = flow([{...task('front'), prompt:'A different task'}]);
  assert.throws(() => applyWorkflowAction(state(revised),start,options), /草稿已更新/);
  assert.throws(() => applyWorkflowAction(state(draft),{...start,base:undefined},options), /草稿已更新/);
  assert.equal(applyWorkflowAction(state(draft),start,options).runs[0]?.status,'running');
});

test('mixed join cannot bypass a required input, and transfers only selected references from matching attempts', () => {
  const required = { ...newWorkflowEdge('req', 'test', 'review'), transfer: ['files'] as const };
  const optional = { ...newWorkflowEdge('opt', 'fast', 'review'), condition: 'any' as const };
  const slow = { ...newWorkflowEdge('slow-edge', 'slow', 'review'), condition: 'any' as const };
  const graph = flow(['test', 'review', 'fast', 'slow'].map(task), [{ ...required, transfer: [...required.transfer] }, optional, slow]);
  const fast = attempt('fast', 'passed');
  const refs = [
    { kind: 'files' as const, label: 'Test log', reference: 'file:test.log' },
    { kind: 'reply' as const, label: 'Reply', reference: 'message:1' },
  ];
  for (const status of ['running', 'cancelled', 'failed', 'finished', 'unknown'] as const) {
    assert.equal(readyDependencies(graph, 'review', run(fast, attempt('test', status))).ready, false);
  }
  const pass = { ...attempt('test', 'passed', 2), result: { references: refs } };
  const ready = readyDependencies(graph, 'review', run(fast, attempt('slow', 'running'), attempt('test', 'failed'), pass));
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.edges.map(item => item.attempt.id), [pass.id, fast.id]);
  assert.deepEqual(attachmentHandoffs(ready.edges), [refs[0]]);
});

test('custom confirmation is tied to the observed attempt, and finish excludes cancellation but accepts completed failure', () => {
  const first = { ...newWorkflowEdge('qa', 'qa', 'ship'), condition: 'custom' as const, rule: 'No blockers' };
  const second = { ...newWorkflowEdge('log', 'logging', 'ship'), condition: 'finish' as const };
  const graph = flow(['qa', 'logging', 'ship'].map(task), [first, second]);
  const qa = attempt('qa', 'finished');
  const active = run(qa, attempt('logging', 'cancelled'));
  assert.equal(readyDependencies(graph, 'ship', active).ready, false);
  const confirmed = applyWorkflowAction(state(graph, active), {
    type: 'confirm-edge', workflowId: graph.id, base:JSON.stringify(graph), edgeId: first.id, attemptId: qa.id, confirmed: true,
  }, options);
  assert.equal(readyDependencies(graph, 'ship', confirmed.runs[0]).ready, false);
  confirmed.runs[0].attempts[1].status='failed';
  assert.equal(readyDependencies(graph, 'ship', confirmed.runs[0]).ready, true);
  confirmed.runs[0]!.attempts.push(attempt('qa', 'finished', 2));
  assert.equal(readyDependencies(graph, 'ship', confirmed.runs[0]).ready, false);
  assert.throws(() => applyWorkflowAction(confirmed, {
    type: 'confirm-edge', workflowId: graph.id, base:JSON.stringify(graph), edgeId: first.id, attemptId: qa.id, confirmed: true,
  }, options), /失效/);
});

test('a declined required condition needs attention in the graph and its parent',()=>{
  const edge = { ...newWorkflowEdge('gate','a','b'), condition:'custom' as const, rule:'check' };
  const child = flow([task('a'),task('b')],[edge]);
  const upstream = attempt('a','passed');
  const parent = { ...flow([{ ...task('parent'), target:{kind:'subflow',workflow:child} }]), id:'root' };
  const active = { ...run(upstream,attempt('parent','running')), workflowId:parent.id };
  const updated = applyWorkflowAction(state(parent,active),{
    type:'confirm-edge',workflowId:parent.id,base:JSON.stringify(parent),edgeId:'gate',attemptId:upstream.id,confirmed:false,
  });
  const held = updated.runs[0]!;
  assert.equal(workflowOutcome(child,held),'attention');
  assert.equal(workflowOutcome(parent,held),'attention');
  assert.equal(readyDependencies(child,'b',held).ready,false);
  held.attempts.push(attempt('a','passed',2));
  assert.equal(readyDependencies(child,'b',held).pendingConfirmations.length,1);
});

test('automatic repair has at most three rounds, and manual retry preserves previous handoffs', () => {
  const testNode = { ...task('qa'), rework: { repairNodeId: 'repair', maxRounds: 3 } };
  const graph = validateWorkflow(flow([testNode, task('repair'), task('review')], [newWorkflowEdge('handoff', 'qa', 'review')]));
  const active = run(attempt('qa', 'failed'));
  for (let round = 1; round <= 3; round++) {
    const repair = nextRework(graph, active)[0]!;
    assert.equal(repair.nodeId, 'repair');
    assert.equal(repair.rework.round, round);
    active.attempts.push({ ...attempt('repair', 'running', round), rework: repair.rework });
    assert.deepEqual(nextRework(graph, active), []);
    latestAttempt(active, 'repair')!.status = 'passed';
    const retry = nextRework(graph, active)[0]!;
    assert.equal(retry.nodeId, 'qa');
    active.attempts.push({ ...attempt('qa', 'failed', round + 1), rework: retry.rework });
  }
  assert.deepEqual(nextRework(graph, active), []);
  const prior = latestAttempt(active, 'qa')!;
  const review = { ...attempt('review', 'passed'), handoffs: { handoff: prior.id } };
  active.attempts.push(review);
  const manual = applyWorkflowAction(state(graph, active), { type: 'retry', workflowId: graph.id, nodeId: 'qa', attemptId: prior.id }, options);
  assert.deepEqual(manual.runs[0]!.retries, ['qa']);
  assert.throws(() => applyWorkflowAction(manual, { type: 'retry', workflowId: graph.id, nodeId: 'qa', attemptId: prior.id }, options));
  manual.runs[0]!.attempts.push(attempt('qa', 'running', 5));
  assert.deepEqual(staleWorkflowHandoffs(manual.runs[0], review), ['handoff']);
});

test('graph edit locks dispatched definition and handoffs while allowing layout; concurrent stale edits fail', () => {
  const graph = flow([task('qa'), task('review')], [newWorkflowEdge('handoff', 'qa', 'review')]);
  const active = state(graph, run(attempt('review', 'running')));
  assert.throws(() => applyWorkflowAction(active, { type: 'edit', workflowId: graph.id, workflow: { ...graph, edges: [] } }), /交接/);
  const moved = { ...graph, nodes: graph.nodes.map(node => ({ ...node, x: 320 })) };
  const updated = applyWorkflowAction(active, { type: 'edit', workflowId: graph.id, workflow: moved, base: JSON.stringify(graph) });
  assert.equal(updated.workflows[0]?.nodes[1]?.x, 320);
  assert.throws(() => applyWorkflowAction(updated, { type: 'edit', workflowId: graph.id, workflow: graph, base: JSON.stringify(graph) }), /重新编辑/);
  assert.throws(() => validateWorkflow({ ...graph, edges: [...graph.edges, newWorkflowEdge('loop', 'review', 'qa')] }), /循环/);
});

test('templates snapshot only structural fields, pin versions, remove cross-project bindings, and reject self nesting', () => {
  const original = { ...task('qa'), target: { kind: 'existing' as const, sessionId: 'session' }, secret: 'mock', approval: true };
  const graph = flow([original]);
  const saved = applyWorkflowAction(state(graph, run(attempt('qa', 'passed'))), {
    type: 'save-template', workflowId: graph.id, graphId: graph.id, selected: ['qa'], id: 'template', name: 'Checks',
  }, options);
  const template = saved.templates[0]!;
  const text = JSON.stringify(template);
  assert.doesNotMatch(text, /secret|approval|passed|attempts/);
  const remapped = instantiateWorkflowTemplate(template, 1, 'cross', 'other', true, options.sessions);
  assert.equal(remapped.nodes[0]?.workspaceId, 'other');
  assert.equal(remapped.nodes[0]?.target.kind, 'auto');
  const pinned = instantiateWorkflowTemplate(template, 1, 'same', workspace, true, options.sessions);
  assert.deepEqual(pinned.nodes[0]?.target, original.target);
  const fresh = instantiateWorkflowTemplate(template, 1, 'fresh', workspace, false, options.sessions);
  assert.deepEqual(fresh.nodes[0]?.target,{kind:'new'});
  const updated = applyWorkflowAction(saved, {
    type: 'update-template', workflowId: graph.id, graphId: graph.id, selected: [], templateId: template.id,
  }, options);
  assert.deepEqual(updated.templates[0]?.versions.map(value => value.version), [1, 2]);
  const duplicate = { type: 'duplicate-template', templateId: template.id, version: 2, id: 'independent' } as const;
  const copies = applyWorkflowAction(updated, duplicate, options);
  assert.deepEqual(copies.templates[1]?.versions.map(value => value.version), [1]);
  assert.deepEqual(copies.templates[1]?.versions[0]?.workflow, updated.templates[0]?.versions[1]?.workflow);
  assert.doesNotMatch(JSON.stringify(copies.templates[1]), /secret|approval|passed|attempts/);
  assert.throws(() => applyWorkflowAction(copies, duplicate, options), /已存在/);
  assert.throws(() => applyWorkflowAction(updated, { ...duplicate, version: 3 }, options), /版本已失效/);
  assert.equal(pinned.template?.version, 1);
  const nested = flow([{ ...task('nested'), target: { kind: 'subflow', workflow: pinned } }]);
  assert.throws(() => applyWorkflowAction({ ...saved, workflows: [nested] }, {
    type: 'update-template', workflowId: nested.id, graphId: nested.id, selected: [], templateId: template.id,
  }, options), /递归/);
  assert.equal(templateExecutionExpands(graph, { ...graph, nodes: [{ ...original, prompt: 'Send to a new recipient' }] }), true);
});

test('remapping cannot silently preserve an original target embedded in instructions', () => {
  const sessionId = 'session-' + crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const source = {...flow([{...task('review'),workspaceId,prompt:'Read ' + sessionId,
    target:{kind:'existing' as const,sessionId}}]),workspaceId};
  const template={id:'source',name:'Review',versions:[{version:1,workflow:source,at:new Date().toISOString()}]};
  const catalog=[{id:sessionId,workspaceId,title:'Original'}];
  assert.throws(()=>instantiateWorkflowTemplate(template,1,'copy',workspaceId,false,catalog),/旧项目/);
  assert.equal(instantiateWorkflowTemplate(template,1,'copy',workspaceId,true,catalog).nodes[0].target.kind,'existing');
  source.nodes[0].prompt='Work in ' + workspaceId;
  assert.throws(()=>instantiateWorkflowTemplate(template,1,'copy','other',true,catalog),/旧项目/);
})

test('templates reject credentials even in nested nodes, while keeping variable references', () => {
  const data = (prompt: string) => state(flow([{ ...task('parent'), target: { kind: 'subflow', workflow: {
    ...flow([{ ...task('child'), prompt }]), id: 'inside',
  } } }]));
  const action = { type: 'save-template', id: 't', workflowId: 'flow', graphId: 'flow', selected: [], name: 'Build' } as const;
  const save = (prompt: string) => applyWorkflowAction(data(prompt), { ...action, selected: [] }, options);
  assert.throws(() => save('TOKEN=example-literal-123'), /凭据/);
  assert.throws(() => save('参见 @[另一项目](dsh-session:Im90aGVyIg)'), /会话引用/);
  assert.throws(() => validateWorkflow(flow([{ ...task('qa'), expect: 'test', testCommand: 'echo dsh-session:Im90aGVyIg' }])), /会话引用/);
  const ready = save('TOKEN=$BUILD_TOKEN');
  assert.throws(() => applyWorkflowAction(ready, { type: 'rename-template', templateId: 't', name: 'password=example-123' }), /凭据/);
});

test('independent failure keeps a group from showing final delivery as passed', () => {
  const graph = flow([task('qa'), { ...task('report'), delivery: true }]);
  assert.equal(workflowOutcome(graph, run(attempt('qa', 'failed'), attempt('report', 'passed'))), 'attention');
});

test('an exact test command is kept as authored and cannot change after dispatch', () => {
  const testCommand = 'npm test -- --suite integration';
  const graph = flow([{ ...task('qa'), expect: 'test', testCommand }]);
  const stored = applyWorkflowAction(state(graph), { type: 'edit', workflowId: graph.id, workflow: graph });
  assert.equal(stored.workflows[0]?.nodes[0]?.testCommand, testCommand);
  const changed = { ...graph, nodes: [{ ...graph.nodes[0]!, testCommand: 'npm test' }] };
  assert.throws(() => applyWorkflowAction(state(graph, run(attempt('qa', 'running'))), {
    type: 'edit', workflowId: graph.id, workflow: changed,
  }), /已派发/);
  assert.throws(() => validateWorkflow({ ...graph, nodes: [{ ...graph.nodes[0]!, expect: 'reply' }] }), /核验命令/);
});

test('authoring generates only an editable draft with stable fresh IDs, evidence, and an explicit directory scope', () => {
  const input = {
    name: 'Workflow draft',
    nodes: [
      { id: 'front', title: 'Frontend', prompt: 'Fix the display', expect: 'file', delivery: false },
      { id: 'qa', title: 'Integration', prompt: 'Run npm test', expect: 'test', testCommand: 'npm test', delivery: true },
      { id: 'review', title: 'Review', prompt: 'Review findings', expect: 'review', sessionId: 'session', delivery: true },
    ],
    edges: [{ from: 'front', to: 'qa', condition: 'success', transfer: ['changes'] }, { from: 'qa', to: 'review', condition: 'success', transfer: ['files'] }],
  };
  const draft = authorWorkflow(input, options);
  assert.equal(workflowTool.parameters.type, 'object');
  const parameters=workflowTool.parameters.properties
  assert.deepEqual(parameters.edges.items.properties.condition.enum,['success','finish','any','custom','failure'])
  assert.deepEqual(parameters.requirements.items.properties.condition.enum,parameters.edges.items.properties.condition.enum)
  assert.equal(draft.workspaceId, null);
  assert.equal(draft.nodes[0]?.workspaceId, null);
  assert.deepEqual(draft.nodes[0]?.target, { kind: 'new' });
  assert.equal(draft.nodes[1]?.testCommand, 'npm test');
  assert.deepEqual(draft.nodes.map(n => n.delivery), [false, true, true]);
  assert.deepEqual(workflowReceipt(draft), {
    workflowId: draft.id, status: 'draft', dispatched: false, deliveries: ['Integration','Review'],
    next:'已保存方案。需要执行时可按授权启动此流程。',
    evidence: ['test','review'],
    checks: [
      {title:'Frontend', evidence:'file', delivery:false,target:{kind:'new'}},
      {title:'Integration', evidence:'test', delivery:true,target:{kind:'new'},testCommand:'npm test'},
      {title:'Review', evidence:'review', delivery:true,target:{kind:'existing',sessionId:'session'}},
    ],
    dependencies: [['Frontend','success','Integration',['changes']],['Integration','success','Review',['files']]],
  });
  assert.throws(() => authorWorkflow({ ...input, start: 'yes' }, options), /start/);
  assert.throws(() => authorWorkflow({ ...input, nodes: [{ ...input.nodes[0], delivery: 'false' }] }, options), /最终交付标记/);
  const exception = authorWorkflow({...input,edges:[{from:'qa',to:'review',condition:'finish_even_if_failed'}]},options);
  assert.equal(exception.edges[0]?.condition,'finish');
  assert.deepEqual(draft.nodes[2]?.target, { kind: 'existing', sessionId: 'session' });
  assert.equal(draft.nodes[2]?.workspaceId, workspace);
  assert.ok(draft.nodes[0]!.x < draft.nodes[1]!.x && draft.nodes[1]!.x < draft.nodes[2]!.x);
  assert.equal(draft.edges[0]?.to, draft.nodes[1]?.id);
  assert.notEqual(draft.id, authorWorkflow(input, options).id);
  assert.throws(() => authorWorkflow(input, options, 'unknown'), /Workspace/);
  assert.throws(() => authorWorkflow({ ...input, nodes: [...input.nodes.slice(0, 2), { ...input.nodes[2], workspaceId: 'other' }] }, options), /不匹配/);
  assert.throws(() => authorWorkflow({ ...input, run: true }, options), /字段/);
  assert.throws(() => authorWorkflow({ ...input, edges: [{ from: 'front', to: 'missing', condition: 'success' }] }, options), /未知任务/);
  assert.throws(() => authorWorkflow({ ...input, nodes:input.nodes.slice(0,1) }, options), /未知任务标识 qa.*同一次调用.*nodes/);
});

test('a queued manual retry marks a previously passed graph in progress', () => {
  const graph = flow([{ ...task('report'), delivery: true }]);
  const completed = run(attempt('report', 'passed'));
  assert.equal(workflowOutcome(graph, completed), 'passed');
  assert.equal(workflowOutcome(graph, { ...completed, retries: ['report'] }), 'running');
});

test('only inactive failure branches are skipped and a completed report cannot turn an actual failure into success', () => {
  const graph = flow(['test', 'repair', 'verify', 'report'].map(task), [
    {...newWorkflowEdge('failure', 'test', 'repair'), condition:'failure'},
    newWorkflowEdge('retry', 'repair', 'verify'),
    {...newWorkflowEdge('summary', 'test', 'report'), condition:'finish'},
  ]);
  const complete = run(attempt('test','passed'), attempt('report','passed'));
  assert.deepEqual([...untakenFailureBranches(graph,complete)],['repair','verify']);
  assert.equal(workflowOutcome(graph,complete),'passed');
  const failed = run(attempt('test','failed'),attempt('repair','passed'),attempt('verify','passed'),
    {...attempt('report','passed'),handoffs:{summary:'test-try-1'}});
  assert.equal(workflowOutcome(graph,failed),'attention');
});

test('required deliverables survive save and cannot escape the project or change after dispatch', () => {
  const work = { ...task('work'), requiredFiles:['src/widget.html','test/report.md'] };
  const graph = flow([work]);
  const edit = { type:'edit' as const, workflowId:graph.id, workflow:graph };
  const saved = applyWorkflowAction(state(graph), edit, options);
  assert.deepEqual(saved.workflows[0].nodes[0].requiredFiles,work.requiredFiles);
  for (const path of ['../outside', '/absolute', 'dsh-session:abc','a/../b','']) {
    assert.throws(() => validateWorkflow(flow([{...work,requiredFiles:[path]}])),/相对路径/);
  }
  assert.throws(() => applyWorkflowAction(state(graph,run(attempt('work','running'))),
    {...edit, workflow:flow([{...work,requiredFiles:['other.md']}])},options));
});

test('same-project fallback rejects only identifiers of bindings actually replaced across subflows', () => {
  const gone = 'session-' + crypto.randomUUID();
  const kept = 'session-' + crypto.randomUUID();
  const nested = { ...flow([{ ...task('test'), target: { kind:'existing' as const, sessionId:gone },
    expect:'test' as const, testCommand:'npm test' }]), id:'nested' };
  const source = flow([
    { ...task('kept'), target:{kind:'existing',sessionId:kept}, prompt:'Read ' + kept },
    { ...task('container'), target:{kind:'subflow',workflow:nested} },
  ]);
  const template = { id:'template', name:'Tasks', versions:[{version:1, workflow:source, at}] };
  const copy = () => instantiateWorkflowTemplate(template, 1, 'copy', workspace, true, [{id:kept,workspaceId:workspace,title:'Allowed'}]);
  const result = copy();
  assert.deepEqual(result.nodes[0].target, {kind:'existing',sessionId:kept});
  const child = result.nodes[1].target;
  assert.ok(child.kind === 'subflow');
  assert.equal(child.workflow.nodes[0].target.kind,'new');
  source.nodes[0].prompt = 'Read ' + gone;
  assert.throws(copy, /旧项目/);
  source.nodes[0].prompt = 'Read ' + kept;
  nested.nodes[0].testCommand = 'npm test -- ' + gone;
  assert.throws(copy, /旧项目/);
});

test('unbound file deliveries distinguish a dynamic output from a named file contract',()=>{
  const item={...task('review'),delivery:true,expect:'file' as const,prompt:'Prepare a report.'}
  const open=flow([item])
  const receipt=workflowReceipt(open)
  assert.ok(receipt.review?.some(s=>/review.*文件名.*requiredFiles.*修订/u.test(s)))
  assert.ok(!receipt.dispatched)
  assert.equal(item.requiredFiles,undefined)
  const named=workflowReceipt(flow([{...item,requiredFiles:['review.md']}]))
  assert.ok(!named.review?.some(s=>s.includes('文件名')))
  assert.deepEqual(named.checks[0].requiredFiles,['review.md'])
  const message=workflowReceipt(flow([{...item,expect:'reply'}]))
  assert.ok(!message.review?.some(s=>s.includes('文件名')))
})
