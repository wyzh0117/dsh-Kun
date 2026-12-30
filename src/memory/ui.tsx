import { t, uiMessage, localeTag } from '../client/i18n.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { globalScope, scopeId } from './contract.js';
import type {
  MemoryDraft, MemoryReceipt, MemoryRecord, MemoryRequest, MemoryResponse, MemoryScope, MemoryTarget, MemoryText, ModelMemorySource,
} from './contract.js';
import './memory.css';

type Workspace = { id: string; name: string };

type PanelProps = {
  request: (request: MemoryRequest) => Promise<MemoryResponse>;
  workspaces: readonly Workspace[];
  workspaceId?: string;
  initial?: { scope: MemoryScope; id?: string };
  close: () => void;
  openSource?: (source: ModelMemorySource) => void;
};

const workspaceScope = (workspaceId: string): MemoryScope => ({ kind: 'workspace', workspaceId });
const draftOf = ({ title, condition, body, scope }: MemoryDraft): MemoryDraft => ({ title, condition, body, scope });
const targetOf = ({ id, version, scope }: MemoryRecord): MemoryTarget => ({ id, version, scope });
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const scopeName = (scope: MemoryScope, workspaces: readonly Workspace[]) => (
  scope.kind === 'global' ? t('全局记忆') : workspaces.find(ws => ws.id === scope.workspaceId)?.name ?? t('项目记忆')
);
const memoryFields = [
  ['title', '记忆标题'],
  ['condition', '适用条件'],
  ['body', '记忆正文'],
] as const;

export function MemoryPanel({ request, workspaces, workspaceId, initial, close, openSource }: PanelProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const rail = useRef<HTMLDivElement>(null);
  const initialRecord = useRef(initial);
  const inFlight = useRef(false);
  const [scope, setScope] = useState(initial?.scope ?? globalScope);
  const [project, setProject] = useState(scopeId(scope) || workspaceId || '');
  const [query, setQuery] = useState('');
  const [records, setRecords] = useState<Array<Pick<MemoryRecord, 'id' | 'title' | 'condition'>>>([]);
  const [original, setOriginal] = useState<MemoryRecord>();
  const [draft, setDraft] = useState<MemoryDraft>();
  const [instruction, setInstruction] = useState('');
  const [preview, setPreview] = useState<MemoryText>();
  const [undo, setUndo] = useState<MemoryTarget>();
  const [pending, setPending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<{ text: () => string; label: string; run: () => void }>();
  const granted = (item: MemoryScope) => item.kind === 'global' || workspaces.some(ws => ws.id === item.workspaceId);
  const active = granted(scope);
  // Mask drafts in place when either end of a pending move loses access.
  // Keep local edits for recovery. Never restore an older server preview.
  const hidden = [scope, original?.scope, draft?.scope, undo?.scope].some(item =>
    item && scopeId(item) && !granted(item));
  const generation = useRef(0);
  useLayoutEffect(() => {
    if (!hidden) return;
    generation.current++;
    setPreview(undefined);
    setRecords([]);
    setConfirmation(undefined);
    setStatus('');
    setError('');
  }, [hidden]);
  const dirty = Boolean(draft && (!original || JSON.stringify(draft) !== JSON.stringify(draftOf(original))));
  const valid = Boolean(draft?.title.trim() && draft.body.trim());
  const working = pending || Boolean(confirmation);
  const modelSource = original?.source.kind === 'model' ? original.source : original?.source.from;

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); };
  }, []);

  useEffect(() => {
    if (!active || hidden) return;
    let live = true;
    request({ action: 'list', scope, query }).then(result => {
      if (live && result.kind === 'list') setRecords(result.records);
    }).catch((reason: unknown) => {
      if (live) setError(messageOf(reason));
    });
    return () => { live = false; };
  }, [active, hidden, query, refresh, request, scope]);

  useEffect(() => {
    const location = initialRecord.current;
    if (!location?.id || hidden) return;
    let live = true;
    request({ action: 'get', scope: location.scope, id: location.id }).then(result => {
      if (!live || initialRecord.current !== location || result.kind !== 'record') return;
      initialRecord.current = undefined;
      setOriginal(result.record);
      setDraft(draftOf(result.record));
      setUndo(result.undo);
    }).catch((reason: unknown) => {
      if (live && initialRecord.current === location) setError(messageOf(reason));
    });
    return () => { live = false; };
  }, [hidden, request]);

  const perform = async (command: MemoryRequest, accept: (response: MemoryResponse) => void) => {
    if (inFlight.current || hidden) return;
    const access = generation.current;
    inFlight.current = true;
    setPending(true);
    setError('');
    setStatus('');
    try {
      const result = await request(command);
      if (access === generation.current) accept(result);
    } catch (reason) {
      if (access === generation.current) setError(messageOf(reason));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const load = (record?: MemoryRecord, undoTarget?: MemoryTarget) => {
    initialRecord.current = undefined;
    setOriginal(record);
    setDraft(record && draftOf(record));
    setInstruction('');
    setPreview(undefined);
    setUndo(undoTarget);
  };

  const switchScope = (next: MemoryScope) => {
    setScope(next);
    if (next.kind === 'workspace') setProject(next.workspaceId);
    setRecords([]);
    setQuery('');
    setError('');
    setStatus('');
    load();
    rail.current?.scrollTo({ top: 0 });
  };

  const guard = (operation: () => void) => {
    if (dirty || preview || instruction.trim()) {
      setConfirmation({ text: () => t('放弃这条记忆的未保存修改？'), label: '放弃修改', run: operation });
    } else {
      operation();
    }
  };

  const changed = (response: MemoryResponse) => {
    if (response.kind !== 'changed') return;
    const { record, receipt } = response;
    if (scopeId(scope) !== scopeId(receipt.scope)) switchScope(receipt.scope);
    load(record, receipt.action === 'undone' ? undefined : receipt);
    setRefresh(value => value + 1);
    setStatus({ created: '已保存记忆。', updated: '已更新记忆。', removed: '已移除记忆，可撤销。', undone: '已撤销记忆变更。' }[receipt.action]);
  };

  const save = () => {
    if (hidden || !draft || !dirty || !valid || preview || instruction.trim() || working) return;
    const target = original && targetOf(original);
    const currentScope = target?.scope ?? scope;
    const changingProject = currentScope.kind === 'workspace' && scopeId(currentScope) !== scopeId(draft.scope);
    const promote = changingProject && draft.scope.kind === 'global';
    const run = () => void perform({ action: 'save', draft, target, confirmGlobal: promote }, changed);
    if (promote) {
      setConfirmation({
        text: () => t('设为全局后，所有项目都可按需使用这条记忆。请先移除项目私有信息。'),
        label: '确认设为全局',
        run,
      });
    } else if (changingProject) {
      setConfirmation({
        text: () => t('转移后，{0}可按需使用这条记忆。请先移除原项目私有信息。', scopeName(draft.scope, workspaces)),
        label: '确认转移',
        run,
      });
    } else {
      run();
    }
  };

  const edit = (change: Partial<MemoryDraft>) => {
    setDraft(current => current && { ...current, ...change });
    setPreview(undefined);
  };

  const requestPreview = () => {
    if (!draft || !valid || !instruction.trim() || working) return;
    void perform({ action: 'rewrite', draft, instruction, origin: scope, target: original && targetOf(original) }, result => {
      if (result.kind !== 'preview') return;
      if (memoryFields.some(([field]) => result.text[field] !== draft[field])) setPreview(result.text);
      else setStatus('模型没有生成改动。');
    });
  };

  const handleEscape = () => {
    if (confirmation) setConfirmation(undefined);
    else if (!pending) guard(close);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  };

  return (
    <dialog
      ref={dialog}
      className="kun-memory"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      onCancel={event => { event.preventDefault(); handleEscape(); }}
      onClick={event => { if (event.target === dialog.current) handleEscape(); }}
    >
      <div className="kun-memory-shell" aria-busy={pending}>
        <header className="kun-memory-header">
          <h2 id={titleId}>{t('记忆')}</h2>
          <button type="button" aria-label={t('关闭记忆')} disabled={pending} onClick={handleEscape}>×</button>
        </header>
        <div className="kun-memory-view">
          <aside className="kun-memory-rail" aria-label={t('记忆列表')}>
            <div className="kun-memory-switch" role="group" aria-label={t('记忆范围')}>
              <button type="button" disabled={working} aria-pressed={scope.kind === 'global'}
                onClick={() => { if (scope.kind !== 'global') guard(() => switchScope(globalScope)); }}>{t('全局')}</button>
              <button type="button" disabled={working} aria-pressed={scope.kind === 'workspace'}
                onClick={() => { if (scope.kind !== 'workspace') guard(() => switchScope(workspaceScope(project))); }}>{t('项目')}</button>
            </div>
            {scope.kind === 'workspace' && <select aria-label={t('选择工作区')} disabled={working} value={active ? scope.workspaceId : ''}
              onChange={event => {
                const next = event.target.value;
                guard(() => switchScope(workspaceScope(next)));
              }}>
              <option value="">{t('选择工作区')}</option>
              {workspaces.map(ws => <option key={ws.id} value={ws.id}>{ws.name}</option>)}
            </select>}
            <input type="search" aria-label={t('搜索记忆')} placeholder={t('搜索记忆')} value={hidden ? '' : query} maxLength={4000}
              disabled={hidden || !active || working} onChange={event => setQuery(event.target.value)} />
            <div className="kun-memory-list" ref={rail}>
              {active && !hidden && !records.length && <p>{query ? t('没有匹配的记忆') : t('暂无记忆')}</p>}
              {!hidden && records.map(item => <button key={item.id} type="button" aria-current={item.id === original?.id}
                disabled={working}
                onClick={() => {
                  if (item.id === original?.id && !error) return;
                  guard(() => void perform({ action: 'get', scope, id: item.id }, result => {
                    if (result.kind === 'record') load(result.record, result.undo);
                  }));
                }}>
                <span>{item.title}</span>
                {item.condition && <small>{item.condition}</small>}
              </button>)}
            </div>
            <div className="kun-memory-actions">
              <button type="button" disabled={working || hidden || !active}
                onClick={() => guard(() => {
                  load();
                  setDraft({ scope, title: '', condition: '', body: '' });
                })}>{t('＋ 新建记忆')}</button>
              <button type="button" disabled={hidden || !undo || working}
                onClick={() => { if (undo) guard(() => void perform({ action: 'undo', target: undo }, changed)); }}>{t('撤销')}</button>
            </div>
          </aside>
          <section className="kun-memory-editor" aria-label={t('记忆文件')}>
            {hidden ? <div className="kun-memory-empty" role="status">
              {t('项目不可访问，已隐藏记忆内容。恢复访问后可继续编辑。')}
              {draft && active && (!original || granted(original.scope)) && !granted(draft.scope) &&
                <button type="button" disabled={working} onClick={() => edit({ scope: original?.scope ?? scope })}>{t('返回原范围')}</button>}
            </div> : draft ? <>
              <fieldset className="kun-memory-fields" disabled={working}>
                <div className="kun-memory-source">
                  {modelSource && openSource
                    ? <button type="button" onClick={() => guard(() => openSource(modelSource))}>
                      {original?.source.kind === 'model' ? t('查看自动记录来源') : t('查看原始来源')}
                    </button>
                    : <span>{original?.source.kind === 'model' ? t('自动记录') : t('手动编辑')}</span>}
                  {original && <span title={new Date(original.updatedAt).toLocaleString(localeTag())}>{t('版本 {0}', original.version)}</span>}
                  <select aria-label={t('记忆适用范围')} value={scopeId(draft.scope)}
                    onChange={event => edit({ scope: event.target.value ? workspaceScope(event.target.value) : globalScope })}>
                    <option value="">{t('全局')}</option>
                    {workspaces.map(ws => <option key={ws.id} value={ws.id}>{ws.name}</option>)}
                  </select>
                </div>
                <input className="kun-memory-title" aria-label={t('记忆标题')} placeholder={t('记忆标题')} maxLength={500}
                  value={draft.title} onChange={event => edit({ title: event.target.value })} />
                <label className="kun-memory-condition">{t('适用条件')}
                  <input value={draft.condition} placeholder={t('按任务相关性取用')} maxLength={5000}
                    onChange={event => edit({ condition: event.target.value })} />
                </label>
                <textarea aria-label={t('记忆正文')} placeholder={t('写下可沿用的偏好或项目约定')} spellCheck={false}
                  value={draft.body} maxLength={100_000} onChange={event => edit({ body: event.target.value })} />
              </fieldset>
              {preview && <div className="kun-memory-diff" aria-label={t('修改差异')}>
                <div className="kun-memory-diff-header">
                  <strong>{t('修改差异')}</strong>
                  <button type="button" onClick={() => setPreview(undefined)}>{t('返回修改')}</button>
                  <button type="button" onClick={() => {
                    setDraft({ ...draft, ...preview });
                    setPreview(undefined);
                    setInstruction('');
                    setStatus('已应用到草稿。');
                  }}>{t('应用到草稿')}</button>
                </div>
                {memoryFields.filter(([field]) => draft[field] !== preview[field]).map(([field, label]) => (
                  <div key={field} className="kun-memory-diff-field">
                    <b>{t(label)}</b>
                    <del aria-label={t('修改前')}>{draft[field] || t('空')}</del>
                    <ins aria-label={t('修改后')}>{preview[field] || t('空')}</ins>
                  </div>
                ))}
              </div>}
              {!preview && <form className="kun-memory-rewrite" onSubmit={event => {
                event.preventDefault();
                requestPreview();
              }}>
                <input aria-label={t('自然语言修改')} placeholder={t('描述想修改的内容')} value={instruction}
                  maxLength={4000} disabled={working} onChange={event => setInstruction(event.target.value)} />
                <button type="submit" disabled={working || !valid || !instruction.trim()}>{t('预览修改')}</button>
              </form>}
              <footer className="kun-memory-actions">
                {original && <button type="button" disabled={working} onClick={() => setConfirmation({
                  text: () => t('移除这条记忆？'),
                  label: '移除',
                  run: () => void perform({ action: 'remove', target: targetOf(original) }, changed),
                })}>{t('移除')}</button>}
                <span>{dirty ? t('未保存') : ''}</span>
                {(dirty || preview || instruction) && <button type="button" disabled={working}
                  onClick={() => load(original, undo)}>{t('取消修改')}</button>}
                <button type="button" className="kun-memory-primary" disabled={working || !dirty || !valid || Boolean(preview || instruction.trim())}
                  onClick={save}>{t('保存')}</button>
              </footer>
            </> : <p className="kun-memory-empty">{active ? t('选取一条记忆') : t('选择工作区查看项目记忆')}</p>}
          </section>
        </div>
        {confirmation && <div className="kun-memory-confirm" role="group" aria-label={t('确认记忆操作')}>
          <span>{confirmation.text()}</span>
          <button type="button" autoFocus onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
          <button type="button" className="kun-memory-primary" onClick={() => {
            setConfirmation(undefined);
            confirmation.run();
          }}>{t(confirmation.label)}</button>
        </div>}
        {error && <p className="kun-memory-error" role="alert">{uiMessage(error)}</p>}
        {status && <p className="kun-memory-status" role="status">{t(status)}</p>}
      </div>
    </dialog>
  );
}

type NoticeProps = {
  receipt: MemoryReceipt;
  open: (receipt: MemoryReceipt) => void;
  undo: (receipt: MemoryReceipt) => Promise<unknown>;
  workspaces?: readonly Workspace[];
};

export function MemoryNotice({ receipt, open, undo, workspaces = [] }: NoticeProps) {
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [undone, setUndone] = useState(false);
  const [error, setError] = useState('');
  if (undone) return <span className="kun-memory-notice" role="status">{t('已撤销记忆变更')}</span>;
  const scope = receipt.scope;
  const project = scope.kind === 'workspace' && workspaces.find(ws => ws.id === scope.workspaceId);
  const destination = project ? t('{0} 的项目记忆', project.name) : scopeName(scope, workspaces);
  return <span className="kun-memory-notice">
    <button type="button" onClick={() => open(receipt)}>{receipt.action === 'updated' ? t('已更新{0}', destination) : t('已记入{0}', destination)}</button>
    <button type="button" disabled={pending} onClick={async () => {
      if (busy.current) return;
      busy.current = true;
      setPending(true);
      setError('');
      try {
        await undo(receipt);
        setUndone(true);
      } catch (reason) {
        setError(messageOf(reason));
      } finally {
        setPending(false);
        busy.current = false;
      }
    }}>{t('撤销')}</button>
    {error && <small role="alert">{uiMessage(error)}</small>}
  </span>;
}
