import { t as tr, localeTag, uiMessage } from './i18n.js'
import { useEffect, useRef, useState } from 'react'
import type { AutomationListing, AutomationPreview, Snapshot } from '../shared/protocol.js'
import { scheduleVisible, previewVisible } from '../shared/protocol.js'
import { allWorkflowGraphs, graphProjects } from '../workflow/model.js'
import { call } from './api.js'
import { Dialog, errorText } from './panel.js'
import { projectName, sessionLabel } from './session-label.js'
import { automationNotice } from './notices.js'
import './automation.css'

const query = <T,>(request: object, signal?: AbortSignal) => call<T>('automation', { request }, signal)
const edgeLabel: Record<string, string> = {
  success: '通过后', finish: '结束后', any: '任一通过', custom: '确认后', failure: '失败后',
}
const transferLabel: Record<string, string> = {
  reply: '原始回复', files: '文件', changes: '变更', sources: '引用资料',
}
const stages = {
  draft:'已生成草稿', started:'已启动流程', skipped:'已跳过', waiting:'等待业务输入', blocked:'未启动，待核对',
  completed:'业务已完成', stopped:'已停止', partial:'本期部分受阻', obstructed:'本期全部受阻',
}

function previewModel({ model, modelDisplay }: AutomationPreview['nodes'][number]) {
  if (!modelDisplay || localeTag()==='zh-CN') return model
  if (modelDisplay.kind==='inherit') return modelDisplay.preset === undefined
    ? tr('宿主默认预设 · 首跑时继承') : modelDisplay.preset+' · '+tr('首跑时继承')
  const routes=modelDisplay.routes.map(({title,model,excluded}) =>
    title+' · '+(model ?? tr('会话当前模型'))+(excluded ? tr('（不符合指定要求）') : '')).join('; ')
  return modelDisplay.constraint ? tr('指定 {0}。{1}',modelDisplay.constraint,routes) : routes
}

export function AutomationDialog({ state, close, workflowId }: { state: Snapshot; close: () => void; workflowId?: string }) {
  const [listing, setListing] = useState<AutomationListing>()
  const [scheduleId, setScheduleId] = useState('')
  const [sourceId, setSourceId] = useState(workflowId ?? '')
  const [create, setCreate] = useState(!!workflowId)
  const [title, setTitle] = useState(state.flows.workflows.find(w=>w.id===workflowId)?.name ?? '')
  const [sessionId, setSessionId] = useState(state.active)
  const [repeat, setRepeat] = useState(false)
  const [minutes, setMinutes] = useState('60')
  const [localTime, setLocalTime] = useState('')
  const [candidates, setCandidates] = useState<Record<string, string[]>>({})
  const [run, setRun] = useState(false)
  const [parallel, setParallel] = useState(false)
  const [input, setInput] = useState('')
  const [crossProject, setCrossProject] = useState(false)
  const [reviewed, setPreview] = useState<AutomationPreview>()
  const preview=reviewed && previewVisible(reviewed,state) ? reviewed : undefined
  const [status, setStatus] = useState<string | {stage: keyof typeof stages}>('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const locked = busy || !!preview

  useEffect(() => {
    const controller = new AbortController()
    query<AutomationListing>({ action: 'list' }, controller.signal).then(setListing, reason => {
      if (!controller.signal.aborted) setError(errorText(reason))
    })
    return () => controller.abort()
  }, [])

  async function action(operation: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setStatus('')
    try { await operation() }
    catch (reason) { setError(errorText(reason)) }
    finally { running.current = false; setBusy(false) }
  }
  const refresh = async () => setListing(await query<AutomationListing>({ action: 'list' }))
  useEffect(()=>{
    if (reviewed && !preview) {
      setPreview(undefined)
      setError('原生计划、工作流或接收者已变化，请刷新并重新核对。')
    }
  },[reviewed,preview])
  const schedules = listing?.schedules.filter(item=>scheduleVisible(item,state,state.active)) ?? []
  const bindings = state.automation?.bindings ?? listing?.bindings ?? []
  const schedule = schedules.find(item => item.id === scheduleId && item.status === 'active')
  const sources = [
    ...state.flows.workflows.map(flow=>({ id: flow.id, flow, name: flow.name, source: { workflowId: flow.id } })),
    ...state.flows.templates.flatMap(t=>{
      const flow=t.versions.at(-1)?.workflow
      return flow ? [{ id: 'template:'+t.id, flow, name: t.name+tr('（旧模板）'), source: { templateId: t.id } }] : []
    }),
  ]
  const source=sources.find(item=>item.id===sourceId)
  const leaves = source ? allWorkflowGraphs(source.flow).flatMap(graph=>graph.nodes.filter(node=>node.target.kind!=='subflow')
    .map(node=>({...node,workspaceId:node.workspaceId??graph.workspaceId??source.flow.workspaceId}))) : []
  const auto = leaves.filter(node=>node.target.kind==='auto' && !node.agentPreset)
  const projects=source ? graphProjects(source.flow) : new Set<string>()
  for (const node of leaves) for (const material of node.materials??[]) {
    const project='workspaceId' in material ? material.workspaceId : state.tasks.find(t=>t.id===material.taskId)?.workspaceId
    if (project) projects.add(project)
  }
  const nativeProject=create ? state.sessions.find(s=>s.id===sessionId)?.workspaceId : schedule?.workspaceId
  if (nativeProject) projects.add(nativeProject)
  const selectSource = (id:string) => {
    setSourceId(id)
    setCandidates({})
    setInput('')
    setParallel(false)
    setCrossProject(false)
  }
  const review = () => action(async () => {
    if (!source) return
    setPreview(await query<AutomationPreview>({ action:'preview', ...source.source, candidates, parallel, crossProject,
      mode:run?'run':'draft', inputNodeId:!create && run ? input : undefined,
      ...create ? { create:{ title, sessionId, ...repeat ? {minutes} : {at:new Date(localTime).toISOString()} } } : { scheduleId },
    }))
  })

  return <Dialog title={tr('自动化任务')} close={close}>
    <div className="kun-automation">
      {!listing && !error && <p role="status">{tr('正在读取原生自动化…')}</p>}
      {listing && !listing.available && <p>{tr('当前宿主未启用原生自动化。')}</p>}
      {listing?.available && <section aria-label={tr('设置原生自动化')}>
        <label className="kun-automation-checkbox">
          <input type="checkbox" checked={create} disabled={locked} onChange={e=>setCreate(e.target.checked)}/>{tr('新建原生计划')}
        </label>
        <div className="kun-automation-select">
          {!create && <label>{tr('原生自动化')}
            <select aria-label={tr('原生自动化')} value={schedule?.id??''} disabled={locked} onChange={e=>setScheduleId(e.target.value)}>
              <option value="">{tr('选择已存在的原生任务')}</option>
              {schedules.filter(item=>item.status==='active').map(item=>{
                const target=state.sessions.find(row=>row.id===item.sessionId)
                return <option key={item.id} value={item.id}>{item.title} · {target?sessionLabel(state,target):tr(item.target)}</option>
              })}
            </select>
          </label>}
          <label>{tr('绑定工作流')}
            <select aria-label={tr('绑定工作流')} value={source?.id??''} disabled={locked} onChange={e=>selectSource(e.target.value)}>
              <option value="">{tr('选择工作流')}</option>
              {sources.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          {create && <>
            <label>{tr('计划名称')}<input value={title} maxLength={120} disabled={locked} onChange={e=>setTitle(e.target.value)}/></label>
            <label>{tr('原生提醒会话')}<select disabled={locked} value={sessionId} onChange={e=>setSessionId(e.target.value)}>
              <option value={state.active}>{tr('当前 Kun 对话')}</option>
              {state.sessions.map(s=><option key={s.id} value={s.id}>{sessionLabel(state,s)}</option>)}
            </select></label>
            <label>{tr('触发方式')}<select disabled={locked} value={repeat?'every':'at'} onChange={e=>setRepeat(e.target.value==='every')}>
              <option value="at">{tr('指定时间一次')}</option><option value="every">{tr('固定间隔')}</option>
            </select></label>
            {repeat ? <label>{tr('每隔多少分钟')}<input type="number" min={1} step={1} value={minutes} disabled={locked} onChange={e=>setMinutes(e.target.value)}/></label> :
              <label>{tr('触发时间（设备本地）')}<input type="datetime-local" value={localTime} disabled={locked} onChange={e=>setLocalTime(e.target.value)}/></label>}
          </>}
          {!create && run && <label>{tr('原生提醒的业务结果')}
            <select value={input} disabled={locked} onChange={e=>setInput(e.target.value)}>
              <option value="">{tr('仅触发，不等回复')}</option>
              {leaves.map(node=><option key={node.id} value={node.id}>{tr('等待回复并交给 {0}', node.title)}</option>)}
            </select>
          </label>}
        </div>
        {!!auto.length && !preview && <fieldset disabled={busy}>
          <legend>{tr('限定候选会话')}</legend>
          {run && <p>{tr('沿用各自获准配置。先按指定模型和档位筛选，再优先选空闲会话。没有匹配者时该任务受阻。')}</p>}
          {auto.map(node=><details key={node.id}>
            <summary>{node.title} · {candidates[node.id]?.length ? tr('已选 {0} 个候选', candidates[node.id].length) : tr('默认每期新建')}</summary>
            {state.sessions.filter(s=>s.workspaceId===(node.workspaceId??source?.flow.workspaceId)).map(s=><label key={s.id} className="kun-automation-checkbox">
              <input type="checkbox" checked={candidates[node.id]?.includes(s.id)??false} onChange={e=>{
                const ids=candidates[node.id]??[]
                setCandidates({...candidates,[node.id]:e.target.checked ? [...ids,s.id] : ids.filter(id=>id!==s.id)})
              }}/>{sessionLabel(state,s)}
            </label>)}
          </details>)}
        </fieldset>}
        <label className="kun-automation-checkbox">
          <input type="checkbox" checked={run} disabled={locked} onChange={e=>setRun(e.target.checked)}/>
          {tr('新回执自动运行已核对的工作流（否则只建草稿）')}
        </label>
        {run && <label className="kun-automation-checkbox">
          <input type="checkbox" checked={parallel} disabled={locked} onChange={e=>setParallel(e.target.checked)}/>{tr('上期仍在运行时，允许各期独立并行')}
        </label>}
        {projects.size>1 && <label className="kun-automation-checkbox">
          <input type="checkbox" checked={crossProject} disabled={locked} onChange={e=>setCrossProject(e.target.checked)}/>
          {tr('确认跨项目范围 ·')} {[...projects].map(id=>projectName(state,id)).join(tr('、'))}
        </label>}
        {!preview && <div className="kun-row">
          <button className="kun-btn" type="button" disabled={busy || !source || (create ? !title.trim() || !repeat && !localTime : !schedule)}
            onClick={()=>void review()}>{tr('核对授权')}</button>
          <button className="kun-btn" type="button" disabled={busy} onClick={()=>void action(refresh)}>{tr('刷新原生任务')}</button>
        </div>}
      </section>}
      {preview && <section className="kun-automation-review" aria-label={tr('核对自动化授权')}>
        <h3>{preview.schedule.title}</h3>
        <p>{preview.schedule.rule.split(' · ').map((part,i)=>i===0 ? uiMessage(part) : part).join(' · ')} {tr('· 原生接收者')} {preview.schedule.workspaceId ? preview.schedule.target : tr(preview.schedule.target)}</p>
        <p>{preview.schedule.nextAt ? tr('下一次 ')+new Date(preview.schedule.nextAt).toLocaleString(localeTag()) : tr('从创建计划时开始计时')} {tr('· 只处理原生回执')}</p>
        {preview.nativePrompt && <details open><summary>{tr('原生提醒内容')}</summary><p>{preview.created ? tr(preview.nativePrompt) : preview.nativePrompt}</p></details>}
        <p>{preview.projects?.map(id=>projectName(state,id)).join(tr('、'))} / {preview.template} {tr('· 固定 v')}{preview.version}</p>
        <p>{preview.mode==='draft' ? tr('只创建草稿，不投递工作流任务。') :
          tr('自动运行已授权的工作流，标明的已有会话将跨期复用。')+(preview.parallel?tr('允许独立并行。'):tr('上期未结束时跳过本期。'))}</p>
        <p>{tr('DSH 原生提醒可能唤醒模型。Kun 核对回执不调用模型，实际执行另计。')}</p>
        <ul className="kun-automation-steps">{preview.nodes.map((node,i)=><li key={i}>
          <details open>
            <summary>{node.title} → {node.targetIsLabel && node.target ? tr(node.target) : node.target}{node.input && tr(' · 等待并接收原生回复')}</summary>
            <p>{[node.project,node.permission,previewModel(node)].filter(Boolean).join(' · ')}</p>
            <p>{node.prompt}</p>
            {node.testCommand && <p>{tr('核验命令')} <code>{node.testCommand}</code></p>}
            {!!node.materials?.length && <p>{tr('固定材料 ·')} {(node.materialLabels?.map(({key,value})=>tr(key,value)) ?? node.materials).join(tr('、'))}</p>}
          </details>
        </li>)}</ul>
        {!!preview.edges.length && <ul className="kun-automation-edges" aria-label={tr('依赖与转交')}>{preview.edges.map((edge,index)=><li key={index}>
          {edge.from} → {edge.to} · {tr(edgeLabel[edge.condition]??edge.condition)}
          {edge.rule && ' · '+edge.rule}
          {edge.transfer.length ? ' · '+edge.transfer.map(kind=>tr(transferLabel[kind]??kind)).join(tr('、')) : ''}
        </li>)}</ul>}
        <div className="kun-row">
          <button className="kun-btn" type="button" disabled={busy} onClick={()=>setPreview(undefined)}>{tr('返回修改')}</button>
          <button className="kun-btn" type="button" disabled={busy} onClick={()=>void action(async()=>{
            setPreview(undefined)
            await query({ action:'bind', token:preview.token, confirmed:true })
            setCreate(false)
            setStatus('已绑定原生自动化。')
            await refresh()
          })}>{preview.mode==='draft'?tr('确认绑定，只生成草稿'):tr('确认授权自动运行')}</button>
        </div>
      </section>}
      {!!bindings.length && <section aria-label={tr('已有自动化绑定')}>
        <h3>{tr('已有绑定')}</h3>
        {bindings.map(binding=>{
          const task=schedules.find(item=>item.id===binding.scheduleId)
          const id=binding.workflowId??'template:'+binding.templateId
          const source=sources.find(item=>item.id===id)
          return <div className="kun-automation-binding" key={binding.scheduleId}>
            <div>
              <strong>{task?.title??tr('原生任务不可用或在其他对话')}</strong>
              <p>{projectName(state,binding.workspaceId)} / {source?.name??tr('工作流不可用')} v{binding.version} · {binding.mode==='run'?tr('自动运行'):tr('只建草稿')}</p>
              {task && <p>{task.status==='paused'?tr('已暂停'):task.status==='ended'?tr('已结束'):tr('下次计划 ')+new Date(task.nextAt).toLocaleString(localeTag())}</p>}
              {binding.blocked && <p className="kun-automation-error">{uiMessage(binding.blocked)}</p>}
            </div>
            <div className="kun-row">
              <button className="kun-btn" type="button" disabled={locked || task?.status!=='active'} onClick={()=>void action(async()=>{
                const result=await query<keyof typeof stages>({action:'run',scheduleId:binding.scheduleId})
                setStatus({stage:result})
                await refresh()
              })}>{tr('立即执行')}</button>
              <button className="kun-btn" type="button" disabled={locked || task?.status!=='active' || !source} onClick={()=>{
                selectSource(id)
                const retained: Record<string,string[]> = {}
                let lost = binding.candidatesUnavailable
                if (source) for (const graph of allWorkflowGraphs(source.flow)) for (const node of graph.nodes) {
                  if (node.target.kind!=='auto' || node.agentPreset) continue
                  const workspace = node.workspaceId ?? graph.workspaceId ?? source.flow.workspaceId
                  const ids = binding.candidates?.[node.id]
                  if (Array.isArray(ids)) {
                    retained[node.id] = ids.filter(id=>state.sessions.some(s=>s.id===id && s.workspaceId===workspace))
                    if (retained[node.id].length!==ids.length) lost=true
                  }
                }
                setCandidates(retained)
                setScheduleId(binding.scheduleId)
                setCreate(false)
                setInput(binding.inputNodeId??'')
                setParallel(!!binding.parallel)
                setRun(binding.mode==='run')
                setStatus(lost || Object.keys(retained).length !== Object.keys(binding.candidates ?? {}).length ?
                  '部分原候选会话或任务已不可用，请重新选择。未选候选的自动节点将每期新建会话。' :
                  '请核对本次绑定的执行对象、授权范围及工作流版本。')
              }}>{tr('重新核对')}</button>
              <button className="kun-btn" type="button" disabled={locked} onClick={()=>void action(async()=>{
                const {native}=await query<{native:string}>({action:'unbind', scheduleId:binding.scheduleId})
                setStatus(native==='paused'?'已解除绑定并暂停 Kun 创建的原生提醒。':
                  native==='modified'?'已解除绑定。原生提醒已修改，请在原生自动化中决定是否暂停。':
                  native==='unknown'?'已解除绑定。无法核实原生提醒状态，请在原生自动化中核对。':'已解除绑定，原生计划状态未改变。')
                await refresh()
              })}>{tr('解除绑定')}</button>
            </div>
          </div>
        })}
      </section>}
      {!!state.automation?.receipts.length && <section aria-label={tr('定时运行记录')}>
        <h3>{tr('定时运行记录')}</h3>
        {state.automation.receipts.toReversed().map(row=><div key={row.scheduleId+':'+row.messageId}>
          <strong>{row.title??tr('原生计划')} · {row.manual?tr('手动执行 · '):''}{row.scheduledAt && new Date(row.scheduledAt).toLocaleString(localeTag())}</strong>
          <p>{tr('提醒已送达 ·')} {row.outcome?tr(stages[row.outcome]):tr('历史回执')} · v{row.version}</p>
          {row.notice && <p>{automationNotice(row.notice,row.title)}</p>}
        </div>)}
      </section>}
      {error && <p className="kun-automation-error" role="alert">{uiMessage(error)}</p>}
      {status && <p role="status">{typeof status==='string' ? uiMessage(status) : tr('手动执行 · {0}',tr(stages[status.stage]))}</p>}
    </div>
  </Dialog>
}
