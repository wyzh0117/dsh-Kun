import { t } from '../client/i18n.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import {
  arrangeWorkflow, isRepairNode, latestAttempt, newWorkflowEdge, readyDependencies, staleWorkflowHandoffs, untakenFailureBranches,
  workflowNodeWidth as width, workflowNodeHeight as height,
} from './model.js';
import type { WorkflowDefinition, WorkflowNode, WorkflowRun, WorkflowSession, WorkflowWorkspace } from './model.js';

export function recipientLabel(session:WorkflowSession,sessions:readonly WorkflowSession[]) {
  const same = sessions.filter(s=>s.title===session.title).sort((a,b)=>a.id.localeCompare(b.id));
  return session.title + (same.length>1 ? t(' · 会话 ')+(same.findIndex(s=>s.id===session.id)+1) : '');
}

type Point = { x: number; y: number };
type Camera = Point & { scale: number };
type Selection = { nodeIds: string[]; edgeId: string | null };
type Drag = {
  id: number;
  start: Point;
  current: Point;
  active: boolean;
  mode: 'select' | 'move' | 'wire' | 'pan';
  items: string[];
  camera: Camera;
  port?: 'in' | 'out';
};

export const statusText = {
  get claimed() { return t('核对投递中') }, get running() { return t('进行中') }, get unknown() { return t('待核对') }, get passed() { return t('已通过') },
  get failed() { return t('失败') }, get blocked() { return t('已阻断') }, get cancelled() { return t('已取消') }, get finished() { return t('待确认交付') },
};
export const wireLabels = { get success() { return t('通过后') }, get finish() { return t('结束后') }, get any() { return t('任一通过') }, get custom() { return t('确认后') }, get failure() { return t('失败后') } };
export const conditionText = {
  get success() { return t('所有必要上游通过') }, get finish() { return t('所有上游结束，允许失败') }, get any() { return t('任一上游通过') },
  get custom() { return t('自定义条件') }, get failure() { return t('上游失败') },
};

function path(from: Point, to: Point): string {
  const bend = Math.max(35, (to.x - from.x) * .48);
  if (to.x - from.x > 20) return `M${from.x} ${from.y} C${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`;
  const mid = Math.abs(from.y - to.y) >= height ? (from.y + to.y) / 2 : Math.min(from.y, to.y) - height * .75;
  return `M${from.x} ${from.y} C${from.x + 45} ${from.y} ${from.x + 45} ${mid} ${from.x} ${mid} H${to.x} C${to.x - 45} ${mid} ${to.x - 45} ${to.y} ${to.x} ${to.y}`;
}
const portPoint = (node: Point, side: 'in' | 'out') => ({ x: node.x + (side === 'out' ? width : 0), y: node.y + height / 2 });
const local = (point: Point, camera: Camera): Point => ({
  x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale,
});

function labelHeight(a: Point, b: Point) {
  return b.x - a.x > 20 || Math.abs(a.y-b.y) >= height ? (a.y+b.y)/2 : Math.min(a.y,b.y) - height*.75;
}

export function graphBounds(nodes: WorkflowDefinition['nodes']) {
  if (!nodes.length) return { x: 0, y: 0, width, height };
  const x = Math.min(...nodes.map(node => node.x));
  const y = Math.min(...nodes.map(node => node.y));
  return {
    x, y, width: Math.max(...nodes.map(node => node.x + width)) - x,
    height: Math.max(...nodes.map(node => node.y + height)) - y,
  };
}

type CanvasProps = {
  graph: WorkflowDefinition;
  run?: WorkflowRun;
  workspaces: readonly WorkflowWorkspace[];
  sessions: readonly WorkflowSession[];
  selection: Selection;
  onSelection: (selection: Selection) => void;
  onEditNode: (node: WorkflowNode) => void;
  onEditEdge: (id: string) => void;
  onAdd: (point: Point, session: WorkflowSession) => void;
  onDropWorkflow: (id:string,point:Point)=>void;
  readOnly?: boolean;
  onChange: (graph: WorkflowDefinition) => void;
  onDelete: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onOpenSession: (id: string) => void;
  onOpenSubflow: (id: string) => void;
};

export function WorkflowCanvas(props: CanvasProps) {
  const { graph, run, selection, onSelection, onChange } = props;
  const skipped = run && untakenFailureBranches(graph, run);
  const [camera, setCamera] = useState<Camera>({ x: 30, y: 80, scale: 1 });
  const [drag, setDrag] = useState<Drag>();
  const space = useRef(false);
  const element = useRef<HTMLDivElement>(null);
  const manualCamera = useRef(false);
  const nodes = useRef(graph.nodes);
  nodes.current = graph.nodes;
  const currentDrag = useRef<Drag | undefined>(undefined);
  const lastDrag = useRef(false);

  function fit() {
    if (!element.current?.clientWidth || !element.current.clientHeight) return;
    const box = graphBounds(nodes.current);
    const area = element.current;
    const scale = Math.max(.16, Math.min(1.06, (area.clientWidth - 48) / box.width, (area.clientHeight - 130) / box.height));
    manualCamera.current = false;
    setCamera({
      x: (area.clientWidth - box.width * scale) / 2 - box.x * scale,
      y: (area.clientHeight - box.height * scale) / 2 - box.y * scale, scale,
    });
  }

  useLayoutEffect(() => {
    if (!element.current) return;
    manualCamera.current = false;
    fit();
    const observer = new ResizeObserver(() => { if (!manualCamera.current) fit() });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [graph.id, graph.nodes.length]);

  function point(event: { clientX: number; clientY: number }): Point {
    const box = element.current!.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function zoom(scale: number, at?: Point) {
    const center = at ?? { x: element.current!.clientWidth / 2, y: element.current!.clientHeight / 2 };
    manualCamera.current = true;
    setCamera(previous => {
      const zoom = Math.min(2.3, Math.max(.16, scale));
      const anchor = local(center, previous);
      return { x: center.x - anchor.x * zoom, y: center.y - anchor.y * zoom, scale: zoom };
    });
  }

  useEffect(() => {
    const area = element.current;
    if (!area) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      zoom(camera.scale * Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * .002), point(event));
    };
    area.addEventListener('wheel', wheel, { passive: false });
    return () => area.removeEventListener('wheel', wheel);
  }, [camera.scale]);

  function updateDrag(value: Drag | undefined) {
    currentDrag.current = value;
    setDrag(value);
  }

  function dropPoint(event:{clientX:number;clientY:number}) {
    const center=local(point(event),camera);
    const x=Math.round(center.x-width/2);
    let y=Math.round(center.y-height/2);
    // A drop over an existing node must leave both edit handles reachable.
    for (const node of [...graph.nodes].sort((a,b)=>a.y-b.y)) {
      if (Math.abs(node.x-x)<width+20 && Math.abs(node.y-y)<height+20) y=node.y+height+34;
    }
    return {x,y};
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button === 2 || !event.isPrimary) return;
    lastDrag.current = false;
    const target = event.target as Element;
    const node = target.closest<HTMLElement>('[data-kun-node]')?.dataset.kunNode;
    const port = target.closest<HTMLElement>('[data-kun-port]')?.dataset.kunPort as Drag['port'];
    if (!port && target.closest('button, [data-kun-edge], .kun-flow-tools')) return;
    const start = point(event);
    const multi = event.shiftKey || event.metaKey || event.ctrlKey;
    let items = multi ? selection.nodeIds : [];
    let mode: Drag['mode'] = 'select';
    if (space.current || event.button === 1 || props.readOnly && !multi) mode = 'pan';
    else if (port && node) {
      mode = 'wire';
      items = [node];
    } else if (node) {
      mode = 'move';
      items = multi ? selection.nodeIds.includes(node) ? selection.nodeIds.filter(id => id !== node) : [...selection.nodeIds, node] :
        selection.nodeIds.includes(node) ? selection.nodeIds : [node];
      onSelection({ nodeIds: items, edgeId: null });
      if (!items.includes(node)) return;
    } else if (!multi) mode = 'pan';
    event.currentTarget.focus({ preventScroll: true });
    // Chromium targets click/dblclick at the capture owner, including a stationary click.
    (target.closest('[data-kun-node]') ?? event.currentTarget).setPointerCapture(event.pointerId);
    updateDrag({ id: event.pointerId, mode, start, current: start, active: false, items, camera, port });
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const previous = currentDrag.current;
    if (!previous || previous.id !== event.pointerId) return;
    const current = point(event);
    if (!previous.active && Math.hypot(current.x - previous.start.x, current.y - previous.start.y) < 4) return;
    updateDrag({ ...previous, current, active: true });
    if (previous.mode === 'pan') {
      manualCamera.current = true;
      setCamera({ ...previous.camera, x: previous.camera.x + current.x - previous.start.x, y: previous.camera.y + current.y - previous.start.y });
    }
  }

  function connect(from: string, to: string) {
    const existing = graph.edges.find(edge => edge.from === from && edge.to === to);
    if (existing) {
      props.onEditEdge(existing.id);
      return;
    }
    onChange({ ...graph, edges: [...graph.edges, newWorkflowEdge(crypto.randomUUID(), from, to)] });
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    const value = currentDrag.current;
    if (!value || value.id !== event.pointerId) return;
    lastDrag.current = value.active;
    updateDrag(undefined);
    if (event.type === 'pointercancel') return;
    if (value.mode === 'pan' && !value.active) {
      onSelection({ nodeIds: [], edgeId: null });
    } else if (value.mode === 'select') {
      onSelection({ nodeIds: value.active ? selectedByBox(graph, value) : value.items, edgeId: null });
    } else if (value.active && value.mode === 'move') {
      onChange({ ...graph, nodes: graph.nodes.map(node => value.items.includes(node.id) ? moved(node, value) : node) });
    } else if (value.active && value.mode === 'wire' && value.port) {
      const hovered = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-kun-node]')?.dataset.kunNode;
      const id = value.items[0]!;
      if (hovered === id) return;
      if (hovered) {
        if (value.port === 'out') connect(id, hovered);
        else connect(hovered, id);
      }
    }
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const node = graph.nodes.find(node => node.id === target.dataset.kunNode);
    if (event.code === 'Space' && !target.matches('button')) {
      event.preventDefault();
      if (node) {
        const ids = selection.nodeIds;
        const multi = event.shiftKey || event.metaKey || event.ctrlKey;
        onSelection({ nodeIds: multi ? ids.includes(node.id) ? ids.filter(id => id !== node.id) : [...ids, node.id] : [node.id], edgeId: null });
      } else space.current = true;
    }
    const command = event.ctrlKey || event.metaKey;
    if (command && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey && props.canRedo) props.onRedo();
      else if (!event.shiftKey && props.canUndo) props.onUndo();
    }
    if (command && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      onSelection({ nodeIds: graph.nodes.map(node => node.id), edgeId: null });
    }
    if (event.key === 'Escape') onSelection({ nodeIds: [], edgeId: null });
    if ((event.key === 'Delete' || event.key === 'Backspace') && (selection.nodeIds.length || selection.edgeId)) {
      event.preventDefault();
      props.onDelete();
    }
    if (event.key === 'Enter' && node) props.onEditNode(node);
  }

  const position = (node: WorkflowNode) => drag?.mode === 'move' && drag.active && drag.items.includes(node.id) ? moved(node, drag) : node;
  const selected = drag?.mode === 'select' && drag.active ? selectedByBox(graph, drag) : selection.nodeIds;
  const wireNode = drag?.mode === 'wire' && drag.active ? graph.nodes.find(node => node.id === drag.items[0]) : null;
  const nodeSelected = graph.nodes.find(node => node.id === selected[0]);
  const box = drag?.active && drag.mode === 'select' ? rectangle(drag.start, drag.current) : null;

  return <div ref={element} className={`kun-flow-board${drag?.mode === 'pan' && drag.active ? ' kun-flow-hand' : ''}`} role="region" aria-label={t('工作流画布')} tabIndex={0}
    style={{ backgroundPosition: `${camera.x}px ${camera.y}px`, backgroundSize: `${20 * camera.scale}px ${20 * camera.scale}px` }}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}
    onKeyDown={keyDown} onKeyUp={event => { if (event.code === 'Space') space.current = false }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) space.current = false }}
    onDragOver={event => {
      if (event.dataTransfer.types.some(type => ['application/x-dsh-session', 'text/session-id', 'application/x-kun-session', 'application/x-kun-workflow'].includes(type))) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }
    }}
    onDrop={event => {
      if (props.readOnly) return;
      const workflowId=event.dataTransfer.getData('application/x-kun-workflow');
      if(workflowId && props.onDropWorkflow){
        event.preventDefault();event.stopPropagation();
        props.onDropWorkflow(workflowId,dropPoint(event));
        return;
      }
      const id = event.dataTransfer.getData('application/x-dsh-session') || event.dataTransfer.getData('application/x-kun-session') || event.dataTransfer.getData('text/session-id');
      const session = props.sessions.find(item => item.id === id);
      if (!session) return;
      event.preventDefault();
      event.stopPropagation();
      props.onAdd(dropPoint(event),session);
    }}
    onDoubleClick={event => {
      const target = event.target as HTMLElement;
      if (lastDrag.current || target.closest('button, [data-kun-edge], .kun-flow-tools')) return;
      const found = graph.nodes.find(node => node.id === target.closest<HTMLElement>('[data-kun-node]')?.dataset.kunNode);
      if (found) props.onEditNode(found);
    }}>
    <div className="kun-flow-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}>
      <svg className="kun-flow-wires" aria-label={t('任务连线')} width="1" height="1">
        {graph.edges.map(edge => {
          const from = graph.nodes.find(node => node.id === edge.from);
          const to = graph.nodes.find(node => node.id === edge.to);
          if (!from || !to) return null;
          const a = portPoint(position(from), 'out');
          const b = portPoint(position(to), 'in');
          const d = path(a, b);
          return <g key={edge.id} role="button" tabIndex={0} data-kun-edge={edge.id}
            aria-label={`${from.title} → ${to.title} · ${conditionText[edge.condition]}`}
            className={selection.edgeId === edge.id ? 'kun-flow-edge-active' : undefined} data-wire-kind={edge.condition === 'failure' ? 'failure' : 'normal'}
            onClick={() => props.onEditEdge(edge.id)} onKeyDown={event => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              props.onEditEdge(edge.id);
            }}>
            <path className="kun-flow-wire" d={d} />
            <path className="kun-flow-arrow" d={`M${b.x - 15} ${b.y - 4} l6 4 -6 4`} />
            <path className="kun-flow-wire-hit" d={d} />
            <text className="kun-flow-wire-label" x={(a.x+b.x)/2} y={labelHeight(a,b)-8} textAnchor="middle">{wireLabels[edge.condition]}</text>
          </g>;
        })}
        {graph.nodes.flatMap(node => {
          const repair = node.rework && graph.nodes.find(other => other.id === node.rework?.repairNodeId);
          if (!repair) return [];
          return ([[node, repair, t('失败后修复'), -11], [repair, node, t('修复后复测'), 11]] as const).map(([from, to, label, offset]) => {
            const a = portPoint(position(from),'out');
            const b = portPoint(position(to),'in');
            const dy=offset;
            a.y+=dy; b.y+=dy;
            const d=path(a,b);
            return <g key={node.id+offset} role="button" tabIndex={0} data-wire-kind="rework" data-kun-edge={'rework:'+node.id} aria-label={String(label)}
              onClick={() => props.onEditEdge('rework:'+node.id)} onKeyDown={event => {
                if(event.key!=='Enter' && event.key!==' ')return;
                event.preventDefault(); event.stopPropagation(); props.onEditEdge('rework:'+node.id);
              }}>
              <path className="kun-flow-wire" d={d} />
              <path className="kun-flow-arrow" d={`M${b.x-15} ${b.y-4} l6 4 -6 4`} />
              <path className="kun-flow-wire-hit" d={d} />
              <text className="kun-flow-wire-label" x={(a.x+b.x)/2} y={labelHeight(a,b)-5} textAnchor="middle">{label}</text>
            </g>;
          });
        })}
        {wireNode && drag && <path className="kun-flow-tether" d={drag.port === 'out'
          ? path(portPoint(wireNode, 'out'), local(drag.current, camera)) : path(local(drag.current, camera), portPoint(wireNode, 'in'))} />}
      </svg>
      {graph.nodes.map(node => {
        const attempt = latestAttempt(run, node.id);
        const assigned = node.target.kind === 'existing' ? node.target.sessionId : undefined;
        const sessionId = attempt?.sessionId ?? assigned;
        const session = props.sessions.find(item => item.id === sessionId && item.workspaceId === node.workspaceId);
        const workspace = props.workspaces.find(item => item.id === node.workspaceId)?.name;
        const child = node.target.kind === 'subflow' ? node.target.workflow : undefined;
        const state = attempt?.status;
        const reason = run && !attempt ? readyDependencies(graph, node.id, run, t).reason : undefined;
        return <div key={node.id} role="group" aria-label={node.title} tabIndex={0} data-kun-node={node.id} data-status={state}
          className={`kun-flow-node${selected.includes(node.id) ? ' kun-flow-selected' : ''}`}
          style={{ left: position(node).x, top: position(node).y, width, height }}>
          <div className="kun-flow-node-head">
            <span className="kun-flow-status" title={attempt?.needsRetest??reason}>{attempt?.needsRetest ? t('当前版本待复验') : attempt?.waitingUpdate ? t('等待新依据') : !node.prompt.trim() && node.target.kind!=='subflow' ? t('待补任务要求') : state ? statusText[state] : skipped?.has(node.id) ? t('未触发') : isRepairNode(graph, node.id) ? t('自动返工') : reason ? t('等待上游') : t('待派发')}</span>
            {node.delivery && <span className="kun-flow-delivery">{t('交付')}</span>}
            <button type="button" title={t('任务详情')} aria-label={t('编辑 {0}', node.title)} onClick={() => props.onEditNode(node)}>···</button>
          </div>
          {child || sessionId
            ? <button type="button" className="kun-flow-title" title={node.title} onClick={() => child ? props.onOpenSubflow(child.id) : props.onOpenSession(sessionId!)}>{node.title}</button>
            : <span className="kun-flow-title" title={node.title}>{node.title}</span>}
          <span className="kun-flow-node-dest" title={session ? [workspace,recipientLabel(session,props.sessions)].join(' / ') : workspace}>{child ? t('子工作流 · {0}', child.name) : (session && recipientLabel(session,props.sessions)) ?? (node.target.kind === 'new' ? t('新建会话') : workspace ?? t('由 Kun 选择'))}</span>
          {attempt && staleWorkflowHandoffs(run, attempt).length > 0 && <span className="kun-flow-stale" title={t('已留存本次执行采用的上游结果')}>{t('依赖旧结果')}</span>}
          <button type="button" data-kun-port="in" title={t('拖动输入端口')} aria-label={t('{0} 输入端口', node.title)} />
          <button type="button" data-kun-port="out" title={t('拖动输出端口')} aria-label={t('{0} 输出端口', node.title)} />
        </div>;
      })}
    </div>
    {!graph.nodes.length && <div className="kun-flow-empty">
      <span>{t('拖入会话，或在聊天中描述工作流')}</span>
    </div>}
    {!props.readOnly && <div className="kun-flow-tools kun-flow-tools-start">
      <button type="button" title={t('撤销画布编辑')} aria-label={t('撤销画布编辑')} disabled={!props.canUndo} onClick={props.onUndo}>↶</button>
      <button type="button" title={t('重做画布编辑')} aria-label={t('重做画布编辑')} disabled={!props.canRedo} onClick={props.onRedo}>↷</button>
      <button type="button" title={t('自动整理布局')} onClick={() => onChange(arrangeWorkflow(graph))}>{t('整理布局')}</button>
    </div>}
    {!props.readOnly && (selected.length > 0 || selection.edgeId) && <div className="kun-flow-tools kun-flow-tools-selected">
      <span>{selection.edgeId ? t('已选连线') : selected.length > 1 ? t('已选 {0} 项', selected.length) : nodeSelected?.title}</span>
      {selection.edgeId && <button type="button" onClick={() => props.onEditEdge(selection.edgeId!)}>{t('设置')}</button>}
      {selected.length === 1 && nodeSelected && <button type="button" onClick={() => props.onEditNode(nodeSelected)}>{t('编辑')}</button>}
      {selected.length === 2 && <button type="button" onClick={() => connect(selected[0]!, selected[1]!)}>{t('连线')}</button>}
      <button type="button" onClick={props.onDelete}>{t('移除')}</button>
      <button type="button" title={t('取消选择')} aria-label={t('取消选择')} onClick={() => onSelection({ nodeIds: [], edgeId: null })}>×</button>
    </div>}
    <div className="kun-flow-tools kun-flow-tools-zoom">
      <button type="button" aria-label={t('缩小')} onClick={() => zoom(camera.scale / 1.16)}>−</button>
      <button type="button" title={t('恢复 100%')} onClick={() => zoom(1)}>{Math.round(camera.scale * 100)}%</button>
      <button type="button" aria-label={t('放大')} onClick={() => zoom(camera.scale * 1.16)}>＋</button>
      <button type="button" onClick={fit}>{t('适应画布')}</button>
    </div>
    {box && <div className="kun-flow-box" style={{ left: box.x, top: box.y, width: box.width, height: box.height }} />}
  </div>;
}

function rectangle(start: Point, end: Point) {
  return {
    x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y),
  };
}

function selectedByBox(graph: WorkflowDefinition, drag: Drag) {
  const box = rectangle(local(drag.start, drag.camera), local(drag.current, drag.camera));
  const ids = graph.nodes.filter(node => node.x < box.x + box.width && node.x + width > box.x && node.y < box.y + box.height && node.y + height > box.y).map(node => node.id);
  return [...new Set([...drag.items, ...ids])];
}

function moved(node: WorkflowNode, drag: Drag): WorkflowNode {
  return {
    ...node,
    x: Math.round(node.x + (drag.current.x - drag.start.x) / drag.camera.scale),
    y: Math.round(node.y + (drag.current.y - drag.start.y) / drag.camera.scale),
  };
}
