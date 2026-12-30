import { modelRequest, modelSchema, withRequestedIdentity } from '../shared/models.js';
import { randomUUID } from 'node:crypto';
import { directQuote, evidenceCorrection } from '../memory/evidence.js';
import { arrangeWorkflow, dependencyNotes, emptyWorkflow, newWorkflowEdge, newWorkflowNode, validateWorkflow, workflowExpectations, validateMaterials } from './model.js';
import type { Material } from '../shared/protocol.js';
import type { WorkflowCondition, WorkflowDefinition, WorkflowExpectation, WorkflowSession, WorkflowTransfer, WorkflowWorkspace } from './model.js';

const conditions = ['success', 'finish', 'any', 'custom', 'failure'] as const;
// Previously saved tool calls may use the long spelling for the same condition.
const acceptedConditions = [...conditions, 'finish_even_if_failed'] as const;
const transfers: WorkflowTransfer[] = ['reply', 'files', 'changes', 'sources'];
const sessionModes = ['new', 'auto'] as const;
export const workflowSignature = 'kun_author_workflow({name,nodes,edges,workspaceId,start})';
export const handoffHint = 'transfer:[] 仅排序，reply 仅传直接上游原答，files 传提交的交付文件，changes 需原生历史差异，新建文件可能没有，sources 传引用。';
export const commandHint = '测试用 expect=test，testCommand 指定核验命令，testFiles 列被测文件。按适用条件选择核验，要求不同步骤分别核验通过后继续用 success。';
const draftShape = [
  workflowSignature + ' 需 name 和非空 nodes 数组。每次提交会保存完整方案，start 为 true 时同时启动。',
  'nodes[] 需 id、title、prompt，可选 expect（' + workflowExpectations.join(' / ') + '）、delivery（布尔值）、requiredFiles（相对路径数组）。',
  'edges[] 需 from、to、condition（' + conditions.join(' / ') + '）。transfer 是交接数组，可选 ' + transfers.join(' / ') + '。',
].join(' ');
export const materialList = {
  type:'array', items:{ type:'object', additionalProperties:false, required:['kind'], properties:{
    kind:{type:'string',enum:['upload','delivery','path','latest']}, taskId:{type:'string'}, index:{type:'integer'},
    root:{type:'string',description:'获准的绝对来源目录，固定后不受主目录排序影响'}, followPrimary:{type:'boolean',description:'仅明确要求跟随当时主目录时使用'},
    path:{type:'string'}, seq:{type:'integer'}, workspaceId:{type:'string'},
  } }, description:'上传版 upload 传 taskId 和 index；交付原件 delivery 传 taskId、seq 和 path；项目路径 path 或执行时最新 latest 传 workspaceId、path。多目录指定 root，明确跟随主目录才用 followPrimary。',
};
const paths = {type:'array',items:{type:'string'}};
const transferList = {type:'array',items:{type:'string',enum:transfers}};
const requirementKinds = ['delivery', 'dependency', 'parallel'] as const;

export const workflowTool = {
  name: 'kun_author_workflow',
  description: [
    '自主编排协作。仅需方案时保存草稿。默认更新当前选择的流程，另建用 createNew=true。普通问答不用建图。',
    '独立节点并行，新任务默认新会话，已有投递用 adoptTaskId 接回。单次材料用 materials，长期复用须明确授权。', draftShape,
    '用户指定模型时按业务分工填到相关节点。model 保存为正式要求，runModel 仅这次启动生效。无要求时省略，新会话首次启动继承发起者，已有会话用自身设置。',
    handoffHint, commandHint,
    '返回流程、运行和交接依据；已启动不代表已交付。报错按字段修正，结果不明时先查原运行，勿重复派发。',
  ].join(' '),
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name','nodes'],
    properties: {
      workspaceId: {type:'string',description:'默认执行项目标识'},
      workflowId: {type:'string',description:'编辑指定工作流，保留已有任务的 id'},
      start: {type:'boolean',description:'获准直接执行时填 true'},
      createNew: {type:'boolean',description:'明确新建另一工作流'},
      name: { type: 'string', description: 'Title in the user’s language.' },
      nodes: {
        type: 'array',
        minItems: 1,
        description: '列齐所有任务。每个任务只写一次，包含中间任务与最终交付。',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'prompt'],
          properties: {
            id: { type: 'string', description: 'Short local ID used by edges, such as frontend or integration.' },
            title: { type: 'string', description: 'Name shown on the canvas.' },
            prompt: { type: 'string', description: '直接写给执行者的要求和范围。会话由宿主按 sessionId 选择或新建，无需再要求执行者创建会话。不得增加用户没要求的动作。' },
            expect: { type: 'string', enum: [...workflowExpectations], description: '核验依据。修改代码或文件=changes，交付文件=file，跑测试=test，审查=review，生成文字报告或答复=reply。仅用户要求本人确认时选 manual。' },
            delivery: { type: 'boolean', description: '用户要求在最终汇总看到这项成果时填 true。要求完成某一步不等于要看中间产物。只展示指定成果时，其余节点一律填 false。' },
            requiredFiles: { type: 'array', items: { type: 'string' }, description: '本节点通过时必须提交的输出文件，相对项目根目录。仅填已知路径。上游输入在边的 transfer 指定。' },
            reportFiles: { type: 'array', items: { type: 'string' }, description: '仅限测试任务，填写 requiredFiles 中测试后另行编写的报告路径，其他文件变更必须重新测试。' },
            testCommand: { type: 'string', description: 'If the user specifies an exact test command, copy it verbatim for test evidence. Only for expect=test. Omit when no exact command was given.' },
            cwd:{type:'string',description:'获准的绝对工作目录。新会话在此启动，已有会话使用明确的任务目录，不改变会话归属。'},
            writeFiles:{...paths,description:'本节点将修改的项目相对路径，可能并发覆盖时应先排序'},
            testFiles:{...paths,description:'本次测试涉及的输入文件，项目相对路径'},
            adoptTaskId:{type:'string',description:'接回当前委托已经直派的 taskId，只用于启动时无前置的节点'},
            materials:materialList,
            fixedMaterials:{...materialList,description:'仅用户明确长期固定的材料，结构同 materials'},
            input:{type:'string',description:'仅本次运行的补充说明，后续不沿用'},
            agentPreset:{type:'string',description:'新会话指定预设，不指定跟随宿主默认'},
            model:modelSchema,
            runModel:{...modelSchema,description:'仅 start=true，结构同 model，只改变本次运行。明确要切换已有会话需 switchSession 和本轮授权原话。'},

            workspaceId: { type: 'string', description: 'Stable ID of an explicitly identified Workspace.' },
            sessionId: { type: 'string', description: 'Stable ID of an explicitly selected existing Session. Omit sessionMode when supplied.' },
            selection: { type:'string', description:'要把旧工单中的会话固定到新节点，须引用用户指定该执行者或候选范围的原话。仅一次派工不要长期固定。' },
            sessionMode: { type: 'string', enum: [...sessionModes], description: 'Defaults to new. Use auto only when the user delegated recipient selection.' },
            rework: {
              type: 'object',
              additionalProperties: false,
              required: ['repairNodeId'],
              properties: {
                repairNodeId: { type: 'string', description: '修复者为既有上游或独立无普通连线的节点。无需另建复测任务。' },
                repairTransfer:transferList, retryTransfer:transferList,
                maxRounds: { type: 'integer', description: 'Maximum automatic repair rounds. Defaults to three.' },
              },
            },
          },
        },
      },
      edges: {
        type: 'array',
        description: '每条连线的 from 和 to 都必须是本次 nodes 中已声明的 id。相互独立的任务之间不连线。',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['from', 'to', 'condition'],
          properties: {
            from: { type: 'string', description: 'Upstream node’s local ID.' },
            to: { type: 'string', description: 'Downstream node’s local ID.' },
            condition: { type: 'string', enum: conditions, description: 'Default success for every required input. any for alternatives, failure for a failure branch, custom with an explicit rule. finish after completion or failure, never after stopping.' },
            rule: { type: 'string', description: 'Evidence to confirm for a custom condition.' },
            transfer: { type: 'array', items: { type: 'string', enum: transfers }, description: '须参考上游结论时填 ["reply"]。只需要顺序填 []。只能勾选委托所需资料，不得擅自跨项目分享。' },
          },
        },
      },
      requirements: {
        type: 'array',
        description: '用户明确要求的条件，与模型画出的图分别列出。每项证据引用本轮原话的连续片段或 @kun-user-line 标识。',
        items: {
          type: 'object',
          required: ['kind', 'evidence'],
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: requirementKinds, description: 'delivery 最终交付，dependency 单个必要依赖，parallel 明确并行的任务组。' },
            evidence: { type: 'string' },
            node: { type: 'string', description: 'delivery 的任务 ID。' },
            requiredFiles: { type: 'array', items: { type: 'string' }, description: 'delivery 明确指定的必需交付文件，以项目内相对路径逐项列出。' },
            only: { type: 'boolean', description: '用户明确限定只看列出的成果时，在 delivery 填 true。' },
            from: { type: 'string', description: 'dependency 的上游任务 ID。' },
            to: { type: 'string', description: 'dependency 的下游任务 ID。' },
            condition: { type: 'string', enum: conditions, description: 'dependency 必填。用户要求通过后继续时用 success。' },
            transfer: { type: 'array', items: { type: 'string', enum: transfers }, description: 'dependency 明确要求交给下游的资料类型。针对限定交接的接收者，逐一声明每个来源的 transfer。跨项目传资料必须声明。' },
            testCommand: { type: 'string', description: '用户本轮原话指定的完整核验命令，适用于 dependency 的上游或 delivery 的交付节点。未指定原命令时省略。' },
            expect: { type: 'string', enum: workflowExpectations, description: '有明确证据要求时填写，适用于 delivery 或 dependency 的上游。例如测试通过用 test，不能只靠收到回复。' },
            nodes: { type: 'array', items: { type: 'string' }, description: 'parallel 并行组的所有任务 ID。' },
          },
        },
      },

    },
  },
};

function record(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  const validObject = value && typeof value === 'object' && !Array.isArray(value);
  const invalid = validObject ? Object.keys(value).filter(key => !fields.includes(key)) : [];
  if (!validObject || invalid.length) {
    // Report field names only. Arguments can contain long or private material.
    const names = invalid.filter(key => /^[a-zA-Z_]\w{0,39}$/.test(key)).slice(0,5);
    const issue = validObject ? '包含无效字段' + (names.length ? ' ' + names.join(', ') : '') : '需要对象';
    throw new Error(`${label}${issue}。可用字段为 ${fields.join(", ")}。
${draftShape}`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label}无效`);
  return value.trim();
}

function choice<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !values.includes(value as T))
    throw new Error(`${label}无效。请填写 ${values.join(' / ')} 之一。草稿未保存，请修正后提交完整图。
${draftShape}`);
  return value as T;
}

export function authorWorkflow(input: unknown, directory: {
  workspaces: readonly WorkflowWorkspace[];
  sessions: readonly WorkflowSession[];
}, workspaceId?: string, userText?: string, previous?: WorkflowDefinition): WorkflowDefinition {
  const schema = workflowTool.parameters.properties;
  const args = record(input, Object.keys(schema), '工作流');
  for (const field of ['start','createNew']) if (args[field]!==undefined && typeof args[field]!=='boolean')
    throw new Error(field+' 应为 true 或 false');
  const scope = new Set(directory.workspaces.map(workspace => workspace.id));
  if (workspaceId !== undefined && !scope.has(workspaceId)) throw new Error('当前 Workspace 不可用');
  if (!Array.isArray(args.nodes) || !args.nodes.length) throw new Error('未保存。' + draftShape);
  const edges = args.edges ?? [];
  if (!Array.isArray(edges)) throw new Error('edges 需要数组。' + draftShape);
  const nodes = args.nodes.map((value,index) => record(value, Object.keys(schema.nodes.items.properties), '任务 nodes[' + index + ']'));
  const ids = new Map<string, string>();
  for (const node of nodes) {
    const localId = text(node.id, '任务标识 nodes[].id', 48);
    if (ids.has(localId)) throw new Error('任务标识重复');
    ids.set(localId, previous?.nodes.find(n=>n.id===localId)?.id ?? randomUUID());
  }
  function id(value: unknown) {
    const nodeId = ids.get(text(value, '任务标识', 48));
    if (!nodeId) throw new Error('引用了未知任务标识 ' + value + '。本次只声明了 ' + [...ids.keys()].join('、') +
      '。草稿未保存。请在同一次调用的 nodes 数组中写齐所有任务，连线两端均须存在。分次调用不会合并。');
    return nodeId;
  }

  const draft = emptyWorkflow(previous?.id ?? randomUUID(), text(args.name, '工作流名称 name', 120), workspaceId ?? null);
  draft.nodes = nodes.map((node, index) => {
    if (node.delivery!==undefined && typeof node.delivery !== 'boolean') throw new Error('任务的最终交付标记 delivery 需要填写 true 或 false');
    const prior=previous?.nodes.find(n=>n.id===id(node.id));
    // Filling a node dragged from a session must not silently send the work
    // or previously pinned materials to a different recipient.
    const keepTarget=prior && node.sessionId===undefined && node.sessionMode===undefined;
    const project = node.workspaceId === undefined ? (keepTarget ? prior.workspaceId ?? undefined : undefined) : text(node.workspaceId, '目标 Workspace');
    if (project && !scope.has(project)) throw new Error('目标 Workspace 不可用');
    const sessionId = node.sessionId === undefined
      ? keepTarget && prior.target.kind==='existing' ? prior.target.sessionId : undefined
      : text(node.sessionId, '目标 Session');
    if (node.selection!==undefined && !sessionId) throw new Error('selection 仅用于指定 sessionId');
    const session = sessionId && directory.sessions.find(item => item.id === sessionId);
    if (sessionId && (!session || !scope.has(session.workspaceId) || project && project !== session.workspaceId)) {
      throw new Error('目标 Session 不可用或 Workspace 不匹配');
    }
    if (session && node.sessionMode !== undefined) throw new Error('已有 Session 与新建或自动选择互斥');
    const mode = node.sessionMode === undefined ? 'new' : choice(node.sessionMode, sessionModes, '执行方式');
    const testCommand = node.testCommand === undefined ? undefined : text(node.testCommand, '核验命令');
    if (node.input!==undefined) text(node.input,'input');
    if (node.adoptTaskId!==undefined) text(node.adoptTaskId,'adoptTaskId');
    if (node.materials!==undefined) validateMaterials(node.materials as Material[]);
    if (node.fixedMaterials!==undefined) validateMaterials(node.fixedMaterials as Material[]);
    if (!args.start && (node.materials!==undefined || node.adoptTaskId!==undefined || node.input!==undefined))
      throw new Error('本次材料、输入或接回任务仅用于 start=true，草稿请仅保留长期信息');
    if (node.runModel!==undefined && !args.start) throw new Error('runModel 仅用于本次启动，请用 model 保存长期要求。');
    if (node.runModel!==undefined) modelRequest(node.runModel,userText);
    const selection = node.model===undefined ? undefined : modelRequest(node.model,userText);
    if (selection?.temporary && (!args.start || node.runModel!==undefined))
      throw new Error('临时模型只能在启动时指定一次。长期要求用 model，本期覆盖用 runModel。');
    const retained=prior && (keepTarget || session && prior.target.kind==='existing' && session.id===prior.target.sessionId ||
      !session && prior.target.kind===mode);
    const request=selection && !selection.temporary ?
      withRequestedIdentity(selection,retained ? prior.modelRequest : undefined) : undefined;
    const sameRequest=request && prior?.modelRequest && request.model===prior.modelRequest.model &&
      request.provider===prior.modelRequest.provider && request.reasoningEffort===prior.modelRequest.reasoningEffort;
    const preserve=retained && (!request || sameRequest);
    if (node.reportFiles !== undefined && !Array.isArray(node.reportFiles)) throw new Error('reportFiles 应为测试报告相对路径数组');
    if (node.requiredFiles !== undefined && !Array.isArray(node.requiredFiles)) throw new Error('requiredFiles 应为相对路径数组');
    const rework = node.rework === undefined ? undefined : record(node.rework, ['repairNodeId','maxRounds','repairTransfer','retryTransfer'], '自动返工');
    const rounds = rework?.maxRounds ?? 3;
    if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 1) throw new Error('自动返工轮次无效');
    return {
      ...newWorkflowNode(id(node.id), 0, 0, project ?? (session ? session.workspaceId : workspaceId) ?? null),
      title: text(node.title, '任务名称 nodes[].title', 120),
      prompt: text(node.prompt, '任务要求 nodes[].prompt'),
      expect: choice<WorkflowExpectation>(node.expect ?? 'reply', workflowExpectations, `nodes[${index}].expect 预期交付物`),
      ...(testCommand && { testCommand }),
      ...(Array.isArray(node.reportFiles) && node.reportFiles.length && { reportFiles: [...new Set<string>(node.reportFiles)] }),
      ...(Array.isArray(node.requiredFiles) && node.requiredFiles.length && { requiredFiles: [...new Set<string>(node.requiredFiles)] }),
      delivery: node.delivery ?? false,
      ...(node.agentPreset!==undefined && {agentPreset:text(node.agentPreset,'会话预设')}),
      ...(request && {modelRequest:{
        ...(request.provider && {provider:request.provider}),
        ...(request.model && {model:request.model}),
        ...(request.reasoningEffort && {reasoningEffort:request.reasoningEffort}),
      }}),
      ...(node.testFiles!==undefined && {testFiles:node.testFiles as string[]}),
      ...(node.cwd!==undefined ? {cwd:text(node.cwd,'工作目录')} : prior?.cwd && {cwd:prior.cwd}),
      ...(node.writeFiles!==undefined && {writeFiles:node.writeFiles as string[]}),
      ...(node.fixedMaterials!==undefined && {materials:node.fixedMaterials as Material[]}),
      ...(keepTarget && prior.materials && node.fixedMaterials===undefined && {materials:prior.materials}),
      ...(retained && prior.model && request && !selection?.model && !session && {
        model:{...prior.model,reasoningEffort:request.reasoningEffort},
      }),
      ...(preserve && prior.model && {model:prior.model}),
      ...(preserve && prior.modelRequest && {modelRequest:prior.modelRequest}),
      ...(preserve && prior.modelIssue && {modelIssue:prior.modelIssue}),
      ...(retained && node.agentPreset===undefined && prior.agentPreset && {agentPreset:prior.agentPreset}),
      target: session ? { kind: 'existing', sessionId: session.id } : keepTarget ? prior.target : { kind: mode },
      ...(rework && { rework: { repairNodeId: id(rework.repairNodeId), maxRounds: rounds,
        ...(rework.repairTransfer!==undefined && {repairTransfer:rework.repairTransfer as WorkflowTransfer[]}),
        ...(rework.retryTransfer!==undefined && {retryTransfer:rework.retryTransfer as WorkflowTransfer[]}) } }),
    };
  });
  draft.edges = edges.map(value => {
    const edge = record(value, Object.keys(schema.edges.items.properties), '连线 edges[]');
    const selected = choice(edge.condition, acceptedConditions, 'edges[].condition 连线触发条件');
    const condition: WorkflowCondition = selected === 'finish_even_if_failed' ? 'finish' : selected;
    if (edge.transfer !== undefined && !Array.isArray(edge.transfer)) throw new Error('连线交接内容无效');
    if (edge.rule !== undefined && condition !== 'custom') throw new Error('只有自定义条件可以指定规则');
    return {
      ...newWorkflowEdge(previous?.edges.find(e=>e.from===id(edge.from) && e.to===id(edge.to))?.id ?? randomUUID(), id(edge.from), id(edge.to)),
      condition,
      ...(condition === 'custom' && { rule: text(edge.rule, '自定义规则') }),
      transfer: [...new Set((edge.transfer ?? []).map((kind: unknown) => choice(kind, transfers, '连线交接内容')))],
    };
  });
  validateWorkflow(draft);
  if (userText !== undefined) checkRequirements(draft, args.requirements ?? [], ids, userText);
  return arrangeWorkflow(draft);
}

function checkRequirements(draft: WorkflowDefinition, declarations: unknown, ids: Map<string, string>, userText: string) {
  if (!Array.isArray(declarations)) throw new Error('缺少 requirements。请先逐项列出用户明确要求的最终交付、依赖、交接和并行，再对照图提交。' + draftShape);
  const problems: string[] = [];
  const resolve = (key: unknown) => draft.nodes.find(node => node.id === ids.get(String(key)));
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const pending = [from];
    while (pending.length) {
      const current = pending.pop()!;
      if (current === to) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      pending.push(...draft.edges.filter(edge => edge.from === current).map(edge => edge.to));
    }
    return false;
  };
  const deliveries = new Set<string>();
  let limitedDelivery = false;
  // The same destination can have multiple requested sources. Collect all
  // declarations before comparing actual transfers, including bypass edges.
  const handoffs = new Map<string, Map<string, Set<WorkflowTransfer>>>();

  for (const value of declarations) {
    const requirement = record(value, ['kind', 'evidence', 'node', 'only', 'from', 'to', 'condition', 'transfer', 'expect', 'nodes', 'requiredFiles', 'testCommand'], '原话要求');
    const kind = choice(requirement.kind, requirementKinds, 'requirements[].kind 原话要求类型');
    const excerpt = directQuote(text(requirement.evidence, '用户原话'), userText, 2);
    if (!excerpt) throw new Error('工作流要求无法在本轮原话核对。' + evidenceCorrection(userText));
    const report = (problem: string) => problems.push('「' + excerpt.slice(0, 120) + '」' + problem);
    const outcome = requirement.expect === undefined ? undefined : choice(requirement.expect, workflowExpectations, 'requirements[].expect 核验依据');
    if (requirement.testCommand !== undefined) {
      if (kind === 'parallel') throw new Error('requirements[].testCommand 用于 dependency 的上游或 delivery 的交付节点，不用于 parallel。');
      const command = text(requirement.testCommand, 'requirements[].testCommand');
      if (!userText.includes(command)) throw new Error('requirements[].testCommand 须来自本轮原话。请核对指定的完整命令，未指定时省略此字段。');
      const key = kind === 'delivery' ? requirement.node : requirement.from;
      const node = resolve(key);
      if (!node || node.expect !== 'test' || node.testCommand !== command)
        report('「' + (node?.title ?? String(key ?? '')) + '」须使用 expect=test，testCommand 与原命令一致：' + command);
    }
    if (requirement.requiredFiles !== undefined && (kind !== 'delivery' || !Array.isArray(requirement.requiredFiles)))
      throw new Error('requirements[].requiredFiles 仅用于 delivery，请填写项目内相对路径数组。');
    if (kind === 'delivery') {
      const node = resolve(requirement.node);
      if (node) deliveries.add(node.id);
      if (requirement.only === true) limitedDelivery = true;
      if (!node?.delivery) report('缺少对应的最终交付节点 ' + String(requirement.node ?? ''));
      for (const path of requirement.requiredFiles ?? []) {
        if (!node?.requiredFiles?.includes(text(path, '交付文件路径'))) report('未要求核对交付文件 ' + path);
      }
      if (node && outcome && node.expect !== outcome) report('最终交付「' + node.title + '」缺少 ' + outcome + ' 核验');
    } else if (kind === 'dependency') {
      const from = resolve(requirement.from);
      const to = resolve(requirement.to);
      const fromLabel = from?.title ?? String(requirement.from ?? '');
      const toLabel = to?.title ?? String(requirement.to ?? '');
      const link = '「' + fromLabel + '」到「' + toLabel + '」';
      const condition = choice(requirement.condition, acceptedConditions, 'requirements[].condition 原话依赖条件');
      const edge = draft.edges.find(edge => edge.from === from?.id && edge.to === to?.id);
      // Rework already supplies both triggers, without a cycle in the DAG.
      // It never grants an ordinary edge's transfer of files or full replies.
      const automatic = from && to && (condition === 'failure' && from.rework?.repairNodeId === to.id ||
        condition === 'success' && to.rework?.repairNodeId === from.id);
      if (!automatic && edge?.condition !== (condition === 'finish_even_if_failed' ? 'finish' : condition))
        report(link + ' 缺少 ' + condition + ' 条件的连线');
      if (outcome && from?.expect !== outcome)
        report('上游「' + fromLabel + '」缺少 ' + outcome + ' 核验');
      if (requirement.transfer !== undefined && !Array.isArray(requirement.transfer))
        throw new Error('原话交接的 transfer 需要填写数组');
      const required = (requirement.transfer ?? []).map((value: unknown) => choice(value, transfers, '原话交接资料'));
      const planned = automatic ? (condition==='failure'?from?.rework?.repairTransfer:to?.rework?.retryTransfer) : edge?.transfer;
      const absent = required.filter((value: WorkflowTransfer) => !planned?.includes(value));
      if (absent.length) report(link + ' 缺少交接 ' + absent.join('、'));
      if (requirement.transfer !== undefined && from && to) {
        const sources = handoffs.get(to.id) ?? new Map<string, Set<WorkflowTransfer>>();
        const allowed = sources.get(from.id) ?? new Set<WorkflowTransfer>();
        for (const item of required) allowed.add(item);
        sources.set(from.id, allowed);
        handoffs.set(to.id, sources);
      }
    } else {
      if (!Array.isArray(requirement.nodes) || new Set(requirement.nodes).size < 2)
        throw new Error('并行要求的 nodes 至少需要两个不同任务标识');
      const nodes = requirement.nodes.map(resolve);
      if (nodes.some(node => !node)) report('并行组缺少任务 ' + requirement.nodes.filter(key => !resolve(key)).join('、'));
      else for (const [i, a] of nodes.entries()) {
        for (const b of nodes.slice(i + 1)) {
          if (reaches(a!.id, b!.id) || reaches(b!.id, a!.id)) report('并行任务之间存在顺序依赖 ' + a!.title + '、' + b!.title);
          if (a!.target.kind === 'existing' && b!.target.kind === 'existing' &&
              a!.target.sessionId === b!.target.sessionId) report('并行任务绑定了同一接收者 ' + a!.title + '、' + b!.title);
        }
      }
    }
  }
  for (const edge of draft.edges) {
    if (!edge.transfer.length) continue;
    const from = draft.nodes.find(n => n.id === edge.from)!;
    const to = draft.nodes.find(n => n.id === edge.to)!;
    const crossProject = from.workspaceId !== to.workspaceId;
    const sources = handoffs.get(to.id);
    // A successful edit supplies changes but need not produce a files
    // receipt. An inferred files edge would strand a valid downstream task.
    // Keep expressly requested dynamic transfers, failed-attempt branches
    // and the user's own canvas under their existing runtime checks.
    if (!crossProject && !sources && (edge.condition === 'success' || edge.condition === 'any')) {
      const link = '「' + from.title + '」到「' + to.title + '」';
      if (edge.transfer.includes('files') && from.expect !== 'file' && !from.requiredFiles?.length)
        problems.push(link + '要求 files，来源却没有文件交付约定。仅编辑可能只有改动记录，后续无法派发。需要原文件时请在来源列明 requiredFiles，或将文件交付设为 expect=file。只核验修改可用 expect=changes，等待时用 transfer:[]。');
    }
    if (!crossProject && !sources) continue;
    const allowed = sources?.get(from.id);
    const extra = edge.transfer.filter(item => !allowed?.has(item));
    if (extra.length) problems.push((crossProject ? '跨项目' : '') + '「' + from.title + '」到「' + to.title +
      ' 多出未要求的交接 ' + extra.join('、') + '。请移除多余资料，仅控制顺序时用 transfer:[]。' +
      '若原话明确要求转交，请引用原文，在 requirements 对应的 dependency 中列明 from、to 和 transfer。');
  }
  if (limitedDelivery) for (const node of draft.nodes) {
    if (node.delivery && !deliveries.has(node.id)) problems.push('「' + node.title + '」不属于用户限定的最终交付');
  }
  if (problems.length) throw new Error('工作流草稿未保存。请修正后提交完整图。\n' + problems.join('\n'));
}

export function authorNotes(draft: WorkflowDefinition) {
  const notes = dependencyNotes(draft);
  const unbound = draft.nodes.filter(n => n.delivery && n.expect === 'file' && !n.requiredFiles?.length);
  if (unbound.length) {
    notes.push('「' + unbound.map(n => n.title).join('」「') + '」只检查有文件交付，文件名未锁定。若节点或用户已指定名称，请补上 requiredFiles 并修订草稿。动态命名可保留，答复中不要承诺固定路径。');
  }
  if (draft.edges.length && draft.nodes.every(n => n.delivery)) {
    notes.push('所有步骤都列入了最终汇总。请按原话核对用户要看的成果，未要求展示的过程节点设 delivery=false。');
  }
  if (draft.edges.some(e => !e.transfer.length && draft.nodes.some(n => n.id === e.to && (n.expect === 'review' || n.delivery)))) {
    notes.push('存在只控制顺序的交付或审查依赖。若下游要读上游结论，在相应连线中转交 reply，不能擅自跨项目分享。');
  }
  // A receiving task does not inherit the sources cited in a previous
  // task's reply. A summary can be intentional, so flag it without changing
  // the graph, expanding access or requiring a particular graph shape.
  const senders = new Map<string,Set<string>>();
  for (const edge of draft.edges) if (edge.transfer.includes('reply')) {
    const sources = senders.get(edge.to) ?? new Set<string>();
    sources.add(edge.from);
    senders.set(edge.to,sources);
  }
  const titles = new Map(draft.nodes.map(n => [n.id, '「' + n.title + '」']));
  for (const [target,direct] of senders) {
    for (const via of direct) {
      const missing = [...(senders.get(via) ?? [])].filter(id=>!direct.has(id));
      if (!missing.length) continue;
      const earlier = missing.map(id=>titles.get(id)).join('、');
      notes.push(titles.get(target) + ' 收到直接上游' + titles.get(via) + ' 的回复，收不到' + earlier +
        ' 的原件。若需要相关结论，请在' + titles.get(via) + ' 的 prompt 中明确要求转述，或从获准来源直接连线转交 reply。若无需这些资料，请保留原范围。');
    }
  }
  return notes;
}

export function workflowReceipt(draft: WorkflowDefinition) {
  const titles = new Map(draft.nodes.map(n => [n.id, n.title]));
  const notes = authorNotes(draft);
  return {
    workflowId: draft.id, status: 'draft', dispatched: false,
    next:'已保存方案。需要执行时可按授权启动此流程。',
    deliveries: draft.nodes.filter(n => n.delivery).map(n => n.title),
    evidence: draft.nodes.filter(n => n.delivery).map(n => n.expect ?? 'reply'),
    checks: draft.nodes.map(n => ({ title: n.title,
      ...((n.model || n.modelRequest || n.modelIssue) && {nodeId:n.id,model:n.model,modelRequest:n.modelRequest,modelIssue:n.modelIssue}), evidence: n.expect ?? 'reply', delivery: n.delivery, target:n.target,
      ...(n.cwd && {cwd:n.cwd}),
      ...(n.testCommand && {testCommand:n.testCommand}),
      ...(n.reportFiles && { reportFiles: n.reportFiles }),
      ...(n.requiredFiles && { requiredFiles: n.requiredFiles }),
      ...(n.rework && { repair: titles.get(n.rework.repairNodeId), maxRounds: n.rework.maxRounds }) })),
    dependencies: draft.edges.map(e => [titles.get(e.from)!, e.condition, titles.get(e.to)!, e.transfer]),
    ...(notes.length && { review: notes }),
  };
}
