import { t, uiMessage, localeTag } from '../client/i18n.js';
import { useId, useEffect, useRef, useState } from 'react';
import { modelLabel, modelCallLabels, type ModelRequest } from '../shared/models.js';
import { receiptFiles } from '../shared/receipts.js';
import { taskStatus, type Material, type Task } from '../shared/protocol.js';
import type { FormEvent, ReactNode } from 'react';
import { WorkflowCanvas, conditionText, wireLabels, recipientLabel, graphBounds, statusText } from './Canvas.js';
import {
  allWorkflowGraphs, canRetarget, canRetryRepair, cleanWorkflow, copyWorkflow, dependencyNotes, findWorkflowGraph, isRepairNode, isTerminalAttempt, latestAttempt, pendingWorkflowTasks,
  newWorkflowNode, readyDependencies, replaceWorkflowGraph, staleWorkflowHandoffs,
  untakenFailureBranches, validateWorkflow, workflowOutcome,
} from './model.js';
import type {
  WorkflowAction, WorkflowAssignment, WorkflowAttempt, WorkflowDefinition, WorkflowEdge, WorkflowExpectation, WorkflowNode, WorkflowReference, WorkflowRun,
  WorkflowSession, WorkflowState, WorkflowTemplate, WorkflowTransfer, WorkflowWorkspace,
} from './model.js';

const byExpectation: Record<WorkflowExpectation, string> = {
  get reply() { return t('最终回复') }, get test() { return t('原始测试命令结果') }, get review() { return t('明确的审查结论') }, get changes() { return t('原生文件修改记录') }, get file() { return t('交付文件') }, get manual() { return t('人工确认') },
};
const byTransfer: Record<WorkflowTransfer, string> = { get reply() { return t('最终回复') }, get files() { return t('交付文件') }, get changes() { return t('文件变更') }, get sources() { return t('引用资料') } };
const outcomeText = { get draft() { return t('草稿') }, get running() { return t('进行中') }, get paused() { return t('已暂停') }, get passed() { return t('已交付') }, get attention() { return t('待处理') } };
const emptySelection = { nodeIds: [] as string[], edgeId: null as string | null };

export type WorkflowSelection = typeof emptySelection & { workflowId: string; graphId: string };
export type WorkflowEditorProps = {
  state: WorkflowState;
  workflowId?: string | null;
  workspaces: readonly WorkflowWorkspace[];
  sessions: readonly WorkflowSession[];
  onSelectWorkflow: (id: string) => void;
  onAction: (action: WorkflowAction) => unknown;
  onCheck?: (id: string) => Promise<string>;
  onContinue?: (attemptId:string,text:string,requestId:string)=>Promise<Task>;
  chatId?: string;
  tasks?: readonly Task[];
  bindings?: readonly {workflowId?:string}[];
  onStageMaterial?: (file:File)=>Promise<Material>;
  onOpenReference?: WorkflowResultProps['onOpenReference'];
  onOpenSession: (id: string) => void;
  onAutomation?: (id:string) => void;
  onShowTrajectory?: (id: string) => void;
  onShowChat?: (id: string) => void;
  onSelectionChange?: (selection: WorkflowSelection | null) => void;
};

type DialogState =
  | { type: 'create' | 'rename' | 'duplicate' }
  | { type: 'start' | 'fixed' | 'delete-workflow' | 'stop' }
  | { type: 'node'; node: WorkflowNode }
  | { type: 'edge'; edge: WorkflowEdge; rework?:boolean }
  | { type:'legacy'; template:WorkflowTemplate; version:number }
  | { type: 'delete' };

function WorkflowActionMenu({ children }: { children: ReactNode }) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const button = anchor.current;
    const menu = panel.current;
    if (!button || !menu) return;

    function position() {
      if (!button || !menu || !menu.matches(':popover-open')) return;
      const rect = button.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const width = Math.max(1, Math.min(224, vw - margin * 2));
      menu.style.width = width + 'px';
      const below = Math.max(0, vh - rect.bottom - gap - margin);
      const above = Math.max(0, rect.top - gap - margin);
      const fullHeight = menu.scrollHeight + 2;
      const opensAbove = below < fullHeight && above > below;
      const usable = Math.max(1, opensAbove ? above : below);
      menu.style.left = Math.max(margin, Math.min(rect.right - width, vw - width - margin)) + 'px';
      menu.style.maxHeight = usable + 'px';
      menu.style.top = (opensAbove ? Math.max(margin, rect.top - gap - Math.min(fullHeight, usable)) : rect.bottom + gap) + 'px';
    }

    menu.addEventListener('toggle', position);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      menu.removeEventListener('toggle', position);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, []);

  return <>
    <button ref={anchor} type="button" aria-label={t('工作流操作')} popoverTarget={id}>···</button>
    <div ref={panel} id={id} popover="auto" className="kun-flow-menu"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        panel.current?.hidePopover();
        anchor.current?.focus();
      }}
      onClickCapture={event => {
        if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) panel.current?.hidePopover();
      }}>
      {children}
    </div>
  </>;
}

export function WorkflowEditor({
  state, workflowId, workspaces, sessions, onSelectWorkflow, onAction, chatId, tasks=[], bindings=[], onStageMaterial, onOpenReference, onCheck, onContinue, onOpenSession, onShowTrajectory, onShowChat, onSelectionChange, onAutomation,
}: WorkflowEditorProps) {
  const definition = state.workflows.find(item=>item.id===workflowId) ?? state.workflows[0];
  const [record,chooseRecord] = useState('');
  const [pins,pinVersion]=useState<Record<string,number>>({});
  const executions = state.runs.filter(r=>r.workflowId===definition?.id);
  const historyRun = executions.find(r=>(r.id ?? r.workflowId)===record);
  const live = executions.filter(r=>r.status!=='stopped' && workflowOutcome(r.workflow ?? definition!,r)!=='passed');
  const latest = executions[0];
  const run = historyRun ?? (latest && (latest.workflow?.version ?? 1)===(definition?.version ?? 1) ? latest : undefined);
  const readOnly = !!historyRun;
  const workflow = historyRun?.workflow ?? definition;
  const [trail, setTrail] = useState<string[]>([]);
  const graph = workflow ? findWorkflowGraph(workflow, trail.at(-1) ?? workflow.id) ?? workflow : undefined;
  const drafts = workflow && !readOnly ? allWorkflowGraphs(workflow) : [];
  const notes = [...new Set(drafts.flatMap(dependencyNotes))];
  const manualTests = drafts.flatMap(g=>g.nodes.filter(n=>n.expect==='test' && !n.testCommand));
  const orderOnly = drafts.reduce((count,g)=>count+g.edges.filter(e=>!e.transfer.length).length,0);
  const [selection, setSelection] = useState(emptySelection);
  const base = workflow && JSON.stringify(workflow);
  const [dialog, setDialog] = useState<DialogState & { base?:string; attemptId?:string; runId?:string }>();
  const stale = dialog && dialog.type !== 'create' && (dialog.base !== base ||
    dialog.type==='node' && (run?.id!==dialog.runId || latestAttempt(run,dialog.node.id)?.id!==dialog.attemptId));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const histories = useRef(new Map<string, { base:string; undo: WorkflowDefinition[]; redo: WorkflowDefinition[] }>());
  const [, refresh] = useState(0);
  const saved = graph && histories.current.get(graph.id);
  const history = saved?.base === base ? saved : undefined;
  const notifySelection = useRef(onSelectionChange);
  notifySelection.current = onSelectionChange;

  useEffect(() => {
    chooseRecord('');
    setTrail([]);
    setSelection(emptySelection);
    setDialog(undefined);
  }, [workflow?.id]);

  useEffect(() => {
    if (workflow && graph && !readOnly) notifySelection.current?.({ workflowId: workflow.id, graphId: graph.id, ...selection });
    else notifySelection.current?.(null);
  }, [workflow?.id, graph?.id, selection, readOnly]);

  useEffect(() => () => {
    pending.current?.abort();
    notifySelection.current?.(null);
  }, []);

  function openDialog(value: DialogState) {
    setError('');
    setDialog({ ...value, base, runId:run?.id,
      attemptId:value.type==='node'?latestAttempt(run,value.node.id)?.id:undefined });
  }

  function closeDialog() {
    setError('');
    setDialog(undefined);
  }

  async function apply(action: WorkflowAction, after?: () => void) {
    if (pending.current) return;
    if ('workflowId' in action) {
      if (stale || !base) return;
      const control = ['pause','resume','stop','stop-node','retry','confirm-node','confirm-edge'].includes(action.type);
      const execution = action.runId ? executions.find(r=>r.id===action.runId) : run;
      action = control ? {...action,runId:execution?.id,base:JSON.stringify(execution?.workflow ?? workflow)} : {...action,base:JSON.stringify(definition)};
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      await onAction(action);
      if (!controller.signal.aborted) {
        pending.current = undefined;
        after?.();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = undefined;
      setBusy(false);
    }
  }

  function revise(value: WorkflowDefinition, after?: () => void, travel?: 'undo' | 'redo') {
    if (!workflow || !graph || readOnly) return;
    let revision: WorkflowDefinition;
    try {
      revision = validateWorkflow(replaceWorkflowGraph(workflow, value));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    void apply({ type: 'edit', workflowId: workflow.id, workflow: revision }, () => {
      const entry = history ?? { base:'', undo: [], redo: [] };
      entry.base = JSON.stringify({...cleanWorkflow(revision),version:(workflow.version ?? 1)+1});
      if (travel) {
        entry[travel].pop();
        entry[travel === 'undo' ? 'redo' : 'undo'].push(graph);
      } else {
        entry.undo.push(graph);
        entry.redo = [];
      }
      histories.current.set(graph.id, entry);
      refresh(value => value + 1);
      after?.();
    });
  }

  function editNode(node: WorkflowNode) {
    setSelection({ nodeIds: [node.id], edgeId: null });
    openDialog({ type: 'node', node });
  }

  function editEdge(id: string) {
    const edge = graph?.edges.find(item => item.id === id);
    if (!edge) {
      const node = graph?.nodes.find(n=>'rework:'+n.id===id);
      if (!node?.rework) return;
      setSelection({nodeIds:[],edgeId:id});
      openDialog({type:'edge',rework:true,edge:{id,from:node.id,to:node.rework.repairNodeId,condition:'failure',transfer:node.rework.repairTransfer??[]}});
      return;
    }
    setSelection({ nodeIds: [], edgeId: id });
    openDialog({ type: 'edge', edge });
  }

  function transition(id: string) {
    setSelection(emptySelection);
    setTrail(ids => [...ids, id]);
  }

  function saveNode(node: WorkflowNode) {
    if (!graph || dialog?.type !== 'node') return;
    revise({
      ...graph,
      nodes: graph.nodes.map(value => value.id === node.id ? node : value),
    }, () => {
      setSelection({ nodeIds: [node.id], edgeId: null });
      closeDialog();
    });
  }

  function remove() {
    if (!graph || readOnly) return;
    const nodes = new Set(selection.nodeIds);
    revise({
      ...graph,
      nodes: graph.nodes.filter(node => !nodes.has(node.id)).map(node =>
        node.rework && (nodes.has(node.rework.repairNodeId) || 'rework:'+node.id===selection.edgeId) ? { ...node, rework: undefined } : node),
      edges: graph.edges.filter(edge => edge.id !== selection.edgeId && !nodes.has(edge.from) && !nodes.has(edge.to)),
    }, () => { setSelection(emptySelection); closeDialog() });
  }

  function embed(sourceId:string, at={x:Math.max(-312,...graph?.nodes.map(n=>n.x)??[])+312,y:0}) {
    if (!graph || !workflow || readOnly) return;
    const source=state.workflows.find(g=>g.id===sourceId);
    if (!source) return;
    void apply({type:'embed',workflowId:workflow.id,graphId:graph.id,nodeId:crypto.randomUUID(),
      sourceId,version:pins[sourceId]??source.version??1,...at});
  }
  const createNode = (session:WorkflowSession,x:number,y:number):WorkflowNode=>({
    ...newWorkflowNode(crypto.randomUUID(),Math.round(x),Math.round(y),session.workspaceId),
    target:{kind:'existing',sessionId:session.id},title:session.title || t('未命名会话'),
  });
  const available = state.workflows.filter(g=>g!==definition && g.nodes.length && !allWorkflowGraphs(g).some(c=>c.origin?.id===definition?.id));
  const parents = state.workflows.filter(g=>allWorkflowGraphs(g).some(child=>child.origin?.id===workflow?.id));
  const scheduled = bindings.filter(b=>b.workflowId===workflow?.id);
  const inflight = workflow && dialog?.type==='delete-workflow' ? pendingWorkflowTasks(state,tasks,workflow.id) : [];
  const activeRun = run && live.includes(run);
  const outcome = workflow && workflowOutcome(workflow, run);
  const customPending = graph && run && activeRun ? graph.nodes.flatMap(node =>
    latestAttempt(run, node.id) && !run.retries?.includes(node.id) ? [] : readyDependencies(graph, node.id, run).pendingConfirmations) : [];
  const graphTrail = workflow ? [workflow, ...trail.map(id => findWorkflowGraph(workflow, id)).filter(value => !!value)] : [];

  return <section className="kun-flow" aria-label={t('工作流')}>
    <div className="kun-flow-header">
      {(workflow || state.templates.length>0) && <select aria-label={t('选择工作流')} value={workflow?.id ?? ''} onChange={event=>{
        const id=event.currentTarget.value;
        const template=state.templates.find(t=>'legacy:'+t.id===id);
        if (template) openDialog({type:'legacy',template,version:template.versions.at(-1)!.version});
        else onSelectWorkflow(id);
      }}>
        {!workflow && <option value="">{t('选择工作流')}</option>}
        {state.workflows.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        {state.templates.flatMap(item=>item.versions.length ? [<option key={'legacy:'+item.id} value={'legacy:'+item.id}>{item.name} {t('· 旧方案')}</option>] : [])}
      </select>}
      {workflow && <>
        <span className="kun-flow-heading-state">v{workflow.version??1} · {run?.status==='stopped'?t('已停止'):outcome && outcomeText[outcome]}</span>
        {!readOnly && !!available.length && <details className="kun-flow-subflow-picker">
          <summary>{t('嵌入工作流')}</summary>
          <div aria-label={t('可嵌入工作流')}>{available.map(item=>{
            const options=[item,...state.versions?.filter(v=>v.id===item.id && v.nodes.length).reverse()??[]];
            return <div key={item.id} className="kun-flow-fields">
              <button type="button" draggable disabled={busy}
                onDragStart={event=>{event.dataTransfer.setData('application/x-kun-workflow',item.id);event.dataTransfer.effectAllowed='copy'}}
                onClick={()=>embed(item.id)}>{item.name}</button>
              <select aria-label={t('嵌入版本 · ')+item.name} value={pins[item.id]??item.version??1}
                onChange={e=>pinVersion({...pins,[item.id]:Number(e.currentTarget.value)})}>
                {options.map(v=><option key={v.version??1} value={v.version??1}>v{v.version??1}{v===item?t(' · 当前'):''}</option>)}
              </select>
            </div>;
          })}</div>
        </details>}
        {!!executions.length && <select aria-label={t('查看运行记录')} value={record} onChange={e=>{
          chooseRecord(e.currentTarget.value); setSelection(emptySelection); setTrail([]); setDialog(undefined);
        }}>
          <option value="">{t('当前工作流')}</option>
          {executions.map((item,i)=><option key={item.id??item.workflowId} value={item.id??item.workflowId}>
            {t('第 {0} 次运行 · v{1}', executions.length-i, item.workflow?.version??1)}
          </option>)}
        </select>}
        {readOnly && <small>{t('运行快照 · 定义只读')}</small>}
      </>}
      <div className="kun-flow-header-actions">
        <button type="button" onClick={() => openDialog({ type: 'create' })}>{t('＋ 新建工作流')}</button>
        {workflow && <>
          {activeRun && run && <button type="button" className="kun-flow-primary" disabled={busy}
            onClick={()=>void apply({type:run.status==='paused'?'resume':'pause',workflowId:workflow.id})}>{run.status==='paused'?t('继续'):t('暂停')}</button>}
          {!readOnly && !activeRun && <button type="button" className="kun-flow-primary" disabled={busy || !workflow.nodes.length}
            onClick={()=>openDialog({type:'start'})}>{latest?t('再次运行'):t('运行')}</button>}
          {readOnly && activeRun && <button type="button" onClick={()=>openDialog({type:'stop'})}>{t('停止本次运行')}</button>}
          {!readOnly && <WorkflowActionMenu>
            <button type="button" onClick={()=>openDialog({type:'rename'})}>{t('重命名')}</button>
            <button type="button" onClick={()=>openDialog({type:'duplicate'})}>{t('复制工作流')}</button>
            {activeRun && <button type="button" disabled={busy} onClick={()=>openDialog({type:'start'})}>{t('另做一次')}</button>}
            {onAutomation && <button type="button" onClick={()=>onAutomation(workflow.id)}>{t('定时运行')}</button>}
            <button type="button" disabled={!workflow.nodes.length} onClick={()=>openDialog({type:'fixed'})}>{t('设置常用材料')}</button>
            {activeRun && <button type="button" onClick={()=>openDialog({type:'stop'})}>{t('停止本次运行')}</button>}
            <button type="button" onClick={()=>openDialog({type:'delete-workflow'})}>{t('删除工作流')}</button>
            {onShowChat && <button type="button" onClick={()=>onShowChat(workflow.id)}>{t('在聊天中查看')}</button>}
            {onShowTrajectory && <button type="button" onClick={()=>onShowTrajectory(workflow.id)}>{t('查看执行轨迹')}</button>}
          </WorkflowActionMenu>}
        </>}
      </div>
    </div>
    {historyRun && workflow && <details className="kun-flow-notes" open>
      <summary>{t('执行轨迹与交付')}</summary><WorkflowTrajectory workflow={workflow} run={historyRun} {...{tasks,onOpenSession,onOpenReference}}/>
    </details>}
    {!!(notes.length || manualTests.length || orderOnly) && <div className="kun-flow-notes">
      {notes.map((note, i) => <div key={i}>{uiMessage(note)}</div>)}
      {!!manualTests.length && <div>{t('{0} 未指定命令，将匹配测试会话报告的命令和原生退出记录。无法匹配时须人工核对。', manualTests.map(n=>n.title).join(t('、')))}</div>}
      {!!orderOnly && <div>{t('{0} 条连线仅控制执行顺序。需要转交原文或文件时，请点连线选择。', orderOnly)}</div>}
    </div>}
    {!!trail.length && <nav className="kun-flow-breadcrumb" aria-label={t('工作流层级')}>
      {graphTrail.map((item, index) => <button key={item.id} type="button" aria-current={index === graphTrail.length - 1 ? 'page' : undefined}
        onClick={() => { setTrail(trail.slice(0, index)); setSelection(emptySelection) }}>{item.name}</button>)}
    </nav>}
    {error && !dialog && <p className="kun-flow-error" role="alert">{uiMessage(error)}</p>}
    {graph && workflow && <WorkflowCanvas key={graph.id} {...{ graph, run, workspaces, sessions, selection, onOpenSession }}
      onSelection={setSelection} onEditNode={editNode} onEditEdge={editEdge} onOpenSubflow={transition} onChange={revision => revise(revision)}
      readOnly={readOnly} onDelete={()=>{ if (!readOnly) openDialog({ type:'delete' }) }} onDropWorkflow={embed}
      canUndo={!!history?.undo.length} canRedo={!!history?.redo.length}
      onUndo={() => { const value = history?.undo.at(-1); if (value) revise(value, () => setSelection(emptySelection), 'undo') }}
      onRedo={() => { const value = history?.redo.at(-1); if (value) revise(value, () => setSelection(emptySelection), 'redo') }}
      onAdd={(at,session)=>{
        const node = createNode(session,at.x,at.y);
        revise({...graph,nodes:[...graph.nodes,node]});
      }}
    />}
    {!workflow && <div className="kun-flow-board" role="region" aria-label={t('工作流画布')}
      onDragOver={e=>{if (e.dataTransfer.types.includes('application/x-dsh-session')) {e.preventDefault(); e.dataTransfer.dropEffect='copy'}}}
      onDrop={e=>{
        const session = sessions.find(s=>s.id===e.dataTransfer.getData('application/x-dsh-session'));
        if (!session) return;
        e.preventDefault();e.stopPropagation();
        const id=crypto.randomUUID();
        void apply({type:'create',id,name:session.title || t('新工作流'),workspaceId:session.workspaceId,
          initial:{nodes:[createNode(session,0,0)],edges:[],chatId:chatId??''}},()=>onSelectWorkflow(id));
      }}>
      <div className="kun-flow-empty"><span>{t('拖入会话，或在聊天中描述工作流')}</span></div>
    </div>}
    {workflow && graph && !!customPending.length && <div className="kun-flow-review">
      {customPending.map(item => {
        const edge = graph.edges.find(e=>e.id===item.edgeId)!;
        const from = graph.nodes.find(n=>n.id===edge.from);
        const to = graph.nodes.find(n=>n.id===edge.to);
        const source = latestAttempt(run,edge.from);
        return <div key={item.edgeId}>
        <span>{from?.title} → {to?.title} · {item.rule}
          {' · '}{edge.transfer.length ? t('转交') + edge.transfer.map(k=>byTransfer[k]).join(t('、')) : t('仅顺序，不转交内容')}</span>
        {source?.sessionId && <button type="button" onClick={() => onOpenSession(source.sessionId!)}>{t('查看上游')}</button>}
        <button type="button" disabled={busy} onClick={() => void apply({ type: 'confirm-edge', workflowId: workflow.id, edgeId: item.edgeId, attemptId: item.attemptId, confirmed: true })}>{t('确认满足')}</button>
        <button type="button" disabled={busy} onClick={() => void apply({ type: 'confirm-edge', workflowId: workflow.id, edgeId: item.edgeId, attemptId: item.attemptId, confirmed: false })}>{t('未满足')}</button>
      </div>})}
    </div>}
    {dialog && <WorkflowDialog title={
      ({start:t('核对运行内容'),node:t('任务详情'),edge:t('连线设置'),create:t('新建工作流'),rename:t('重命名工作流'),
        duplicate:t('复制工作流'),legacy:t('复用旧方案'),fixed:t('设置常用材料'),delete:t('移除所选'),'delete-workflow':t('删除工作流'),stop:t('停止本次运行')})[dialog.type]
    } error={stale ? t('工作流已更新，未保存旧版本。请复制需要保留的修改后重新打开。') : error} onClose={closeDialog}>
      {dialog.type==='legacy' && <form onSubmit={e=>{
        e.preventDefault();
        const id=crypto.randomUUID();
        const version=Number(new FormData(e.currentTarget).get('version'));
        const selected=dialog.template.versions.find(t=>t.version===version);
        if (selected) void apply({type:'instantiate',id,version,templateId:dialog.template.id,workspaceId:selected.workflow.workspaceId,
          reuseSessions:false},()=>{onSelectWorkflow(id);closeDialog()});
      }}>
        <label>{dialog.template.name}<select name="version" value={dialog.version}
          onChange={e=>setDialog({...dialog,version:Number(e.currentTarget.value)})}>
          {dialog.template.versions.map(v=><option key={v.version} value={v.version}>v{v.version}</option>)}
        </select></label>
        <MiniGraph workflow={dialog.template.versions.find(v=>v.version===dialog.version)!.workflow}/>
        <p>{t('创建独立工作流，原会话和计划不会复制。')}</p>
        <footer><button type="button" onClick={closeDialog}>{t('取消')}</button><button disabled={busy}>{t('复制工作流')}</button></footer>
      </form>}
      {(dialog.type==='start' || dialog.type==='fixed') && workflow &&
        <RunForm {...{workflow,sessions,workspaces,tasks,onStageMaterial}} fixed={dialog.type==='fixed'} busy={busy || !!stale}
          versions={state.versions?.filter(v=>v.id===workflow.id) ?? []}
          onCancel={closeDialog} onRun={(version,materials,inputs)=>{
            const runId=crypto.randomUUID();
            void apply({type:'start',workflowId:workflow.id,runId,version,materials,inputs},()=>{
              chooseRecord(version===(workflow.version??1)?'':runId);
              setTrail([]);setSelection(emptySelection);closeDialog();
            });
          }}
          onFix={next=>void apply({type:'edit',workflowId:workflow.id,workflow:next},closeDialog)}/>}
      {dialog.type==='stop' && workflow && <div>
        <p>{t('停止「{0}」本次运行，不再派发后续任务。混合轮次中已在执行的工作可能仍会返回。', workflow.name)}</p>
        <footer><button type="button" onClick={closeDialog}>{t('取消')}</button><button type="button" disabled={busy}
          onClick={()=>void apply({type:'stop',workflowId:workflow.id},closeDialog)}>{t('确认停止')}</button></footer>
      </div>}
      {dialog.type==='delete-workflow' && workflow && <div>
        <p>{t('删除「{0}」后保留原会话、任务、运行记录与交付。其他流程已固定的子版本不会改变。', workflow.name)}</p>
        {!!parents.length && <p>{t('仍在引用的工作流 ·')} {parents.map(g=>g.name).join(t('、'))}</p>}
        {live.map((item,i)=><p key={item.id??i}>{t('请先停止第 {0} 次运行。', executions.length-executions.indexOf(item))}
          <button type="button" disabled={busy} onClick={()=>void apply({type:'stop',workflowId:workflow.id,runId:item.id})}>{t('停止本次运行')}</button></p>)}
        {!!inflight.length && <p>{t('仍有 {0} 项委托未确认结束，请在原会话或收件箱核对。', inflight.length)}
          {inflight.map(t=><button type="button" key={t.id} onClick={()=>{closeDialog();onOpenSession(t.sessionId)}}>{t.title}</button>)}
        </p>}
        {!!scheduled.length && <p>{t('请先解除 {0} 项定时绑定。', scheduled.length)}
          <button type="button" onClick={()=>{closeDialog();onAutomation?.(workflow.id)}}>{t('定时运行')}</button></p>}
        <footer><button type="button" onClick={closeDialog}>{t('取消')}</button><button type="button"
          disabled={busy || !!live.length || !!inflight.length || !!scheduled.length || !!stale}
          onClick={()=>void apply({type:'delete',workflowId:workflow.id},()=>{onSelectWorkflow(state.workflows.find(w=>w!==workflow)?.id??'');closeDialog()})}>{t('确认删除')}</button></footer>
      </div>}
      {(dialog.type === 'create' || dialog.type === 'rename' || dialog.type === 'duplicate') &&
        <>{dialog.type==='duplicate' && <p>{t('副本保留流程结构和常用材料。上次的临时输入、原执行会话、运行记录和定时绑定不会复制。')}</p>}
        <NameForm name={dialog.type === 'create' ? '' : dialog.type === 'duplicate' ? t('{0} · 副本', workflow?.name) : workflow?.name ?? ''}
          busy={busy} onCancel={closeDialog}
          onSave={name => {
            const id = crypto.randomUUID();
            if (dialog.type === 'create') void apply({ type: 'create', id, name, workspaceId:null }, () => { onSelectWorkflow(id); closeDialog() });
            else if (dialog.type === 'rename' && workflow) void apply({ type: 'rename', workflowId: workflow.id, name }, closeDialog);
            else if (workflow) void apply({ type: 'duplicate', workflowId: workflow.id, id, name }, () => { onSelectWorkflow(id); closeDialog() });
          }} /></>}
      {dialog.type === 'node' && graph && workflow && <NodeForm key={dialog.node.id} node={dialog.node} graph={graph}
        {...{ workspaces, sessions, onCheck, tasks, state }} busy={busy || !!stale} run={run} readOnly={readOnly} workflows={state.workflows}
        onContinue={onContinue}
        onStop={activeRun ? ()=>void apply({type:'stop-node',workflowId:workflow.id,nodeId:dialog.node.id},closeDialog) : undefined}
        onUpgrade={(sourceId,version)=>void apply({type:'upgrade',workflowId:workflow.id,graphId:graph.id,nodeId:dialog.node.id,sourceId,version},closeDialog)} onCancel={closeDialog} onSave={saveNode}
        onOpenChild={id => { closeDialog(); transition(id) }} onOpenSession={id => { closeDialog(); onOpenSession(id) }}
        onRetry={attemptId => void apply({ type: 'retry', workflowId: workflow.id, nodeId: dialog.node.id, attemptId }, closeDialog)}
        onConfirm={(attemptId, confirmed) => void apply({ type: 'confirm-node', workflowId: workflow.id, nodeId: dialog.node.id, attemptId, confirmed }, closeDialog)} />}
      {dialog.type==='edge' && graph && <EdgeForm edge={dialog.edge} graph={graph} rework={!!dialog.rework}
        locked={readOnly} busy={busy || !!stale} onCancel={closeDialog}
        onSave={next=>revise(next,()=>{setSelection(emptySelection);closeDialog()})}/>}
      {dialog.type === 'delete' && <div>
        <p>{selection.edgeId ? t('移除当前连线？') : t('移除 {0} 项任务及相关连线？', selection.nodeIds.length)}</p>
        <footer><button type="button" onClick={closeDialog}>{t('取消')}</button><button type="button" disabled={busy} onClick={remove}>{t('移除')}</button></footer>
      </div>}
    </WorkflowDialog>}
  </section>;
}

function WorkflowDialog({ title, error, onClose, children }: { title: string; error: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (node && !node.open) node.showModal();
    return () => { if (node?.open) node.close() };
  }, []);
  return <dialog ref={ref} className="kun-flow-dialog" aria-label={title} onCancel={event => { event.preventDefault(); onClose() }}>
    <div className="kun-flow-dialog-title"><h2>{title}</h2><button type="button" onClick={onClose} aria-label={t('关闭')}>×</button></div>
    {error && <p className="kun-flow-error" role="alert">{uiMessage(error)}</p>}
    {children}
  </dialog>;
}

function ModelFacts({node,attempt,pending,task}:{
  node:WorkflowNode; attempt?:WorkflowAttempt; pending?:WorkflowAssignment; task?:Task;
}) {
  if (node.target.kind==='subflow') return null;
  // Never project the latest run override onto earlier attempts.
  const assigned=attempt ? attempt.assignment : pending;
  const receipt=task && !task.unavailable && task.id===attempt?.id && task.sessionId===attempt.sessionId ? task : undefined;
  const requested=(value?:ModelRequest)=>[value?.provider,value?.model,value?.reasoningEffort].filter(Boolean).join(' / ');
  const base=node.model ? modelLabel(node.model) : requested(node.modelRequest);
  const route=assigned?.model ?? receipt?.model;
  const planned=route ? modelLabel(route) : requested(assigned?.modelRequest);
  const lines=new Map<string,string[]>();
  if (base) lines.set(base,[node.model ? t('模型基准') : t('流程要求')]);
  if (planned && planned!==base) lines.set(planned,[t('本次安排')]);
  for (const actual of receipt ? modelCallLabels(receipt) : [])
    lines.set(actual,[...lines.get(actual)??[],t('原生调用')]);
  const issue=attempt?.result?.summary ? undefined : assigned?.modelIssue ?? (!route && node.modelIssue);
  if (!lines.size && !issue) return null;
  return <small className="kun-flow-models">
    {[...lines].map(([label,roles])=>roles.join(t('与'))+' · '+label).join('　')}
    {issue && <span className="kun-flow-error">{uiMessage(issue)}</span>}
  </small>;
}

function RunPreview({ workflow, workspaces, sessions }: Pick<WorkflowEditorProps, 'workspaces' | 'sessions'> & { workflow: WorkflowDefinition }) {
  const graphs = allWorkflowGraphs(workflow);
  const deliveries = graphs.flatMap(g => g.nodes.filter(n => n.delivery).map(n => n.title));
  return <div className="kun-flow-checklist">
    <strong>{workflow.name}</strong>
    <p>{t('最终交付 ·')} {deliveries.join(t('、')) || t('未单独指定')}</p>
    <small>{t('请核对任务要求、接收方和交接范围。未授权的操作请先返回编辑移除。')}</small>
    {graphs.map(g => <section key={g.id}>
      {g !== workflow && <h3>{t('子工作流 ·')} {g.name}</h3>}
      {g.nodes.map(node => {
        const { target, rework } = node;
        const project = workspaces.find(w => w.id === (node.workspaceId ?? g.workspaceId ?? workflow.workspaceId));
        const recipient = target.kind === 'existing' ? sessions.find(s => s.id === target.sessionId && s.workspaceId === project?.id) : undefined;
        const incoming = g.edges.filter(e => e.to === node.id);
        const title = (id: string) => g.nodes.find(n => n.id === id)?.title;
        return <article key={node.id}>
          <strong>{node.title}</strong> · {target.kind === 'subflow' ? t('子工作流') : byExpectation[node.expect ?? 'reply']}
          <small>{project ? workspaceLabel(project,workspaces) : t('未指定项目')} ／ {
            target.kind === 'existing' ? recipient ? recipientLabel(recipient,sessions) : t('不可用') :
            target.kind === 'subflow' ? target.workflow.name : target.kind === 'new' ? t('新建会话') : t('由模型选择或新建会话')}</small>
          <ModelFacts node={node}/>
          {node.materials?.map((m,i)=><small key={i}>{t('常用材料 ·')} {describeMaterial(m)}</small>)}
          {node.prompt && <p dir="auto">{node.prompt}</p>}
          {target.kind !== 'subflow' && (node.expect ?? 'reply') === 'reply' &&
            g.edges.some(e => e.from === node.id && (e.condition === 'success' || e.condition === 'any')) &&
            <small>{t('通常收到回复即可继续。需要验证测试通过时，请改选「原始测试命令结果」或「人工确认」。')}</small>}
          {node.expect === 'test' && <p>{t('核验命令 ·')} {node.testCommand || t('按测试报告匹配原生退出记录')}</p>}
          {incoming.map(e => <small key={e.id}>{title(e.from)} → {conditionText[e.condition]}{e.rule && ' · ' + e.rule}
            {' · '}{e.transfer.length ? t('转交') + e.transfer.map(k => byTransfer[k]).join(t('、')) : t('仅顺序，不转交内容')}</small>)}
          {!!node.reportFiles?.length && <p>{t('允许测试后编写的报告 ·')} {node.reportFiles.join(t('、'))}</p>}
          {!!node.requiredFiles?.length && <p>{t('必需文件 ·')} {node.requiredFiles.join(t('、'))}</p>}
          {rework && <>
            <small>{t('失败后交给「{0}」修复，修复通过后复测，最多 {1} 轮。同项目转交失败摘要、核验命令与断言详情。', title(rework.repairNodeId), rework.maxRounds)}</small>
            <small>{t('失败后修复 ·')} {rework.repairTransfer?.map(k=>byTransfer[k]).join(t('、')) || t('仅返工依据')}</small>
            <small>{t('修复后复测 ·')} {rework.retryTransfer?.map(k=>byTransfer[k]).join(t('、')) || t('仅返工依据')}</small>
          </>}
          {isRepairNode(g,node.id) && <small>{t('仅在返工时触发')}</small>}
        </article>;
      })}
    </section>)}
  </div>;
}

function WorkspaceOptions({ workspaces }: { workspaces: readonly WorkflowWorkspace[] }) {
  return <><option value="">{t('未指定')}</option>{workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspaceLabel(workspace,workspaces)}</option>)}</>;
}

function NameForm({ name, busy, onCancel, onSave }: {
  name: string; busy: boolean; onCancel: () => void; onSave: (name: string) => void;
}) {
  return <form onSubmit={event => {
    event.preventDefault();
    const candidate = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (candidate) onSave(candidate);
  }}>
    <label>{t('名称')}<input name="name" defaultValue={name} autoFocus required maxLength={120} disabled={busy} /></label>
    <footer><button type="button" onClick={onCancel} disabled={busy}>{t('取消')}</button>
      <button type="submit" className="kun-flow-primary" disabled={busy}>{busy ? t('正在保存…') : t('保存')}</button></footer>
  </form>;
}

function workspaceLabel(workspace:WorkflowWorkspace,workspaces:readonly WorkflowWorkspace[]) {
  const same = workspaces.filter(w => w.name===workspace.name).sort((a,b)=>a.id.localeCompare(b.id));
  return workspace.name + (same.length>1 ? t(' · 项目 {0}', same.findIndex(w=>w.id===workspace.id)+1) : '');
}
function ContinueTask({attemptId,version,busy,onContinue}:{
  attemptId:string; version:number; busy:boolean; onContinue:NonNullable<WorkflowEditorProps['onContinue']>;
}) {
  const [value,setValue]=useState('');
  const [sending,setSending]=useState(false);
  const [result,notify]=useState('');
  const [error,warn]=useState('');
  const last=useRef<{text:string;id:string} | null>(null);
  async function send() {
    if (!value.trim() || sending || busy) return;
    const request=last.current?.text===value ? last.current : {text:value,id:crypto.randomUUID()};
    last.current=request;
    setSending(true);notify('');warn('');
    try {
      const response=await onContinue(attemptId,value,request.id);
      if (response.acceptedSeq===undefined || response.unconfirmed) throw new Error('接收情况待核对，请查看原会话。');
      last.current=null;
      setValue('');notify('原会话已接收，续办记录保留在原委托中。');
    } catch (reason) {
      warn(reason instanceof Error ? reason.message : String(reason));
    } finally {setSending(false)}
  }
  return <details>
    <summary>{t('继续原任务')}</summary>
    <p>{t('将补充发送到 v{0} 的原会话，沿用原委托。要从头重做这个节点，请用「重新执行」。', version)}</p>
    <label>{t('补充说明')}<textarea rows={3} disabled={busy || sending} value={value}
      onChange={event=>{setValue(event.currentTarget.value);notify('');warn('')}}/></label>
    <button type="button" disabled={busy || sending || !value.trim()} onClick={()=>void send()}>{t('发送到原会话')}</button>
    {result && <p role="status">{uiMessage(result)}</p>}
    {error && <p role="alert">{uiMessage(error)}</p>}
  </details>;
}

function NodeForm({ node, graph, workspaces, sessions, workflows, tasks, state, onContinue, readOnly, onUpgrade, onStop, run, busy, onCancel, onSave, onOpenChild, onOpenSession, onRetry, onConfirm, onCheck }: {
  node: WorkflowNode; graph: WorkflowDefinition; workspaces: readonly WorkflowWorkspace[]; sessions: readonly WorkflowSession[];
  tasks:readonly Task[]; state:WorkflowState; onContinue?:WorkflowEditorProps['onContinue'];
  workflows:WorkflowDefinition[]; readOnly:boolean; onUpgrade:(id:string,version:number)=>void; onStop?:()=>void; run?: WorkflowRun; busy: boolean; onCancel: () => void; onSave: (node: WorkflowNode) => void;
  onOpenChild: (id: string) => void; onOpenSession: (id: string) => void; onRetry: (id: string) => void;
  onConfirm: (id: string, confirmed: boolean) => void;
  onCheck?: WorkflowEditorProps['onCheck'];
}) {
  const [workspace, setWorkspace] = useState(node.workspaceId ?? '');
  const original = node.target.kind === 'existing' ? `session:${node.target.sessionId}` : node.target.kind;
  const [target, setTarget] = useState(original);
  const [repair, setRepair] = useState(node.rework?.repairNodeId ?? '');
  const [expect, setExpect] = useState(node.expect ?? 'reply');
  const [error, setError] = useState('');
  const attempt = latestAttempt(run, node.id);
  const redirect = !readOnly && canRetarget(graph,node,run);
  const [receipt, setReceipt] = useState('');
  const wait = readyDependencies(graph, node.id, run, t);
  const child = node.target.kind === 'subflow' ? node.target.workflow : undefined;
  const sessionId = attempt ? attempt.sessionId : node.target.kind === 'existing' ? node.target.sessionId : undefined;
  const source=workflows.find(w=>w.id===child?.origin?.id);
  const previous=tasks.find(t=>t.id===attempt?.id);
  const queuedRetry=run?.retries?.includes(node.id);
  const canContinue=onContinue && run?.status!=='stopped' && !queuedRetry
    && attempt && attempt.sessionId && !attempt.stoppedAt && !['claimed','unknown','blocked','cancelled'].includes(attempt.status)
    && previous?.sessionId===attempt.sessionId && previous.acceptedSeq!==undefined && !previous.unconfirmed && !previous.stoppedAt;
  const continuations=tasks.filter(t=>t.followUp && t.followUp.attemptId===attempt?.id && !t.unavailable);
  const locked = readOnly || !!attempt && run?.status!=='stopped' && workflowOutcome(run?.workflow ?? graph,run)!=='passed';
  const eligibleRepairs = graph.nodes.filter(item => item.id !== node.id && !item.rework && !item.delivery && item.target.kind !== 'subflow' &&
    !graph.nodes.some(other => other.id !== node.id && other.rework?.repairNodeId === item.id));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked && !redirect) return;
    const data = new FormData(event.currentTarget);
    const title = String(data.get('title')).trim();
    const prompt = String(data.get('prompt')).trim();
    const workspaceId = workspace || null;
    let assigned: WorkflowNode['target'] = { kind: target === 'new' ? 'new' : 'auto' };
    if (target.startsWith('session:')) assigned = { kind: 'existing', sessionId: target.slice(8) };
    if (redirect) return onSave({ ...node, target:assigned });
    try {
      if (target === 'subflow' && child) assigned = { kind: 'subflow', workflow: workspaceId === node.workspaceId ? child :
        copyWorkflow(child, child.id, workspaceId, false, sessions) };
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    const command = String(data.get('testCommand') ?? '');
    const reports = String(data.get('reportFiles') ?? '').split('\n').map(path => path.trim()).filter(Boolean);
    const paths = String(data.get('requiredFiles') ?? '').split('\n').map(path => path.trim()).filter(Boolean);
    const files = (name:string)=> {
      const paths=String(data.get(name)??'').split('\n').map(p=>p.trim()).filter(Boolean);
      return paths.length ? [...new Set(paths)] : undefined;
    };
    onSave({
      ...node, title, prompt,
      writeFiles:files('writeFiles'),testFiles:expect==='test'?files('testFiles'):undefined, workspaceId, target: assigned, delivery: data.has('delivery'),
      reportFiles: expect === 'test' && reports.length ? [...new Set(reports)] : undefined,
      requiredFiles: paths.length ? [...new Set(paths)] : undefined,
      expect, testCommand: expect === 'test' && command.trim() ? command : undefined,
      rework: repair ? { repairNodeId: repair, maxRounds: Number(data.get('rounds')),
        repairTransfer:data.getAll('repairTransfer') as WorkflowTransfer[],retryTransfer:data.getAll('retryTransfer') as WorkflowTransfer[] } : undefined,
    });
  }

  return <form onSubmit={submit}>
    {error && <p className="kun-flow-error" role="alert">{uiMessage(error)}</p>}
    {attempt ? <p>{statusText[attempt.status]} · {t('第 {0} 次尝试', attempt.number)}</p> : wait.reason && <p>{wait.reason}</p>}
    <ModelFacts node={node} attempt={attempt} pending={run?.assignments?.[node.id]} task={previous}/>
    {queuedRetry && <p role="status">{t('已安排重试，等待派发。')}</p>}
    {attempt?.result?.summary && <p className="kun-flow-result">{workflowSummary(attempt.result.summary)}</p>}
    {child?.origin && <p>{t('已固定「{0}」v{1}。', child.name, child.origin.version)}
      {source ? t('来源当前为 v{0}。', source.version??1) : t('来源已删除或不可访问，仍可使用固定版本。')}
      {source && !readOnly && (source.version??1)>child.origin.version &&
        <><button type="button" disabled={busy} onClick={()=>onUpgrade(source.id,source.version??1)}>{t('使用来源流程的新版本')}</button>
          <small>{t('更新会生成父流程的新版本，已启动的运行沿用原版本。')}</small></>}
    </p>}
    {canContinue && <ContinueTask key={attempt.id} attemptId={attempt.id} version={run?.workflow?.version??1}
      onContinue={onContinue} busy={busy}/>}
    {!!continuations.length && <section aria-label={t('原委托续办记录')}>
      <strong>{t('原委托续办记录')}</strong>
      {continuations.map(t=><p key={t.id}>
        <button type="button" onClick={()=>onOpenSession(t.sessionId)}>{t.title}</button> · {uiMessage(taskStatus(t,{flows:state}))}
      </p>)}
    </section>}
    {redirect && <p>{t('此前未送达。可以更换同项目的接收方。保存后需重新打开任务并选择「重新执行」。')}</p>}
    {attempt && staleWorkflowHandoffs(run, attempt).length > 0 && <p>{t('本次执行采用了旧的上游结果。')}</p>}
    <fieldset disabled={locked}>
      <label>{t('任务名称')}<input name="title" defaultValue={node.title} autoFocus required maxLength={120} /></label>
      <label>{t('任务要求')}<textarea name="prompt" defaultValue={node.prompt} rows={4} /></label>
    </fieldset>
      <div className="kun-flow-fields">
        <label>{t('工作区')}<select disabled={locked} value={workspace} onChange={event => { setWorkspace(event.currentTarget.value); if (target.startsWith('session:')) setTarget('auto') }}>
          <WorkspaceOptions workspaces={workspaces} />
          {workspace && !workspaces.some(item => item.id === workspace) && <option value={workspace}>{t('工作区不可访问')}</option>}
        </select></label>
        <label>{t('执行对象')}<select disabled={locked && !redirect} value={target} onChange={event => { setTarget(event.currentTarget.value); }}>
          <option value="auto">{t('由 Kun 选择')}</option><option value="new">{t('新建会话')}</option>
          <optgroup label={t('已有会话')}>{sessions.filter(session => session.workspaceId === workspace).map(session => <option key={session.id} value={`session:${session.id}`}>{recipientLabel(session,sessions)}</option>)}</optgroup>
          {target.startsWith('session:') && !sessions.some(item => item.workspaceId === workspace && `session:${item.id}` === target) &&
            <option value={target}>{t('原会话不可访问')}</option>}
          {child && <option value="subflow">{t('子工作流 ·')} {child.name}</option>}
        </select></label>
      </div>
    <fieldset disabled={locked}>
      <label className="kun-flow-check"><input type="checkbox" name="delivery" defaultChecked={node.delivery} />{t('列为最终交付')}</label>
      <details><summary>{t('通过条件与返工')}</summary>
      <div className="kun-flow-fields">
        <label>{t('通过条件')}<select name="expect" value={expect} onChange={event => setExpect(event.currentTarget.value as WorkflowExpectation)}>
          {Object.entries(byExpectation).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select></label>
      </div>
      {target !== 'subflow' && <label>{t('必需文件（项目内相对路径，每行一个）')}<textarea name="requiredFiles" defaultValue={node.requiredFiles?.join('\n')} rows={2} /></label>}
      {expect === 'test' && <label>{t('允许测试后编写的报告（仅列必需文件中的报告，每行一个）')}<textarea name="reportFiles" defaultValue={node.reportFiles?.join('\n')} rows={2} /></label>}
      {expect === 'test' && <label>{t('核验所用文件（每行一个项目内相对路径）')}<textarea name="testFiles" defaultValue={node.testFiles?.join('\n')} rows={2} /></label>}
      {target !== 'subflow' && <label>{t('预计修改的文件（每行一个项目内相对路径）')}<textarea name="writeFiles" defaultValue={node.writeFiles?.join('\n')} rows={2} /></label>}
      {expect === 'test' && <label>{t('核验命令（与原生命令完全匹配）')}<textarea name="testCommand" defaultValue={node.testCommand} maxLength={4000} rows={2} /></label>}
      {!!eligibleRepairs.length && !isRepairNode(graph, node.id) && <div className="kun-flow-fields">
        <label>{t('失败后自动返工')}<select value={repair} onChange={event => setRepair(event.currentTarget.value)}>
          <option value="">{t('无')}</option>{eligibleRepairs.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        {repair && <label>{t('最多轮次')}<input type="number" name="rounds" min={1} step={1} defaultValue={node.rework?.maxRounds ?? 3} required /></label>}
      </div>}
      {repair && <><Transfers name="repairTransfer" title={t('失败后交给修复会话的资料')} value={node.rework?.repairTransfer}/>
        <Transfers name="retryTransfer" title={t('复测时交回测试会话的资料')} value={node.rework?.retryTransfer}/></>}
      </details>
    </fieldset>
    <footer>
      {onStop && (queuedRetry || !attempt || !isTerminalAttempt(attempt)) && <button type="button" disabled={busy} onClick={onStop}>{t('停止节点')}</button>}
      {child && <button type="button" onClick={() => onOpenChild(child.id)}>{t('展开子工作流')}</button>}
      {sessionId && <button type="button" onClick={() => onOpenSession(sessionId)}>{t('打开原会话')}</button>}
      {attempt?.status === 'unknown' && onCheck && <>
        <span role="status">{uiMessage(receipt)}</span>
        <button type="button" onClick={() => void onCheck(attempt.id).then(setReceipt,e=>setReceipt(String(e)))}>{t('核对回执')}</button>
      </>}
      {run?.status!=='stopped' && !queuedRetry && attempt?.status === 'finished' && <>
        <button type="button" disabled={busy} onClick={() => onConfirm(attempt.id, false)}>{t('交付未通过')}</button>
        <button type="button" disabled={busy} onClick={() => onConfirm(attempt.id, true)}>{t('确认交付通过')}</button>
      </>}
      {redirect && target !== original && <button type="submit" className="kun-flow-primary" disabled={busy}>{t('保存接收方')}</button>}
      {run?.status!=='stopped' && attempt && target === original && isTerminalAttempt(attempt) && (!isRepairNode(graph, node.id) || canRetryRepair(graph, attempt, run)) &&
        <button type="button" disabled={busy || queuedRetry} title={t('在本次运行中增加一次尝试，保留旧记录')} onClick={() => onRetry(attempt.id)}>{t('重新执行')}</button>}
      <button type="button" onClick={onCancel}>{attempt ? t('关闭') : t('取消')}</button>
      {!locked && <button type="submit" className="kun-flow-primary" disabled={busy}>{t('保存')}</button>}
    </footer>
  </form>;
}

function MiniGraph({ workflow, run }: { workflow: WorkflowDefinition; run?: WorkflowRun }) {
  const bounds = graphBounds(workflow.nodes);
  return <svg className="kun-flow-mini" role="img" aria-label={workflow.name}
    viewBox={`${bounds.x - 22} ${bounds.y - 16} ${bounds.width + 44} ${bounds.height + 32}`}>
    {workflow.edges.map(edge => {
      const from = workflow.nodes.find(node => node.id === edge.from);
      const to = workflow.nodes.find(node => node.id === edge.to);
      if (!from || !to) return null;
      return <line key={edge.id} x1={from.x + 218} y1={from.y + 51} x2={to.x} y2={to.y + 51} />;
    })}
    {workflow.nodes.map(node => <g key={node.id} data-status={latestAttempt(run, node.id)?.status}>
      <rect x={node.x} y={node.y} width={218} height={102} rx={12} />
      <text x={node.x + 20} y={node.y + 61}>{node.title.length > 12 ? `${node.title.slice(0, 11)}…` : node.title}</text>
    </g>)}
  </svg>;
}

export function WorkflowPreview({ workflow, run, onOpen, workspaceName }: {
  workflow: WorkflowDefinition; run?: WorkflowRun; onOpen: (id: string) => void; workspaceName?: string;
}) {
  const skipped = run && untakenFailureBranches(workflow, run);
  const scheduled = workflow.nodes.filter(node => !isRepairNode(workflow, node.id) && !skipped?.has(node.id));
  const completed = scheduled.filter(node => latestAttempt(run, node.id)?.status === 'passed' && !run?.retries?.includes(node.id)).length;
  return <details className="kun-flow-preview" open>
    <summary>{workflow.name} <span>{workspaceName && `${workspaceName} · `}{completed}/{scheduled.length} · {outcomeText[workflowOutcome(workflow, run)]}</span></summary>
    <button type="button" aria-label={t('在工作流中打开')} onClick={() => onOpen(workflow.id)}><MiniGraph workflow={workflow} run={run} /></button>
  </details>;
}

export type WorkflowResultProps = {
  tasks?:readonly Task[];
  workflow: WorkflowDefinition; run?: WorkflowRun; onOpenSession: (id: string) => void; onOpenReference?: (reference: WorkflowReference) => void;
  sessionName?: (id:string) => string | undefined;
  onOpenWorkflow?: (id: string) => void;
};

export function WorkflowTrajectory({ workflow, run, tasks=[], onOpenSession, onOpenReference, sessionName }: WorkflowResultProps) {
  const nodes = allWorkflowGraphs(run?.workflow??workflow).flatMap(graph => graph.nodes);
  const receipts=new Map(tasks.map(task=>[task.id,task]));
  const attempts = run?.attempts ?? [];
  return <section className="kun-flow-trajectory" aria-label={t('执行轨迹')}>
    {!attempts.length && <p>{t('暂无执行记录')}</p>}
    {!!attempts.length && <ol>{attempts.map(attempt => {
      const node = nodes.find(item => item.id === attempt.nodeId);
      const name=attempt.sessionId && sessionName?.(attempt.sessionId);
      const title = [node?.title ?? t('历史任务'),name].filter(Boolean).join(' · ');
      return <li key={attempt.id}>
        <time dateTime={attempt.startedAt}>{new Date(attempt.startedAt).toLocaleString(localeTag())}</time>
        <strong>{attempt.sessionId ? <button type="button" onClick={() => onOpenSession(attempt.sessionId!)}>{title}</button> : title}</strong>
        <span>{statusText[attempt.status]} · {t('第 {0} 次尝试', attempt.number)}</span>
        {node && <ModelFacts node={node} attempt={attempt} task={receipts.get(attempt.id)}/>}
        {attempt.needsRetest && <span>{t('当前版本待复验 ·')} {attempt.needsRetest}</span>}
        {attempt.waitingUpdate && <span>{t('上游已有补充，等待新依据')}</span>}
        {attempt.rework && <span>{t('第 {0} 轮{1}', attempt.rework.round, attempt.rework.phase === 'repair' ? t('修复') : t('重试'))}</span>}
        {!!staleWorkflowHandoffs(run, attempt).length && <span>{t('使用旧上游结果')}</span>}
        {attempt.result?.summary && <p className="kun-flow-result">{workflowSummary(attempt.result.summary)}</p>}
        <ReferenceList references={attempt.result?.references} onOpenReference={onOpenReference} />
      </li>;
    })}</ol>}
  </section>;
}

// Settlement messages can wrap an earlier verdict. Keep user-provided paths
// and task names opaque, including any separators they may contain.
function workflowSummary(summary: string) {
  const prefix = '原结论与当前原生记录不一致，请核对';
  if (summary.startsWith(prefix + ' · ')) return t(prefix) + ' · ' + uiMessage(summary.slice(prefix.length + 3));
  for (const suffix of ['已达到自动返工上限，请核对尚未解决的问题。', '已声明的修复文件与被测内容均未变化，停止自动返工。']) {
    if (summary.endsWith(' · ' + suffix)) return uiMessage(summary.slice(0,-suffix.length-3)) + ' · ' + t(suffix);
  }
  return uiMessage(summary);
}

function referenceLabel(ref: WorkflowReference) {
  if (ref.kind === 'reply') return uiMessage(ref.label);
  if (ref.kind === 'sources' && ref.label.startsWith('引用 · ')) return t('引用 · {0}', ref.label.slice(5));
  if (ref.kind === 'changes' && ref.label.startsWith('Changes · ')) return t('文件变更 · {0}', ref.label.slice(10));
  return ref.label;
}

function ReferenceList({ references, onOpenReference }: Pick<WorkflowResultProps, 'onOpenReference'> & { references?: WorkflowReference[] }) {
  return references?.map(ref => onOpenReference
    ? <button type="button" key={`${ref.kind}:${ref.reference}`} onClick={() => onOpenReference(ref)}>{referenceLabel(ref)}</button>
    : <span className="kun-flow-reference" key={`${ref.kind}:${ref.reference}`}>{referenceLabel(ref)}</span>);
}

export function WorkflowSummary(props: WorkflowResultProps) {
  const { workflow, run, onOpenSession, onOpenReference, onOpenWorkflow } = props;
  if (!run) return null;
  const outcome = workflowOutcome(workflow, run);
  const requested = allWorkflowGraphs(workflow).flatMap(graph => graph.nodes).filter(node => node.delivery);
  const deliveries = requested.length ? requested : workflow.nodes.filter(node =>
    !workflow.edges.some(edge => edge.from === node.id) && !workflow.nodes.some(other => other.rework?.repairNodeId === node.id)
    && latestAttempt(run, node.id));
  return <section className="kun-flow-summary" aria-label={t('协作汇总')}>
    <div>{onOpenWorkflow
      ? <button type="button" onClick={() => onOpenWorkflow(workflow.id)}>{workflow.name}</button>
      : <strong>{workflow.name}</strong>} <span>{run.status==='stopped'?t('已停止'):outcomeText[outcome]} · v{workflow.version??1}</span></div>
    {deliveries.map(node => {
      const attempt = latestAttempt(run, node.id);
      if (!isTerminalAttempt(attempt)) return null;
      return <div key={node.id}>
        {attempt!.sessionId ? <button type="button" onClick={() => onOpenSession(attempt!.sessionId!)}>{node.title}</button> : <strong>{node.title}</strong>}
        {attempt!.sessionId && props.sessionName && <small>{props.sessionName(attempt!.sessionId)}</small>}
        <span>{statusText[attempt!.status]}</span>
        {attempt!.needsRetest && <span>{t('当前版本待复验 ·')} {attempt!.needsRetest}</span>}
        {attempt!.waitingUpdate && <span>{t('上游已有补充，等待新依据')}</span>}
        {attempt!.result?.summary && <p className="kun-flow-result">{workflowSummary(attempt!.result.summary)}</p>}
        <ReferenceList references={attempt!.result?.references} onOpenReference={onOpenReference} />
      </div>;
    })}
    <details><summary>{t('执行轨迹')}</summary><WorkflowTrajectory {...props} /></details>
  </section>;
}

function Transfers({name,title,value=[]}:{name:string;title:string;value?:WorkflowTransfer[]}) {
  return <fieldset>
    <legend>{title}</legend>
    <div className="kun-flow-fields">{Object.entries(byTransfer).map(([key,label])=>
      <label className="kun-flow-check" key={key}><input type="checkbox" name={name}
        value={key} defaultChecked={value.includes(key as WorkflowTransfer)}/>{label}</label>)}</div>
    <small>{t('全部留空时仅控制执行顺序。')}</small>
  </fieldset>;
}

// Rework has two directions but one persisted owner. Switching kinds replaces
// the old trigger atomically. validateWorkflow rejects cycles and orphaned links.
function EdgeForm({edge,graph,rework,locked,busy,onCancel,onSave}:{
  edge:WorkflowEdge;graph:WorkflowDefinition;rework:boolean;locked:boolean;busy:boolean;
  onCancel:()=>void;onSave:(graph:WorkflowDefinition)=>void;
}) {
  const source=graph.nodes.find(n=>n.id===edge.from)!;
  const target=graph.nodes.find(n=>n.id===edge.to)!;
  const [condition,change]=useState<WorkflowEdge['condition']|'rework'>(rework?'rework':edge.condition);
  const [expect,setExpect]=useState(source.expect??'reply');
  const repair=condition==='rework';
  const canConvert=rework || (!source.rework && !target.delivery && !target.rework && target.target.kind!=='subflow' && !isRepairNode(graph,target.id));
  return <form onSubmit={e=>{
    e.preventDefault();
    if (locked) return;
    const data=new FormData(e.currentTarget);
    const transfer=data.getAll('transfer') as WorkflowTransfer[];
    const edges=graph.edges.filter(item=>item.id!==edge.id);
    if (condition!=='rework') edges.push({...edge,id:rework?crypto.randomUUID():edge.id,condition,
      rule:condition==='custom'?String(data.get('rule')).trim():undefined,transfer});
    const updated={...source,expect};
    if (expect!=='test') {
      delete updated.testCommand;
      delete updated.reportFiles;
      delete updated.testFiles;
    }
    if (repair) updated.rework={repairNodeId:target.id,maxRounds:Number(data.get('rounds')),
      repairTransfer:transfer,retryTransfer:data.getAll('retryTransfer') as WorkflowTransfer[]};
    else if (rework) delete updated.rework;
    onSave({...graph,edges,nodes:graph.nodes.map(n=>n===source?updated:n)});
  }}>
    <p>{source.title} → {target.title}</p>
    <fieldset disabled={locked}>
      <label>{t('触发条件')}<select value={condition} onChange={e=>change(e.currentTarget.value as typeof condition)}>
        {Object.entries(wireLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
        <option value="rework" disabled={!canConvert}>{t('失败后修复 · 修复后复测')}</option>
      </select></label>
      {condition==='custom' && <label>{t('满足什么条件后继续？')}<textarea name="rule" required rows={3} defaultValue={edge.rule}/></label>}
      {source.target.kind!=='subflow' && <label>{t('上游通过条件')}<select value={expect} onChange={e=>setExpect(e.currentTarget.value as WorkflowExpectation)}>
        {Object.entries(byExpectation).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select><small>{t('修改后对这个上游任务的所有连线生效。')}</small></label>}
      <Transfers name="transfer" title={repair?t('失败后交给修复会话的资料'):t('传递给下游的内容')} value={edge.transfer}/>
      {repair && <>
        <Transfers name="retryTransfer" title={t('复测时交回测试会话的资料')} value={source.rework?.retryTransfer}/>
        <label>{t('最多轮次')}<input name="rounds" type="number" min={1} step={1} required defaultValue={source.rework?.maxRounds??3}/></label>
      </>}
    </fieldset>
    <footer><button type="button" onClick={onCancel}>{locked?t('关闭'):t('取消')}</button>
      {!locked && <button className="kun-flow-primary" disabled={busy}>{t('保存')}</button>}</footer>
  </form>;
}

type MaterialMap = Record<string,Material[]>;
function withMaterials(graph:WorkflowDefinition,materials:MaterialMap):WorkflowDefinition {
  return {...graph,nodes:graph.nodes.map(node=>node.target.kind==='subflow' ?
    {...node,target:{kind:'subflow',workflow:withMaterials(node.target.workflow,materials)}} :
    {...node,materials:materials[node.id]?.length?materials[node.id]:undefined})};
}
function describeMaterial(material:Material) {
  if (material.kind==='upload') return t('上传版 · ')+(material.name ?? t('附件 ')+(material.index+1));
  const origin='workspaceId' in material ? material.followPrimary ? t('跟随主目录 · ') : material.root ? material.root+' · ' : '' : '';
  return ({path:t('读取时版本'),latest:t('执行时最新'),delivery:t('历史交付')})[material.kind]+' · '+origin+material.path;
}

function RunForm({workflow,versions,workspaces,sessions,fixed,busy,tasks,onStageMaterial,onCancel,onFix,onRun}:{
  workflow:WorkflowDefinition; versions:WorkflowDefinition[]; fixed:boolean; busy:boolean;
  tasks:readonly Task[]; onStageMaterial?:WorkflowEditorProps['onStageMaterial'];
  onCancel:()=>void; onFix:(value:WorkflowDefinition)=>void;
  onRun:(version:number,materials:MaterialMap,inputs:Record<string,string>)=>void;
} & Pick<WorkflowEditorProps,'workspaces'|'sessions'>) {
  const [version,setVersion]=useState(workflow.version??1);
  const selected=versions.find(v=>v.version===version) ?? workflow;
  const nodes=allWorkflowGraphs(selected).flatMap(g=>g.nodes.filter(n=>n.target.kind!=='subflow'));
  const [materials,setMaterials]=useState<MaterialMap>(()=>fixed ? Object.fromEntries(nodes.map(n=>[n.id,n.materials??[]])) : {});
  const [inputs,setInputs]=useState<Record<string,string>>({});
  const [id,setId]=useState('');
  const node=nodes.find(n=>n.id===id) ?? nodes[0];
  const [path,setPath]=useState('');
  const [file,select]=useState('');
  const [uploading,hold]=useState(false);
  const [error,fail]=useState('');
  const [confirmed,confirm]=useState(false);
  const [clear,askClear]=useState(false);
  const project=node?.workspaceId ?? selected.workspaceId;
  const [source,setSource]=useState('');
  const roots=workspaces.find(w=>w.id===project)?.paths??[];
  const root=source==='primary' || roots.includes(source) ? source : !source && roots.length===1 ? roots[0] : '';
  const history=tasks.filter(t=>!t.unavailable).flatMap(t=>receiptFiles(t).flatMap(f=>
    f.kind==='files' && f.digest && !f.unavailable ? [{value:JSON.stringify([t.id,f.seq,f.path]),
      label:t.title+' · '+new Date(t.priorResults?.find(r=>r.evidence.files.includes(f))?.endedAt??t.endedAt??t.createdAt).toLocaleString(localeTag())+' · '+f.path,
      material:{kind:'delivery' as const,taskId:t.id,seq:f.seq,path:f.path}}] : []));
  const chosen=history.find(f=>f.value===file);
  function append(item:Material) {
    setMaterials(old=>({...old,[node.id]:[...old[node.id]??[],item]}));
    confirm(false);askClear(false);
  }
  const overrides=Object.fromEntries(Object.entries(materials).filter(([,list])=>list.length));
  const incomplete=nodes.filter(n=>!n.prompt.trim());
  return <>
    {!fixed && <p>{t('将新建独立委托和运行。除指定已有会话的任务外，均使用新会话。要继续原委托，请返回并打开原任务详情。')}</p>}
    {!fixed && versions.length>0 && <label>{t('运行版本')}<select value={version} disabled={uploading || Object.values(materials).some(list=>list.length) || Object.values(inputs).some(Boolean)}
      onChange={e=>{setVersion(Number(e.currentTarget.value));setId('');setPath('');setSource('')}}>
      {[workflow,...versions.slice().reverse()].map(v=><option key={v.version??1} value={v.version??1}>v{v.version??1}{v===workflow?t(' · 当前'):''}</option>)}
    </select></label>}
    {!fixed && <RunPreview {...{workspaces,sessions}} workflow={selected}/>}
    {node && <details open={fixed}><summary>{fixed?t('设置常用材料'):t('本次运行的材料与补充')}</summary>
      <label>{t('接收任务')}<select value={node.id} onChange={e=>{setId(e.currentTarget.value);setPath('');setSource('')}}>
        {nodes.map(n=><option key={n.id} value={n.id}>{n.title}</option>)}
      </select></label>
      {!fixed && !!node.materials?.length && <p>{t('为此任务加入材料会在本次运行中替换它的常用材料。移除全部本次材料可恢复默认。')}</p>}
      {!fixed && <label>{t('本次任务补充')}<textarea value={inputs[node.id]??''} onChange={e=>setInputs({...inputs,[node.id]:e.currentTarget.value})}/></label>}
      {project && <div className="kun-flow-fields">
        {(roots.length>1 || source) && <label>{t('来源目录')}<select value={root} onChange={e=>setSource(e.currentTarget.value)}>
          <option value="">{t('选择目录')}</option>
          {roots.map(r=><option key={r} value={r}>{r}</option>)}
          <option value="primary">{t('跟随当时主目录')}</option>
        </select></label>}
        <label>{t('项目内相对路径')}<input value={path} onChange={e=>setPath(e.currentTarget.value)}/></label>
        {(['path','latest'] as const).map(kind=><button key={kind} type="button" disabled={!path.trim() || (roots.length>1 || !!source) && !root}
          onClick={()=>{append({kind,workspaceId:project,path:path.trim(),...(root==='primary' ? {followPrimary:true} : root && {root})});setPath('')}}>{kind==='path'?t('按路径读取'):t('使用执行时的最新文件')}</button>)}
      </div>}
      {!!history.length && <div className="kun-flow-fields">
        <label>{t('已保留的历史交付')}<select value={file} onChange={e=>select(e.currentTarget.value)}>
          <option value="">{t('请选择历史交付')}</option>
          {history.map(h=><option key={h.value} value={h.value}>{h.label}</option>)}
        </select></label>
        <button type="button" disabled={!chosen} onClick={()=>{if(chosen)append(chosen.material)}}>{t('加入历史版本')}</button>
      </div>}
      {onStageMaterial && <label>{fixed?t('上传常用文件'):t('上传本次文件')}<input type="file" disabled={uploading} onChange={e=>{
        const upload=e.currentTarget.files?.[0]; e.currentTarget.value='';
        if (!upload) return;
        hold(true); fail('');
        void onStageMaterial(upload).then(append,e=>fail(e.message)).finally(()=>hold(false));
      }}/></label>}
      {nodes.map(n=>(materials[n.id]??[]).map((m,i)=><p key={n.id+':'+i}>{n.title} · {describeMaterial(m)}
        <button type="button" onClick={()=>{setMaterials(old=>({...old,[n.id]:old[n.id].filter((_,j)=>i!==j)}));confirm(false)}}>{t('移除')}</button></p>))}
      <small>{fixed?t('保存后供后续运行使用，每次仍按项目权限核对。'):t('补充内容和材料只用于本次运行。')}</small>
    </details>}
    {fixed && <label><input type="checkbox" checked={confirmed} onChange={e=>confirm(e.currentTarget.checked)}/>{t('我确认允许后续运行使用这些版本')}</label>}
    {!fixed && !!incomplete.length && <p role="alert">{t('请补充任务要求 ·')} {incomplete.map(n=>n.title).join(t('、'))}</p>}
    {error && <p role="alert">{uiMessage(error)}</p>}
    <footer><button type="button" onClick={onCancel}>{t('返回编辑')}</button>
      {fixed && <button type="button" disabled={busy || uploading} onClick={()=>clear?onFix(withMaterials(workflow,{})):askClear(true)}>{clear?t('确认清空常用材料'):t('清空常用材料')}</button>}
      <button type="button" className="kun-flow-primary" disabled={busy || uploading || (fixed?!confirmed:!!incomplete.length)}
        onClick={()=>fixed?onFix(withMaterials(workflow,materials)):onRun(version,overrides,Object.fromEntries(Object.entries(inputs).filter(([,v])=>v.trim())))}>
        {fixed?t('保存常用材料'):t('确认运行')}</button>
    </footer>
  </>;
}
