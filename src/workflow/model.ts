import { closed, type Task, type Material, type KunState, type Directory } from '../shared/protocol.js';
import type { ModelRequest, ModelRoute } from '../shared/models.js';
import { containsCredential } from '../shared/credentials.js';

export type WorkflowWorkspace = { id: string; name: string; path?:string; paths?:string[] };
export type WorkflowSession = { workspaceId: string; id: string; title: string };
export const workflowExpectations = ['reply', 'test', 'review', 'changes', 'file', 'manual'] as const;
export type WorkflowExpectation = typeof workflowExpectations[number];
export type WorkflowTransfer = 'reply' | 'files' | 'changes' | 'sources';
export type WorkflowCondition = 'success' | 'finish' | 'any' | 'custom' | 'failure';

export type WorkflowDefinition = {
  id: string;
  name: string;
  workspaceId: string | null;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  version?: number;
  origin?: { id: string; version: number };
  template?: { id: string; version: number };
};

export type WorkflowTarget =
  | { kind: 'auto' }
  | { kind: 'new' }
  | { kind: 'existing'; sessionId: string }
  | { kind: 'subflow'; workflow: WorkflowDefinition };

export type WorkflowModel = ModelRoute;
export type WorkflowAssignment = {
  model?: ModelRoute;
  modelRequest?: Omit<ModelRequest, 'authorization'>;
  modelIssue?: string;
  pendingSelection?: true;
  // A switch is bound to the exact preflight selection and only this run.
  switchFrom?: ModelRoute;
  continues?: string;
};

export type WorkflowNode = {
  id: string;
  title: string;
  prompt: string;
  workspaceId: string | null;
  target: WorkflowTarget;
  delivery: boolean;
  expect?: WorkflowExpectation;
  cwd?: string;
  testCommand?: string;
  requiredFiles?: string[];
  reportFiles?: string[];
  writeFiles?: string[];
  testFiles?: string[];
  materials?: Material[];
  agentPreset?: string;
  model?: ModelRoute;
  modelRequest?: Omit<ModelRequest, 'authorization' | 'switchSession' | 'temporary'>;
  modelIssue?: string;
  x: number;
  y: number;
  rework?: { repairNodeId: string; maxRounds: number; repairTransfer?: WorkflowTransfer[]; retryTransfer?: WorkflowTransfer[] };
};

export type WorkflowEdge = {
  id: string;
  from: string;
  to: string;
  condition: WorkflowCondition;
  rule?: string;
  transfer: WorkflowTransfer[];
};

export type WorkflowStatus = 'claimed' | 'running' | 'unknown' | 'blocked' | 'passed' | 'failed' | 'cancelled' | 'finished';
export type WorkflowReference = { digest?: string; kind: WorkflowTransfer; label: string; reference: string };
export type MaterialRedirect = { index:number; root:string; authorization:string };
export type BlockedMaterial = { index:number; workspaceId:string; path:string; root?:string };
export type WorkflowResult = { blockedMaterial?:BlockedMaterial; modelBlocked?: true; receiptOnly?: true; executionError?: true; checkId?: string; noProgress?: true; summary?: string; references?: WorkflowReference[]; ambiguous?: true };
export type WorkflowRework = { failedAttemptId: string; round: number; phase: 'repair' | 'retry' };
export type WorkflowAttempt = {
  id: string;
  nodeId: string;
  number: number;
  status: WorkflowStatus;
  sessionId?: string;
  createSession?: boolean;
  sessionCreated?: true;
  assignment?: WorkflowAssignment;
  startedAt: string;
  endedAt?: string;
  receiptId?: string;
  /** Follow-up has arrived but the replacement result is not yet usable. */
  waitingUpdate?: true;
  needsRetest?: string;
  stoppedAt?: string;
  handoffs?: Record<string, string>;
  result?: WorkflowResult;
  rework?: WorkflowRework;
  retryInput?: string;
  materialRoots?: Record<number,string>;
  /** Older nested executions stay in Trajectory, never in the new child run. */
  superseded?: true;
};

export type WorkflowConfirmation =
  | { edgeId: string; attemptId: string; confirmed: boolean; at: string }
  | { nodeId: string; attemptId: string; confirmed: boolean; at: string };
export type WorkflowRun = {
  workflowId: string;
  id?: string;
  originId?: string;
  authorKey?: string;
  modelRetries?: string[];
  chatId?: string;
  workflow?: WorkflowDefinition;
  materials?: Record<string, Material[]>;
  inputs?: Record<string, string>;
  assignments?: Record<string, WorkflowAssignment>;
  startModels?: Record<string, WorkflowAssignment['modelRequest']>;
  inputSource?: {sessionId:string; workspaceId?:string};
  status: 'running' | 'paused' | 'stopped';
  attempts: WorkflowAttempt[];
  clearedAttempts?: number;
  confirmations: WorkflowConfirmation[];
  retries?: string[];
  /** Prior attempt ID -> one pending retry, including when the run is paused. */
  retryInputs?: Record<string, string>;
  retryRoots?: Record<string,Record<number,string>>;
};
export type WorkflowTemplate = {
  id: string;
  name: string;
  versions: { version: number; at: string; workflow: WorkflowDefinition }[];
};
export type WorkflowState = {
  workflows: WorkflowDefinition[];
  templates: WorkflowTemplate[];
  runs: WorkflowRun[];
  versions?: WorkflowDefinition[];
};

export type WorkflowContent = Pick<WorkflowDefinition, 'nodes' | 'edges'> & { chatId: string };
export type WorkflowAction = { base?: string; runId?: string } & (
  | { type: 'create'; id: string; name: string; workspaceId: string | null; initial?: WorkflowContent }
  | { type: 'edit'; workflowId: string; workflow: WorkflowDefinition }
  | { type: 'rename'; workflowId: string; name: string }
  | { type: 'duplicate'; workflowId: string; id: string; name: string }
  | { type: 'start'; workflowId: string; version?: number; models?: Record<string, ModelRequest>; adopt?: Record<string, string>; materials?: Record<string, Material[]>; inputs?: Record<string,string> }
  | { type: 'pause' | 'resume' | 'stop' | 'delete'; workflowId: string }
  | { type: 'stop-node'; workflowId: string; nodeId: string }
  | { type: 'embed' | 'upgrade'; workflowId: string; graphId: string; nodeId: string; sourceId: string; version?: number; x?: number; y?: number }
  | { type: 'retry'; workflowId: string; nodeId: string; attemptId: string; input?: string; model?: ModelRequest; redirects?:MaterialRedirect[] }
  | { type: 'assign'; workflowId: string; nodeId: string; model: ModelRequest }
  | { type: 'confirm-edge'; workflowId: string; edgeId: string; attemptId: string; confirmed: boolean }
  | { type: 'confirm-node'; workflowId: string; nodeId: string; attemptId: string; confirmed: boolean }
  | { type: 'save-template'; workflowId: string; graphId: string; selected: string[]; id: string; name: string }
  | { type: 'update-template'; workflowId: string; graphId: string; selected: string[]; templateId: string }
  | { type: 'rename-template'; templateId: string; name: string }
  | { type: 'duplicate-template'; templateId: string; version: number; id: string }
  | { type: 'instantiate'; templateId: string; version: number; id: string; workspaceId: string | null; reuseSessions: boolean }
);

export type WorkflowActionOptions = {
  assignment?: WorkflowAssignment;
  retryRoots?: Record<number,string>;
  now?: string;
  workspaces?: readonly WorkflowWorkspace[];
  sessions?: readonly WorkflowSession[];
};

const conditions: readonly WorkflowCondition[] = ['success', 'finish', 'any', 'custom', 'failure'];
const transfers: readonly WorkflowTransfer[] = ['reply', 'files', 'changes', 'sources'];
const terminal = new Set<WorkflowStatus>(['passed', 'failed', 'cancelled', 'finished', 'blocked']);

const fail = (message: string): never => { throw new Error(message) };
function required(value: string, label: string) {
  if (typeof value !== 'string' || !value.trim()) fail(label);
  return value.trim();
}

export function emptyWorkflow(id: string, name: string, workspaceId: string | null): WorkflowDefinition {
  return { id, name, workspaceId, nodes: [], edges: [] };
}

export function newWorkflowNode(id: string, x: number, y: number, workspaceId: string | null): WorkflowNode {
  return { id, x, y, workspaceId, title: '', prompt: '', delivery: false, expect: 'reply', target: { kind: 'auto' } };
}

export function newWorkflowEdge(id: string, from: string, to: string): WorkflowEdge {
  return { id, from, to, condition: 'success', transfer: [] };
}

export function allWorkflowGraphs(workflow: WorkflowDefinition): WorkflowDefinition[] {
  return [workflow, ...workflow.nodes.flatMap(node => node.target.kind === 'subflow' ? allWorkflowGraphs(node.target.workflow) : [])];
}

export function graphProjects(root: WorkflowDefinition) {
  return new Set(allWorkflowGraphs(root).flatMap(g =>
    [g.workspaceId, ...g.nodes.map(n => n.workspaceId)].filter((id): id is string => !!id)))
}

export function findWorkflowGraph(workflow: WorkflowDefinition, id: string) {
  return allWorkflowGraphs(workflow).find(graph => graph.id === id);
}

export function replaceWorkflowGraph(workflow: WorkflowDefinition, revision: WorkflowDefinition): WorkflowDefinition {
  if (workflow.id === revision.id) return revision;
  return {
    ...workflow,
    nodes: workflow.nodes.map(node => node.target.kind === 'subflow' ? {
      ...node,
      target: { kind: 'subflow', workflow: replaceWorkflowGraph(node.target.workflow, revision) },
    } : node),
  };
}

export function workflowLevels(graph: WorkflowDefinition): Map<string, number> {
  const levels = new Map<string, number>();
  const incoming = new Map(graph.nodes.map(node => [node.id, { count: 0, children: [] as string[] }]));
  for (const edge of graph.edges) {
    const from = incoming.get(edge.from);
    const to = incoming.get(edge.to);
    if (!from || !to) fail('连线的任务不存在');
    from!.children.push(edge.to);
    to!.count++;
  }
  const ready = graph.nodes.filter(node => incoming.get(node.id)?.count === 0).map(node => node.id);
  ready.forEach(id => levels.set(id, 0));
  for (const id of ready) {
    for (const child of incoming.get(id)!.children) {
      const entry = incoming.get(child)!;
      levels.set(child, Math.max(levels.get(child) ?? 0, levels.get(id)! + 1));
      if (--entry.count === 0) ready.push(child);
    }
  }
  if (ready.length !== graph.nodes.length) fail('连线会造成循环依赖');
  return levels;
}

export const workflowNodeWidth = 218;
export const workflowNodeHeight = 102;

export function arrangeWorkflow(graph: WorkflowDefinition): WorkflowDefinition {
  const levels = workflowLevels(graph);
  const columns = new Map<number, string[]>();
  for (const [node, depth] of levels) {
    const column = columns.get(depth) ?? [];
    column.push(node);
    columns.set(depth, column);
  }
  return { ...graph, nodes: graph.nodes.map(node => {
    const depth = levels.get(node.id)!;
    const column = columns.get(depth)!;
    return { ...node, x: depth * (workflowNodeWidth + 94), y: (column.indexOf(node.id) - (column.length - 1) / 2) * (workflowNodeHeight + 34) };
  }) };
}

function validateInput(input: string) {
  if (containsCredential(required(input,'请提供本次任务补充'))) fail('任务补充不能携带凭据。请使用宿主配置。');
}

export function validateMaterials(items: Material[]) {
  if (!Array.isArray(items)) return fail('请提供材料数组');
  for (const item of items) {
    if (!item || typeof item !== 'object') fail('材料引用无效');
    if ('name' in item && item.name!==undefined && (typeof item.name!=='string'||!item.name.trim())) fail('材料名称无效');
    if (item.kind === 'upload' || item.kind === 'delivery') {
      required(item.taskId,'请指定材料来源任务');
      const n = item.kind === 'upload' ? item.index : item.seq;
      if (!Number.isSafeInteger(n) || n < 0) fail('材料上传序号或交付事件序号无效');
      if (item.kind === 'delivery') required(item.path,'请指定交付路径');
    } else if (item.kind === 'path' || item.kind === 'latest') {
      required(item.workspaceId,'请指定材料所属项目');
      required(item.path,'请指定文件路径');
      if (item.root!==undefined) required(item.root,'请指定来源目录');
      if (item.followPrimary!==undefined && typeof item.followPrimary!=='boolean') fail('followPrimary 必须为布尔值');
      if (item.followPrimary && item.root!==undefined) fail('固定来源目录和跟随主目录不能同时指定');
      if (Object.keys(item).some(key=>!['kind','workspaceId','path','root','followPrimary'].includes(key)))
        fail('路径材料仅使用 kind、workspaceId、path、root 或 followPrimary');
    } else fail('材料类型无效，请使用 upload、delivery、path 或 latest');
  }
}

function mustWaitFor(g: WorkflowDefinition, id:string, before:string, seen = new Set<string>()): boolean {
  if (id === before) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const incoming = g.edges.filter(e => e.to === id);
  const any = incoming.filter(e => e.condition === 'any');
  const waits = (e: WorkflowEdge) => mustWaitFor(g,e.from,before,new Set(seen));
  return incoming.some(e=>e.condition !== 'any' && waits(e)) || any.length > 0 && any.every(waits);
}

// A required join cannot consume both outcomes of one check. Keep only
// facts common to every alternative, so a valid optional route stays usable.
function checkReachability(g: WorkflowDefinition) {
  const facts=new Map<string,Map<string,boolean>>();
  for (const [id] of [...workflowLevels(g)].sort((a,b)=>a[1]-b[1])) {
    const required=new Map<string,boolean>();
    const choices: Map<string,boolean>[]=[];
    const add=(key:string,pass:boolean)=>{
      if (required.has(key) && required.get(key)!==pass)
        fail('任务「'+g.nodes.find(n=>n.id===id)?.title+'」不可达，要求同一上游同时通过和失败');
      required.set(key,pass);
    };
    for (const edge of g.edges.filter(e=>e.to===id)) {
      const branch=new Map(facts.get(edge.from));
      if (edge.condition==='success' || edge.condition==='failure' || edge.condition==='any')
        branch.set(edge.from,edge.condition!=='failure');
      if (edge.condition==='any') choices.push(branch);
      else branch.forEach((pass,key)=>add(key,pass));
    }
    if (choices.length) {
      const possible=choices.filter(branch=>[...branch].every(([k,v])=>!required.has(k) || required.get(k)===v));
      if (!possible.length) fail('任一通过的候选与必要条件冲突，请核对依赖');
      possible[0].forEach((v,k)=>{ if (possible.every(b=>b.get(k)===v)) add(k,v) });
    }
    facts.set(id,required);
  }
}

function checkWriteConflicts(g: WorkflowDefinition) {
  const writers = new Map<string,WorkflowNode[]>();
  function collect(n: WorkflowNode, owner: WorkflowNode, workspace: string | null) {
    if (n.target.kind === 'subflow') {
      const child = n.target.workflow;
      child.nodes.forEach(c=>collect(c,owner,child.workspaceId ?? workspace));
      return;
    }
    for (const file of new Set([...n.writeFiles ?? [], ...n.requiredFiles ?? []])) {
      const key = JSON.stringify([n.workspaceId ?? workspace,n.cwd ?? (n.target.kind==='existing' ? n.target.sessionId : null),file]);
      const others = writers.get(key) ?? [];
      for (const other of others) if (other.id !== owner.id && !mustWaitFor(g,other.id,owner.id) && !mustWaitFor(g,owner.id,other.id))
        fail('「' + other.title + '」和「' + owner.title + '」可能并发写入 ' + file + '，请分开输出、安排先后或指定汇总者。');
      writers.set(key, [...others, owner]);
    }
  }
  for (const n of g.nodes) collect(n,g.nodes.find(t=>t.rework?.repairNodeId===n.id) ?? n,g.workspaceId);
}

export function validateWorkflow(workflow: WorkflowDefinition) {
  const ids = new Set<string>();
  function unique(id: string) {
    required(id, '缺少标识');
    if (ids.has(id)) fail('工作流中的标识重复');
    ids.add(id);
  }
  function visit(graph: WorkflowDefinition, versions: ReadonlySet<string>) {
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) fail('无效的工作流结构');
    unique(graph.id);
    required(graph.name, '请填写工作流名称');
    if (graph.workspaceId !== null) required(graph.workspaceId, '工作流的 Workspace 无效');
    const lineage = new Set(versions);
    if (graph.template) {
      const { id, version } = graph.template;
      required(id, '模板标识无效');
      if (!Number.isSafeInteger(version) || version < 1) fail('模板版本无效');
      if (lineage.has(id)) fail('不能递归嵌入模板');
      lineage.add(id);
    }
    const nodeIds = new Set(graph.nodes.map(node => node.id));
    const repairs = new Set<string>();
    for (const node of graph.nodes) {
      unique(node.id);
      required(node.title, '请填写任务名称');
      if (typeof node.prompt !== 'string') fail('请填写任务要求');
      if (node.agentPreset !== undefined) required(node.agentPreset, '会话预设无效');
      if (node.model) {
        required(node.model.provider, '请指定模型提供方');
        required(node.model.model, '请指定模型名称');
        if (node.model.reasoningEffort !== undefined) required(node.model.reasoningEffort, '推理档位无效');
      }
      if (node.modelRequest) {
        const { provider, model, reasoningEffort } = node.modelRequest;
        if (!model && !reasoningEffort) fail('请指定模型或推理档位');
        if (provider !== undefined) required(provider,'请指定模型提供方');
        if (model !== undefined) required(model,'请指定模型名称');
        if (reasoningEffort !== undefined) required(reasoningEffort,'推理档位无效');
      }
      if (node.agentPreset && !['new','auto'].includes(node.target?.kind))
        fail('已有会话沿用自身设置，预设仅用于新建会话');
      if ((node.model || node.modelRequest || node.modelIssue) && node.target?.kind === 'subflow')
        fail('请给子工作流内的具体任务指定模型');
      if (node.cwd!==undefined) required(node.cwd,'请指定工作目录');
      if (node.materials !== undefined) validateMaterials(node.materials);
      if (node.testFiles !== undefined && node.expect !== 'test') fail('testFiles 仅用于测试节点');
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) fail('任务位置无效');
      if (typeof node.delivery !== 'boolean') fail('交付标记无效');
      if (node.expect !== undefined && !workflowExpectations.includes(node.expect)) fail('交付条件无效');
      if (node.testCommand !== undefined && (node.expect !== 'test' || typeof node.testCommand !== 'string' || !node.testCommand.trim() || node.testCommand.length > 4000)) {
        fail('核验命令仅用于原始测试命令，通过条件必须为测试');
      }
      for (const paths of [node.requiredFiles, node.testFiles, node.writeFiles]) if (paths !== undefined && (!Array.isArray(paths) || node.target?.kind === 'subflow' ||
          paths.some(path => typeof path !== 'string' || !path.trim() || path !== path.trim() ||
            path.split('/').some(part => !part || part === '.' || part === '..') || /[\\:\x00-\x1f]/u.test(path)))) {
        fail('必需文件请填写项目内相对路径，每行一项，不得包含上级目录或会话引用。');
      }
      if (node.reportFiles !== undefined && (node.expect !== 'test' || !Array.isArray(node.reportFiles) ||
          node.reportFiles.some(path => !node.requiredFiles?.includes(path)))) {
        fail('测试报告仅用于测试任务，路径必须在必需文件中。');
      }
      // DSH expands bare Session URIs in user text before the model runs.
      // A reusable task must not silently import another Session's transcript.
      if (/dsh-session:[A-Za-z0-9_-]/u.test(node.prompt) || /dsh-session:[A-Za-z0-9_-]/u.test(node.testCommand ?? '')) {
        fail('工作流任务说明和命令不能内嵌会话引用。请用连线选择交接内容，或在启动后明确引用。');
      }
      if (node.workspaceId !== null) required(node.workspaceId, '任务的 Workspace 无效');
      if (!node.target) fail('缺少执行目标');
      switch (node.target.kind) {
        case 'auto':
        case 'new':
          break;
        case 'existing':
          required(node.target.sessionId, '请选定 Session');
          required(node.workspaceId!, '请选择 Session 所属的 Workspace');
          break;
        case 'subflow':
          visit(node.target.workflow, lineage);
          break;
        default:
          fail('执行目标无效');
      }
      if (node.rework) {
        for (const list of [node.rework.repairTransfer,node.rework.retryTransfer]) if (list !== undefined &&
            (!Array.isArray(list) || list.some(kind=>!transfers.includes(kind)))) fail('返工交接内容无效');

        const { repairNodeId, maxRounds } = node.rework;
        if (repairNodeId === node.id || !nodeIds.has(repairNodeId) || repairs.has(repairNodeId)) fail('每个自动返工任务必须单独配置');
        if (!Number.isInteger(maxRounds) || maxRounds < 1) fail('自动返工轮次必须为正整数');
        repairs.add(repairNodeId);
      }
    }
    const pairs = new Set<string>();
    for (const edge of graph.edges) {
      unique(edge.id);
      const pair = JSON.stringify([edge.from, edge.to]);
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || pairs.has(pair)) fail('连线无效或重复');
      pairs.add(pair);
      if (!conditions.includes(edge.condition)) fail('连线条件无效');
      if (edge.condition === 'custom') required(edge.rule!, '请描述自定义条件');
      if (!Array.isArray(edge.transfer) || edge.transfer.some(kind => !transfers.includes(kind))) fail('交接内容无效');
      // An ordinary upstream producer can also repair its own work.
      // A parallel or downstream node cannot double as a repair target.
      if (repairs.has(edge.to) && graph.nodes.some(n=>n.rework?.repairNodeId===edge.to && n.id===edge.from))
        fail('返工回线不能重复设置普通触发');
    }
    if (graph.nodes.some(node => repairs.has(node.id) && (node.rework || (node.delivery && isRepairNode(graph,node.id)) || node.target.kind === 'subflow'))) {
      fail('自动返工任务须为独立 Session 任务');
    }
    workflowLevels(graph);
    for (const node of graph.nodes) {
      const repair = node.rework?.repairNodeId;
      if (repair && graph.edges.some(e=>e.from===repair || e.to===repair) && !graph.edges.some(e=>e.from===repair && e.to===node.id && e.condition==='success'))
        fail('修复者须是该任务的直接必需上游或独立修复节点');
    }
    checkWriteConflicts(graph);
    checkReachability(graph);
  }
  visit(workflow, new Set());
  return workflow;
}

export function latestAttempt(run: WorkflowRun | undefined, nodeId: string): WorkflowAttempt | undefined {
  return run?.attempts.findLast(attempt => attempt.nodeId === nodeId && !attempt.superseded);
}

export function attachmentHandoffs(passedEdges: readonly { edge: WorkflowEdge; attempt: WorkflowAttempt }[]) {
  return passedEdges.flatMap(({ edge, attempt }) =>
    (attempt.result?.references ?? []).filter(ref => edge.transfer.includes(ref.kind)));
}

export type WorkflowReadiness = {
  ready: boolean;
  reason?: string;
  pendingConfirmations: { edgeId: string; attemptId: string; rule: string }[];
  edges: { edge: WorkflowEdge; attempt: WorkflowAttempt }[];
};

export function readyDependencies(graph: WorkflowDefinition, nodeId: string, run?: WorkflowRun, label: (text:string) => string = text => text): WorkflowReadiness {
  const pendingConfirmations: WorkflowReadiness['pendingConfirmations'] = [];
  const edges: WorkflowReadiness['edges'] = [];
  const pending: string[] = [];
  let any = 0;
  let anyPassed = false;
  for (const edge of graph.edges.filter(link => link.to === nodeId)) {
    const attempt = latestAttempt(run, edge.from);
    const busy = run?.retries?.includes(edge.from) || reworkForFailure(graph, run, attempt)
      || (attempt && staleWorkflowHandoffs(run, attempt).length > 0);
    const confirmed = run?.confirmations.findLast(item => 'edgeId' in item && item.edgeId === edge.id && item.attemptId === attempt?.id);
    // A rejected admission can be retried, but never counts as execution.
    const observed = attempt && !attempt.waitingUpdate && !busy && attempt.status !== 'blocked' && attempt.status !== 'cancelled' && !attempt.needsRetest &&
      !(attempt.status === 'finished' && attempt.result?.ambiguous) && terminal.has(attempt.status);
    if (edge.condition === 'any') any++;
    if (edge.condition === 'custom' && observed && !confirmed) {
      pendingConfirmations.push({ edgeId: edge.id, attemptId: attempt.id, rule: edge.rule ?? '' });
    }
    const satisfied = observed && (
      edge.condition === 'finish' ||
      edge.condition === 'failure' && attempt.status === 'failed' ||
      edge.condition === 'custom' && confirmed?.confirmed === true ||
      (edge.condition === 'success' || edge.condition === 'any') && attempt.status === 'passed'
    );
    if (satisfied && !(edge.condition==='any' && anyPassed)) {
      edges.push({ edge, attempt });
      if (edge.condition === 'any') anyPassed = true;
    } else if (edge.condition !== 'any') {
      const title = graph.nodes.find(node => node.id === edge.from)?.title ?? edge.from;
      pending.push(`${title} · ${label(confirmed?.confirmed === false ? '条件未满足' : observed ? '待满足交付条件' : '等待结果证据')}`);
    }
  }
  if (any && !anyPassed) pending.push(label('等待至少一项可选上游通过'));
  return { ready: !pending.length, reason: pending.join(label('；')) || undefined, pendingConfirmations, edges };
}

function reworkForFailure(graph: WorkflowDefinition, run: WorkflowRun | undefined, failed: WorkflowAttempt | undefined) {
  if (!run || run.status === 'stopped' || failed?.result?.executionError || failed?.result?.noProgress || failed?.waitingUpdate || failed?.status !== 'failed' || staleWorkflowHandoffs(run, failed).length) return;
  const rule = graph.nodes.find(node => node.id === failed.nodeId)?.rework;
  if (!rule || run.retries?.includes(failed.nodeId)) return;
  const round = (failed.rework?.phase === 'retry' ? failed.rework.round : 0) + 1;
  if (round > (rule.maxRounds ?? 3) || latestAttempt(run, rule.repairNodeId)?.stoppedAt) return;
  const repair = run.attempts.findLast(attempt => attempt.rework?.failedAttemptId === failed.id && attempt.rework.phase === 'repair');
  if (repair && terminal.has(repair.status) && repair.status !== 'passed' && repair.status !== 'finished' &&
      !run.retries?.includes(repair.nodeId)) return;
  return { rule, repair, round };
}

export function nextRework(graph: WorkflowDefinition, run: WorkflowRun): { nodeId: string; rework: WorkflowRework }[] {
  return graph.nodes.flatMap(node => {
    const failed = latestAttempt(run, node.id);
    const next = reworkForFailure(graph, run, failed);
    if (!failed || !next || next.repair && next.repair.status !== 'passed') return [];
    const phase = next.repair ? 'retry' : 'repair';
    return [{ nodeId: next.repair ? node.id : next.rule.repairNodeId, rework: { failedAttemptId: failed.id, round: next.round, phase } }];
  });
}

export function isTerminalAttempt(attempt: WorkflowAttempt | undefined): boolean {
  return !!attempt && terminal.has(attempt.status);
}

export function canRetarget(graph: WorkflowDefinition, node: WorkflowNode, run?: WorkflowRun) {
  if (!run || node.target.kind === 'subflow' || isRepairNode(graph,node.id) || run.retries?.includes(node.id)) return false;
  const attempts = run.attempts.filter(a => a.nodeId === node.id);
  return attempts.length > 0 && attempts.every(a => a.status === 'blocked' && !a.receiptId);
}

export function isRepairNode(graph: WorkflowDefinition, nodeId: string): boolean {
  return graph.nodes.some(node => node.rework?.repairNodeId === nodeId) && !graph.edges.some(e=>e.to===nodeId || e.from===nodeId);
}

export function canRetryRepair(graph: WorkflowDefinition, attempt: WorkflowAttempt, run?: WorkflowRun) {
  if (!run || attempt.rework?.phase !== 'repair' || attempt.status === 'passed' || !isTerminalAttempt(attempt)) return false;
  const source = graph.nodes.find(node => node.rework?.repairNodeId === attempt.nodeId);
  const failure = source && latestAttempt(run, source.id);
  return failure?.status === 'failed' && failure.id === attempt.rework.failedAttemptId &&
    !staleWorkflowHandoffs(run, attempt).length;
}

// These are questions for the author, never extra execution conditions.
export function dependencyNotes(graph: WorkflowDefinition) {
  const notes: string[] = [];
  for (const node of graph.nodes) {
    if (isRepairNode(graph, node.id)) continue;
    const outgoing = graph.edges.filter(e => e.from === node.id);
    if (graph.edges.length && !outgoing.length && !graph.edges.some(e => e.to === node.id)) {
      notes.push('「' + node.title + '」没有连线，运行时会立即开始。请核对它是否应当等待其他任务。');
    }
    if (node.expect === 'test' || node.expect === 'review') {
      for (const edge of outgoing) if (edge.condition === 'finish') {
        const title = graph.nodes.find(n => n.id === edge.to)?.title;
        notes.push('即使「' + node.title + '」失败，仍可触发「' + title + '」。要求通过后才能继续时请选「所有必要上游通过」。');
      }
    }
  }
  return notes;
}

export function workflowOutcome(workflow: WorkflowDefinition, run?: WorkflowRun): 'draft' | 'running' | 'paused' | 'passed' | 'attention' {
  if (!run) return 'draft';
  if (run.status === 'stopped') return 'attention';
  if (run.status === 'paused') return 'paused';
  const requiredNodes = workflow.nodes.filter(node => !isRepairNode(workflow, node.id));
  if (requiredNodes.some(node => {
    const attempt = latestAttempt(run, node.id);
    return attempt && (attempt.waitingUpdate || attempt.needsRetest || staleWorkflowHandoffs(run, attempt).length) && !run.retries?.includes(node.id);
  })) return 'attention';
  const completed = requiredNodes.filter(node => latestAttempt(run, node.id)?.status === 'passed' && !run.retries?.includes(node.id));
  const finalDeliveries = requiredNodes.filter(node => node.delivery);
  const skipped = untakenFailureBranches(workflow, run);
  if (requiredNodes.length && finalDeliveries.every(node => completed.includes(node)) &&
      requiredNodes.every(node => completed.includes(node) || skipped.has(node.id))) return 'passed';
  if (finalDeliveries.some(node => skipped.has(node.id))) return 'attention';
  if (requiredNodes.some(node => {
    const attempt = latestAttempt(run, node.id);
    if ((!attempt || run.retries?.includes(node.id)) && !skipped.has(node.id)) {
      return workflow.edges.some(edge => edge.to === node.id && edge.condition === 'custom' &&
        !run.retries?.includes(edge.from) && run.confirmations.some(item => 'edgeId' in item &&
          item.edgeId === edge.id && item.attemptId === latestAttempt(run,edge.from)?.id && !item.confirmed));
    }
    const repair = reworkForFailure(workflow, run, attempt)?.repair;
    if (repair && ['unknown','finished'].includes(repair.status) && !run.retries?.includes(repair.nodeId)) return true;
    if (node.target.kind === 'subflow' && attempt?.status === 'running' &&
        workflowOutcome(node.target.workflow, run) === 'attention') return true;
    return attempt?.status === 'blocked' || attempt?.status === 'unknown' || attempt?.status === 'finished' || attempt?.status === 'cancelled' ||
      attempt?.status === 'failed' && !reworkForFailure(workflow, run, attempt) && !run.retries?.includes(node.id);
  })) return 'attention';
  return 'running';
}

export function untakenFailureBranches(workflow: WorkflowDefinition, run: WorkflowRun) {
  const skipped = new Set<string>();
  if (!workflow.edges.some(e => e.condition === 'failure')) return skipped;
  const levels = workflowLevels(workflow);
  for (const [id] of [...levels].sort((a,b) => a[1] - b[1])) {
    if (latestAttempt(run, id) || run.retries?.includes(id)) continue;
    const incoming = workflow.edges.filter(e => e.to === id);
    const any = incoming.filter(e => e.condition === 'any');
    if (incoming.some(e => e.condition !== 'any' && (skipped.has(e.from) ||
        e.condition === 'failure' && latestAttempt(run, e.from)?.status === 'passed' && !run.retries?.includes(e.from))) ||
        any.length && any.every(e => skipped.has(e.from))) skipped.add(id);
  }
  return skipped;
}

export function staleWorkflowHandoffs(run: WorkflowRun | undefined, attempt: WorkflowAttempt): string[] {
  if (!run) return [];
  const edges = run.workflow && allWorkflowGraphs(run.workflow).flatMap(g=>g.edges);
  function version(a:WorkflowAttempt, edge?:WorkflowEdge) {
    if (!edge || !terminal.has(a.status) || a.status==='blocked' || a.status==='cancelled') return;
    const refs = a.result?.references?.filter(r=>edge.transfer.includes(r.kind)) ?? [];
    if (edge.transfer.some(k=>!refs.some(r=>r.kind===k))) return;
    // An unchanged file is the same handoff even after a new attempt.
    // No digest means we need the exact receipt. Confirmation is never reused.
    return JSON.stringify([edge.condition==='custom' ? a.id : a.status,
      refs.map(r=>[r.kind,r.label,r.digest??r.reference]).sort()]);
  }
  const seen = new Map<string,boolean>();
  const stale = (previousId:string, edgeId?:string):boolean => {
    const key=JSON.stringify([edgeId,previousId]);
    if (seen.has(key)) return seen.get(key)!;
    seen.set(key,true);
    const previous=run.attempts.find(a=>a.id===previousId);
    const current=previous && latestAttempt(run,previous.nodeId);
    const edge=edges?.find(e=>e.id===edgeId);
    // The failed check used the original producer. A configured repair
    // by that producer intentionally replaces only this one input.
    const fixing = current?.rework?.phase==='repair' && (current.rework.failedAttemptId===attempt.id ||
      current.rework.failedAttemptId===attempt.rework?.failedAttemptId && attempt.rework?.phase==='repair');
    const changed=!previous || !current || !!current.waitingUpdate || !!current.needsRetest ||
      !!run.retries?.includes(previous.nodeId) ||
      (!fixing && current.id!==previousId && (!version(previous,edge) || version(previous,edge)!==version(current,edge))) ||
      Object.entries(current.handoffs??{}).some(([e,id])=>stale(id,e));
    seen.set(key,changed);
    return changed;
  };
  const changed=Object.entries(attempt.handoffs??{}).filter(([edge,id])=>stale(id,edge)).map(([edge])=>edge);
  if (attempt.rework?.phase === 'repair') {
    const { failedAttemptId } = attempt.rework;
    // A repair consumed by its own automatic retry is historical. Its
    // original prerequisites can still become stale independently.
    const failure = run.attempts.find(item => item.id === failedAttemptId);
    const consumed = run.attempts.some(item => item.rework?.phase === 'retry' && item.rework.failedAttemptId === failedAttemptId);
    if (!failure || (consumed ? Object.entries(failure.handoffs??{}).some(([e,id])=>stale(id,e)) : stale(failedAttemptId))) changed.push('rework');
  }
  return changed;
}

export function cleanWorkflow(workflow: WorkflowDefinition): WorkflowDefinition {
  const { id, name, workspaceId, nodes, edges, template } = workflow;
  return {
    id, name: name.trim(), workspaceId,
    ...(workflow.version && { version:workflow.version }),
    ...(workflow.origin && { origin:{ id:workflow.origin.id, version:workflow.origin.version } }),
    ...(template && { template: { id: template.id, version: template.version } }),
    nodes: nodes.map(({ id, title, prompt, workspaceId, target, delivery, expect, cwd, testCommand, requiredFiles, reportFiles, testFiles, writeFiles, materials, agentPreset, model, modelRequest, modelIssue, x, y, rework }) => ({
      id, title: title.trim(), prompt: prompt.trim(), workspaceId, delivery, x, y,
      ...(expect && { expect }),
      ...(cwd && {cwd}),
      ...(testCommand !== undefined && { testCommand }),
      ...(requiredFiles?.length && { requiredFiles: [...new Set(requiredFiles)] }),
      ...(reportFiles?.length && { reportFiles: [...new Set(reportFiles)] }),
      ...(testFiles?.length && {testFiles:[...new Set(testFiles)]}),
      ...(writeFiles?.length && {writeFiles:[...new Set(writeFiles)]}),
      ...(materials?.length && {materials:structuredClone(materials)}),
      ...(agentPreset && {agentPreset}),
      ...(modelRequest && {modelRequest:{
        ...(modelRequest.provider && {provider:modelRequest.provider}),
        ...(modelRequest.model && {model:modelRequest.model}),
        ...(modelRequest.reasoningEffort && {reasoningEffort:modelRequest.reasoningEffort}),
      }}),
      ...(modelIssue && {modelIssue}),
      ...(model && {model:{provider:model.provider,model:model.model,...(model.reasoningEffort && {reasoningEffort:model.reasoningEffort})}}),
      ...(rework && { rework: { repairNodeId: rework.repairNodeId, maxRounds: rework.maxRounds ?? 3,
        ...(rework.repairTransfer && {repairTransfer:[...new Set(rework.repairTransfer)]}),
        ...(rework.retryTransfer && {retryTransfer:[...new Set(rework.retryTransfer)]}) } }),
      target: target.kind === 'subflow' ? { kind: target.kind, workflow: cleanWorkflow(target.workflow) } :
        target.kind === 'existing' ? { kind: target.kind, sessionId: target.sessionId } : { kind: target.kind },
    })),
    edges: edges.map(({ id, from, to, condition, rule, transfer }) => ({
      id, from, to, condition, ...(condition === 'custom' && { rule: rule?.trim() }), transfer: [...new Set(transfer)],
    })),
  };
}

function snapshot(graph: WorkflowDefinition, selected: string[]) {
  const include = new Set(selected.length ? selected : graph.nodes.map(node => node.id));
  const nodes = graph.nodes.filter(node => include.has(node.id));
  if (!nodes.length || selected.some(id => !nodes.some(node => node.id === id))) fail('请先选择有效的任务');
  for (const node of nodes) {
    if (node.rework && !include.has(node.rework.repairNodeId)) fail('请同时选择关联的自动返工任务');
  }
  const { template: _template, ...structure } = graph;
  return cleanWorkflow({
    ...structure,
    nodes,
    edges: graph.edges.filter(edge => include.has(edge.from) && include.has(edge.to)),
  });
}

function checkLocked(previous: WorkflowDefinition, revision: WorkflowDefinition, run?: WorkflowRun) {
  if (!run) return;
  if (previous.workspaceId !== revision.workspaceId || JSON.stringify(previous.template) !== JSON.stringify(revision.template)) {
    fail('已开始执行的工作流必须保留其 Workspace 和模板版本');
  }
  for (const graph of allWorkflowGraphs(previous)) {
    const next = findWorkflowGraph(revision, graph.id);
    const locked = graph.nodes.filter(node => run.attempts.some(a => a.nodeId === node.id));
    if (locked.length && (!next || next.workspaceId !== graph.workspaceId || JSON.stringify(next.template) !== JSON.stringify(graph.template))) {
      fail('已开始执行的工作流必须保留其 Workspace 和模板版本');
    }
    for (const node of locked) {
      const replacement = next?.nodes.find(item => item.id === node.id);
      const execution = (value: WorkflowNode | undefined) => value && JSON.stringify({
        ...value, x: 0, y: 0,
        target: value.target.kind === 'subflow' ? { kind: 'subflow', id: value.target.workflow.id } : value.target,
      });
      const retarget = replacement && replacement.target.kind !== 'subflow' && canRetarget(graph,node,run);
      if (execution(node) !== execution(retarget ? { ...replacement, target:node.target } : replacement))
        fail('已派发任务只可以调整画布位置');
      const incoming = (edges: WorkflowEdge[]) => edges.filter(edge => edge.to === node.id).sort((left, right) => left.id.localeCompare(right.id));
      if (JSON.stringify(incoming(graph.edges)) !== JSON.stringify(incoming(next!.edges))) fail('已派发任务的交接记录必须保留');
    }
  }
}

function checkTargets(workflow: WorkflowDefinition, options: WorkflowActionOptions, previous?: WorkflowDefinition) {
  const old = previous ? allWorkflowGraphs(previous) : [];
  const checkWorkspace = (workspaceId: string | null, previousId: string | null | undefined) => {
    if (workspaceId && workspaceId !== previousId && options.workspaces && !options.workspaces.some(item => item.id === workspaceId)) {
      fail('Workspace 当前不可访问');
    }
  };
  for (const graph of allWorkflowGraphs(workflow)) {
    const before = old.find(value => value.id === graph.id);
    checkWorkspace(graph.workspaceId, before?.workspaceId);
    for (const node of graph.nodes) {
      const previousNode = before?.nodes.find(value => value.id === node.id);
      checkWorkspace(node.workspaceId, previousNode?.workspaceId);
      if (node.target.kind !== 'existing' || !options.sessions) continue;
      const { sessionId } = node.target;
      if (previousNode?.workspaceId === node.workspaceId && previousNode.target.kind === 'existing' && previousNode.target.sessionId === sessionId) continue;
      if (!options.sessions.some(item => item.workspaceId === node.workspaceId && item.id === sessionId)) fail('目标 Session 当前不可访问');
    }
  }
}

export function copyWorkflow(
  graph: WorkflowDefinition,
  id: string,
  workspaceId: string | null,
  reuseSessions: boolean,
  sessions?: readonly WorkflowSession[],
  stableIds = false,
): WorkflowDefinition {
  const remap = graph.workspaceId !== workspaceId;
  const replaced = new Set<string>();
  function copy(source: WorkflowDefinition, key: string): WorkflowDefinition {
    if (remap && source.workspaceId && source.workspaceId !== workspaceId) replaced.add(source.workspaceId);
    const nodes = new Map(source.nodes.map((node, index) => [node.id, `${key}/n${stableIds ? encodeURIComponent(node.id) : index}`]));
    return {
      ...source,
      id: key,
      workspaceId: remap ? workspaceId : source.workspaceId,
      nodes: source.nodes.map(node => {
        const id = nodes.get(node.id)!;
        const preferred = node.target;
        const reuse = preferred.kind === 'existing' && !remap && reuseSessions &&
          sessions?.some(session => session.workspaceId === node.workspaceId && session.id === preferred.sessionId);
        if (stableIds && preferred.kind === 'existing' && !reuse) fail('子流程指定的会话不可用，请先核对');
        if (remap && node.workspaceId && node.workspaceId !== workspaceId) replaced.add(node.workspaceId);
        if (preferred.kind === 'existing' && !reuse) replaced.add(preferred.sessionId);
        const target: WorkflowTarget = preferred.kind === 'subflow' ? { kind: 'subflow', workflow: copy(preferred.workflow, `${id}/sub`) } :
          preferred.kind === 'existing' && !reuse ? { kind: remap && node.workspaceId !== workspaceId ? 'auto' : 'new' } : preferred;
        return {
          ...node, id, target, workspaceId: remap ? workspaceId : node.workspaceId,
          ...(node.rework && { rework: { ...node.rework, repairNodeId: nodes.get(node.rework.repairNodeId)! } }),
        };
      }),
      edges: source.edges.map((edge, index) => ({ ...edge, id: `${key}/e${stableIds ? encodeURIComponent(edge.id) : index}`, from: nodes.get(edge.from)!, to: nodes.get(edge.to)! })),
    };
  }
  const result = copy(graph, id);
  // A requested binding can still fall back to a new session. Check the
  // actual replacements across all subflows, not names or ordinary words.
  const ids = [...replaced].filter(value => /^(?:session-)?[a-f0-9-]{36}$/i.test(value));
  if (ids.length && allWorkflowGraphs(result).some(g => g.nodes.some(n => ids.some(value =>
    n.prompt.includes(value) || n.testCommand?.includes(value)))))
    fail('任务要求或命令中包含旧项目或会话的标识。请先编辑原工作流，再复用。');
  return cleanWorkflow(result);
}

export function instantiateWorkflowTemplate(
  template: WorkflowTemplate,
  version: number,
  id: string,
  workspaceId: string | null,
  reuseSessions: boolean,
  sessions?: readonly WorkflowSession[],
) {
  const source = template.versions.find(item => item.version === version);
  if (!source) return fail('模板版本已失效');
  const workflow = copyWorkflow(source.workflow, id, workspaceId, reuseSessions, sessions);
  return validateWorkflow({ ...workflow, name: template.name, template: { id: template.id, version } });
}

export function templateExecutionExpands(previous: WorkflowDefinition, revision: WorkflowDefinition) {
  // Treat changed execution instructions or handoffs as a new authorization scope.
  const execution = (workflow: WorkflowDefinition): unknown => ({
    workspaceId: workflow.workspaceId,
    edges: workflow.edges,
    nodes: workflow.nodes.map(({ x: _x, y: _y, title: _title, target, ...node }) => ({
      ...node, target: target.kind === 'subflow' ? execution(target.workflow) : target,
    })),
  });
  return JSON.stringify(execution(previous)) !== JSON.stringify(execution(revision));
}

// A continuation is a direct Session request. It can still be in flight
// after the graph's final attempt passed or a stop request was recorded.
export function pendingWorkflowTasks(state:WorkflowState, tasks:readonly Task[], workflowId:string) {
  const tickets=new Set(state.runs.filter(r=>r.workflowId===workflowId).map(r=>r.id).filter(Boolean));
  return tasks.filter(t=>!closed(t) && (t.workflowId===workflowId || t.followUp?.workflowId===workflowId ||
    !!t.ticketId && tickets.has(t.ticketId)));
}

export function workflowVersion(state: WorkflowState,id:string,version?:number) {
  const current = state.workflows.find(g=>g.id===id);
  if (!current || version===undefined || (current.version??1)===version) return current;
  return state.versions?.find(g=>g.id===id && g.version===version);
}

export function newWorkflowRun(root: WorkflowDefinition, id:string, options: WorkflowActionOptions): WorkflowRun {
  validateWorkflow(root);
  checkTargets(root,options);
  for (const graph of allWorkflowGraphs(root)) {
    if (!graph.nodes.length) return fail('请先添加一项任务 · '+graph.name);
    for (const node of graph.nodes) {
      if (node.target.kind==='subflow') continue;
      if (!node.prompt.trim()) fail('请补充任务要求 · '+node.title);
      if (!(node.workspaceId ?? graph.workspaceId ?? root.workspaceId)) fail('请先为任务选择项目 · '+node.title);
    }
  }
  return { id, workflowId:root.id, workflow:structuredClone(root), status:'running',attempts:[],confirmations:[] };
}

export function applyWorkflowAction(state: WorkflowState, action: WorkflowAction, options: WorkflowActionOptions = {}): WorkflowState {
  const now = options.now ?? new Date().toISOString();
  const definition = 'workflowId' in action ? state.workflows.find(item => item.id === action.workflowId) : undefined;
  const control = ['pause','resume','stop','stop-node','assign','retry','confirm-edge','confirm-node'].includes(action.type);
  // Definition operations cannot target a running snapshot. Only explicit
  // in-run edits go through the Host's supplemental authorization checks.
  if (action.runId && !control && action.type !== 'edit' && action.type !== 'start')
    return fail('此操作只修改定义，不能指定运行 runId。请针对流程版本操作。');
  const candidate = definition && state.runs.find(item => item.workflowId === definition.id && (!action.runId || item.id === action.runId));
  if (action.runId && action.type !== 'start' && !candidate) return fail('指定运行不存在，未操作其他运行');
  if (control && candidate?.status === 'stopped' && action.type !== 'stop') return fail('运行已停止，请另行启动');
  // A saved revision is for future runs. Only deliberate in-run changes
  // (or old runs without a snapshot) can affect pending work.
  const run = control || action.runId || !candidate?.workflow ? candidate : undefined;
  const workflow = control && run?.workflow || definition;
  const template = 'templateId' in action ? state.templates.find(item => item.id === action.templateId) : undefined;
  if ('workflowId' in action && !workflow) return fail('找不到工作流');
  if ('templateId' in action && !template) return fail('找不到模板');
  if (workflow && (action.base !== undefined || action.type === 'confirm-edge' || action.type === 'start') && action.base !== JSON.stringify(workflow))
    return fail(action.type === 'start' ? '草稿已更新，请重新核对后运行' :
      action.type === 'edit' ? '工作流已更新，请重新编辑' : '工作流已更新，请重新核对');

  const putWorkflow = (definition: WorkflowDefinition, old?: WorkflowDefinition) => {
    const value = cleanWorkflow(validateWorkflow(definition));
    value.version = old ? (old.version ?? 1) + 1 : 1;
    if (!old && [...state.workflows,...state.versions??[]].some(item => item.id === value.id)) fail('工作流标识已存在');
    checkTargets(value, options, old);
    if (old) checkLocked(cleanWorkflow(old), value, run);
    const versions = old ? [...state.versions ?? [], { ...old,version:old.version ?? 1 }] : state.versions;
    return { ...state, ...(versions && {versions}),
      ...(run?.id && old && {runs:state.runs.map(r=>r===run ? {...r,workflow:structuredClone(value)} : r)}),
      workflows: old ? state.workflows.map(item => item.id === old.id ? value : item) : [...state.workflows, value] };
  };
  const putRun = (value: WorkflowRun) => ({ ...state, runs: state.runs.map(item => item === run ? value : item) });
  const putTemplate = (value: WorkflowTemplate) => {
    const current = value.versions.at(-1)?.workflow;
    if (containsCredential(value.name) || current && allWorkflowGraphs(current).some(graph =>
      containsCredential(graph.name) || graph.nodes.some(node => [node.title, node.prompt, node.testCommand ?? '', ...node.requiredFiles ?? []].some(containsCredential)) ||
      graph.edges.some(edge => containsCredential(edge.rule ?? '')))) {
      return fail('模板不能携带凭据。请改用宿主配置中的变量引用。');
    }
    const present = state.templates.some(item => item.id === value.id);
    if (present && (action.type === 'save-template' || action.type === 'duplicate-template')) fail('模板标识已存在');
    return { ...state, templates: present ? state.templates.map(item => item.id === value.id ? value : item) : [...state.templates, value] };
  };

  switch (action.type) {
    case 'create': {
      const graph = emptyWorkflow(action.id, action.name, action.workspaceId);
      if (action.initial) {
        graph.nodes = action.initial.nodes;
        graph.edges = action.initial.edges;
      }
      return putWorkflow(graph);
    }
    case 'edit': {
      if (!action.workflow || workflow!.id !== action.workflow.id) return fail('工作流标识已变化');
      const next = putWorkflow(action.workflow, workflow);
      if (!run?.confirmations.some(item => 'edgeId' in item)) return next;
      // A confirmed transfer is scoped to the exact receiving task as well as the rule.
      const edges = (definition: WorkflowDefinition) => new Map(allWorkflowGraphs(definition)
        .flatMap(graph => graph.edges.map(edge => {
          const node = graph.nodes.find(n => n.id === edge.to)!;
          return [edge.id, JSON.stringify([edge, node.workspaceId ?? graph.workspaceId ?? definition.workspaceId,
            { ...node, x:0, y:0 }])] as const;
        })));
      const previous = edges(cleanWorkflow(workflow!));
      const updated = edges(next.workflows.find(item => item.id === workflow!.id)!);
      const confirmations = run.confirmations.filter(item => 'nodeId' in item || previous.get(item.edgeId) === updated.get(item.edgeId));
      return { ...next, runs: next.runs.map((item,i) => state.runs[i] === run ? { ...item, confirmations } : item) };
    }
    case 'rename':
      return putWorkflow({ ...workflow!, name: action.name }, workflow);
    case 'duplicate':
      return putWorkflow({ ...copyWorkflow(workflow!, action.id, workflow!.workspaceId, false, options.sessions), name: action.name });
    case 'embed':
    case 'upgrade': {
      const graph = findWorkflowGraph(workflow!,action.graphId);
      const source = workflowVersion(state,action.sourceId,action.version);
      if (!graph || !source || !source.nodes.length) return fail('请选择有效的非空子工作流版本');
      if (source.id===workflow!.id || allWorkflowGraphs(source).some(g=>g.origin?.id===workflow!.id))
        return fail('不能递归嵌入工作流');
      const before = graph.nodes.find(n=>n.id===action.nodeId);
      if (action.type==='upgrade' && (before?.target.kind!=='subflow' || before.target.workflow.origin?.id!==source.id))
        return fail('子工作流的原始定义不匹配');
      if (action.type==='embed' && before) return fail('节点标识重复');
      const copy = copyWorkflow(source,action.nodeId+'/child',source.workspaceId,true,options.sessions,true);
      copy.origin={id:source.id,version:source.version??1};
      const node:WorkflowNode = {
        ...before ?? newWorkflowNode(action.nodeId,action.x??0,action.y??0,source.workspaceId),
        title:source.name, prompt:source.name, target:{kind:'subflow',workflow:copy},
      };
      const nodes = before ? graph.nodes.map(item=>item===before ? node : item) : [...graph.nodes,node];
      return putWorkflow(replaceWorkflowGraph(workflow!,{...graph,nodes}),workflow);
    }
    case 'delete': {
      if (state.runs.some(r=>r.workflowId===workflow!.id && r.status!=='stopped' && workflowOutcome(r.workflow??workflow!,r)!=='passed'))
        return fail('请先停止仍在运行、暂停或待处理的工作流');
      return { ...state, workflows:state.workflows.filter(g=>g!==workflow),
        versions:[...state.versions??[],{...workflow!,version:workflow!.version??1}],
        runs:state.runs.map(r=>r.workflowId===workflow!.id && !r.workflow ? {...r,workflow:workflow!} : r) };
    }
    case 'start': {
      const selected = workflowVersion(state,workflow!.id,action.version);
      if (!selected) return fail('指定工作流版本不存在');
      const id = action.runId ?? crypto.randomUUID();
      required(id,'缺少运行标识');
      if (state.runs.some(r=>r.id===id)) return fail('此运行已存在，请核对原运行');
      const started = newWorkflowRun(selected, id, options);
      const ids = new Set(allWorkflowGraphs(selected).flatMap(g=>g.nodes.filter(n=>n.target.kind!=='subflow').map(n=>n.id)));
      for (const map of [action.materials,action.inputs,action.adopt,action.models]) if (map !== undefined &&
          (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).some(key=>!ids.has(key))))
        return fail('本次输入、材料或接回任务须使用现有节点标识');
      if (action.materials) {
        Object.values(action.materials).forEach(validateMaterials);
        started.materials=structuredClone(action.materials);
      }
      if (action.inputs) {
        Object.values(action.inputs).forEach(validateInput);
        started.inputs=structuredClone(action.inputs);
      }
      return {...state,runs:[started,...state.runs]};
    }
    case 'stop':
    case 'stop-node': {
      if (!run) return fail('工作流尚未运行');
      const nodes = allWorkflowGraphs(workflow!).flatMap(g=>g.nodes);
      const node = action.type==='stop-node' ? nodes.find(n=>n.id===action.nodeId) : undefined;
      if (!node && action.type==='stop-node') return fail('待停止节点不存在');
      const scope = new Set(node ? [node.id] : nodes.map(n=>n.id));
      if (node?.target.kind==='subflow') for (const child of allWorkflowGraphs(node.target.workflow))
        child.nodes.forEach(n=>scope.add(n.id));
      for (const n of nodes) if (scope.has(n.id) && n.rework) scope.add(n.rework.repairNodeId);
      const attempts = [...run.attempts];
      for (const id of scope) {
        const prev = latestAttempt(run,id);
        const queued = run.retries?.includes(id);
        if (prev && isTerminalAttempt(prev) && prev.status!=='finished' && !queued) continue;
        if (!prev && !node) continue;
        // A queued retry has no claim or receipt yet. Record its cancellation
        // separately so it cannot rewrite the result that prompted the retry.
        const cancelled = { status:'cancelled',stoppedAt:now,endedAt:now } as const;
        if (prev && !queued) attempts[attempts.indexOf(prev)]={...prev,...cancelled};
        else attempts.push({
          id:crypto.randomUUID(),number:(prev?.number??0)+1,nodeId:id,startedAt:now,...cancelled,
          ...(prev?.rework?.phase==='repair' && {rework:prev.rework}),
        });
      }
      const retryRoots = run.retryRoots && { ...run.retryRoots };
      if (retryRoots) for (const prior of attempts) if (scope.has(prior.nodeId)) delete retryRoots[prior.id];
      const retryInputs = run.retryInputs && { ...run.retryInputs };
      if (retryInputs) for (const prior of attempts) if (scope.has(prior.nodeId)) delete retryInputs[prior.id];
      return putRun({ ...run,status:node?run.status:'stopped',attempts,retries:run.retries?.filter(id=>!scope.has(id)),
        ...(retryRoots && {retryRoots}), ...(retryInputs && {retryInputs}) });
    }
    case 'pause':
    case 'resume':
      if (!run) return fail('工作流尚未运行');
      return putRun({ ...run, status: action.type === 'pause' ? 'paused' : 'running' });
    case 'assign': {
      const node=allWorkflowGraphs(workflow!).flatMap(g=>g.nodes).find(n=>n.id===action.nodeId)
      const attempt=latestAttempt(run,action.nodeId)
      if (!action.runId || !node || !run || node.target.kind==='subflow' || !options.assignment ||
          attempt && (attempt.status!=='claimed' || attempt.sessionCreated || attempt.receiptId))
        return fail('只可更改本次尚未派发的任务。已有回执请核对后用 retry 续办。')
      return putRun({...run,assignments:{...run.assignments,[node.id]:options.assignment},
        attempts:run.attempts.map(a=>a===attempt ? {...a,assignment:options.assignment} : a)})
    }
    case 'retry': {
      if (action.redirects!==undefined && !options.retryRoots) return fail('请先核实材料换源授权。')
      if (action.model && !options.assignment) return fail('请先核实本次换模授权。')
      const graphs = allWorkflowGraphs(workflow!);
      const graph = graphs.find(graph => graph.nodes.some(node => node.id === action.nodeId));
      const attempt = latestAttempt(run, action.nodeId);
      if (!graph || !run || !attempt || attempt.id !== action.attemptId ||
          isRepairNode(graph, action.nodeId) && !canRetryRepair(graph, attempt, run) ||
          !terminal.has(attempt.status) || run.retries?.includes(action.nodeId)) return fail('该次尝试当前不可重试');
      const repair = reworkForFailure(graph, run, attempt)?.repair;
      if (repair && (!isTerminalAttempt(repair) || run.retries?.includes(repair.nodeId))) {
        return fail('请等待正在运行的修复任务结束');
      }
      const attempts = [...run.attempts];
      // A child-only retry retains its siblings. Each enclosing result gets a
      // new identity so a previous handoff cannot silently endorse the new work.
      let inner = graph;
      while (inner !== workflow) {
        const outer = graphs.find(g => g.nodes.some(n => n.target.kind === 'subflow' && n.target.workflow.id === inner.id));
        const parent = outer?.nodes.find(n => n.target.kind === 'subflow' && n.target.workflow.id === inner.id);
        if (!outer || !parent || run.retries?.includes(parent.id)) return fail('请先核对子工作流状态');
        const prior = latestAttempt(run, parent.id);
        if (prior && isTerminalAttempt(prior)) attempts.push({
          id: crypto.randomUUID(), nodeId: parent.id, number: prior.number + 1,
          status: 'running', startedAt: now, handoffs: prior.handoffs,
        });
        inner = outer;
      }
      if (action.input!==undefined) {
        if (graph.nodes.find(n=>n.id===action.nodeId)?.target.kind==='subflow') return fail('请给子工作流内的具体任务补充说明');
        validateInput(action.input);
      }
      return putRun({ ...run, attempts,
        ...(options.assignment && {assignments:{...run.assignments,[action.nodeId]:options.assignment}}),
        retries: [...run.retries ?? [], action.nodeId],
        ...(options.retryRoots && {retryRoots:{...run.retryRoots,[attempt.id]:options.retryRoots}}),
        ...(action.input!==undefined && {retryInputs:{...run.retryInputs,[attempt.id]:action.input}}) });
    }
    case 'confirm-edge': {
      if (typeof action.confirmed !== 'boolean') return fail('请选择确认结论');
      const graph = allWorkflowGraphs(workflow!).find(graph => graph.edges.some(edge => edge.id === action.edgeId));
      const edge = graph?.edges.find(item => item.id === action.edgeId);
      if (!graph || !edge || !run || (latestAttempt(run, edge.to) && !run.retries?.includes(edge.to)) ||
          !readyDependencies(graph, edge.to, run).pendingConfirmations.some(item => item.edgeId === action.edgeId && item.attemptId === action.attemptId)) {
        return fail('待确认的连线已失效');
      }
      const confirmation: WorkflowConfirmation = { edgeId: action.edgeId, attemptId: action.attemptId, confirmed: action.confirmed, at: now };
      return putRun({ ...run, confirmations: [...run.confirmations, confirmation] });
    }
    case 'confirm-node': {
      if (typeof action.confirmed !== 'boolean') return fail('请选择确认结论');
      const attempt = latestAttempt(run, action.nodeId);
      if (!run || !attempt || attempt.id !== action.attemptId || attempt.status !== 'finished' || run.retries?.includes(action.nodeId) ||
          run.confirmations.some(item => 'nodeId' in item && item.attemptId === attempt.id)) return fail('待确认的交付已失效');
      const confirmation: WorkflowConfirmation = { nodeId: action.nodeId, attemptId: action.attemptId, confirmed: action.confirmed, at: now };
      return putRun({
        ...run, confirmations: [...run.confirmations, confirmation],
        attempts: run.attempts.map(item => item.id === attempt.id ? { ...item, status: action.confirmed ? 'passed' : 'failed' } : item),
      });
    }
    case 'save-template':
    case 'update-template': {
      const graph = findWorkflowGraph(workflow!, action.graphId);
      if (!graph || !Array.isArray(action.selected)) return fail('请选择工作流');
      const id = template?.id ?? ('id' in action ? required(action.id, '缺少模板标识') : '');
      const name = template?.name ?? ('name' in action ? required(action.name, '请输入模板名称') : '');
      const version = (template?.versions.at(-1)?.version ?? 0) + 1;
      const value = snapshot(graph, action.selected);
      validateWorkflow({ ...value, template: { id, version } });
      return putTemplate({ id, name, versions: [...template?.versions ?? [], { version, at: now, workflow: value }] });
    }
    case 'rename-template':
      return putTemplate({ ...template!, name: required(action.name, '请输入模板名称') });
    case 'duplicate-template': {
      const id = required(action.id, '缺少模板标识');
      const revision = template!.versions.find(item => item.version === action.version);
      if (!revision) return fail('模板版本已失效');
      const workflow = snapshot(revision.workflow, []);
      validateWorkflow({ ...workflow, template: { id, version: 1 } });
      return putTemplate({ id, name: template!.name + ' · 副本', versions: [{ version: 1, at: now, workflow }] });
    }
    case 'instantiate':
      return putWorkflow(instantiateWorkflowTemplate(template!, action.version, action.id, action.workspaceId, action.reuseSessions === true, options.sessions));
    default:
      return fail('未知的工作流操作');
  }
}

// The caller holds the same synchronous Store transaction as run creation.
// Never use the selected candidate or a run-only override as a version default.
export function establishWorkflowModels(state:WorkflowState, prepared:WorkflowDefinition) {
  const version=workflowVersion(state,prepared.id,prepared.version??1)
  if (!version) return
  const choices=new Map(allWorkflowGraphs(prepared).flatMap(g=>g.nodes.map(n=>[n.id,n] as const)))
  for (const graph of allWorkflowGraphs(version)) for (const node of graph.nodes) {
    if (node.target.kind==='subflow' || node.model || (node.modelIssue && !node.modelRequest?.model && node.target.kind!=='existing')) continue
    const selected=choices.get(node.id)
    if (selected?.model) {
      node.model={...selected.model}
      delete node.modelIssue
    }
    else if (selected?.modelIssue) node.modelIssue=selected.modelIssue
  }
  return version
}

export function startScheduledRun(state:KunState, workflow:WorkflowDefinition, directory:Directory, chatId:string, grant=workflow) {
  const run = newWorkflowRun(workflow,crypto.randomUUID(),directory)
  establishWorkflowModels(state.flows,grant)
  run.chatId = chatId
  state.flows.runs.unshift(run)
  state.flowRevision++
  return run
}
