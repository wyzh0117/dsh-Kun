// Synthetic route identities for the offline evidence tests. No network access.
export const route = { provider: 'fixture-a', model: 'fixture-chat' }
export const muse = { provider: 'fixture-b', model: 'fixture-responses' }

// Record native failures even when a PTC program fails before making a
// nested tool call. Never copy the program, error text or approval body.
export function toolFacts({seq,type:source,data}) {
  if (source==='approval/asked') return [{seq,source,id:data.id,name:data.toolName,callId:data.callId}]
  if (source==='approval/decided') return [{seq,source,id:data.id,outcome:data.outcome}]
  if (source==='tool/result' && (data.error || data.message?.isError))
    return [{seq,source,error:true,name:data.error?.name==='CodeRunFailedError'?'CodeRunFailedError':'other'}]
  if (source!=='tool/ptc-dispatch' && source!=='tool/call') return []
  const row={seq,source,name:data.name,error:data.isError}
  if (source==='tool/ptc-dispatch') {
    const a=data.arguments
    // Distinguish use of a documented interface from inspection of the
    // installed bundle. Keep only the fact, never paths or search text.
    if (data.name==='kun_tasks' && ['list','inspect','updates','start','pause','resume','retry','stop','assign'].includes(a?.action))
      row.action=a.action
    if (['kun_sessions','kun_tasks'].includes(data.name))
      row.scope=['taskId','workspaceId','sessionId','runId','workflowId','query','nodeId','attemptId','diagnostics']
        .filter(field=>a?.[field]!=null)
    if (data.name==='kun_dispatch') Object.assign(row,{
      selection:typeof a?.selection==='string' && !!a.selection.trim(),
      hasGoal:typeof a?.goal==='string' && !!a.goal.trim(),
      continues:typeof a?.continueTaskId==='string' && !!a.continueTaskId.trim(),
    })
    if (data.name==='kun_tasks' && a?.action==='list') row.directory=true
    if (data.name==='skill' && a?.name==='dsh-doc') row.hostDocumentation=true
    const path=data.name==='read'?a?.file_path:data.name==='grep'||data.name==='glob'?a?.path:undefined
    if (data.name==='read' && typeof path==='string') {
      const file=path.split(/[/\\]/).at(-1)
      if (['orders.csv','costs.md','settlement.md','stock.csv','restock.md','requirements.md',
        'fee.cjs','policy.md','verify.cjs','bill.csv','ledger.csv','east.csv','west.csv'].includes(file)) row.fixture=file
    }
    if (typeof path==='string' && /(?:^|[/\\])node_modules[/\\]dsh-kun[/\\]lib[/\\](?:index|client)\.js$/.test(path))
      row.installedBundle=true
    if (data.name==='kun_tasks' && Number.isSafeInteger(a?.waitMs)) row.waitMs=a.waitMs
    if (data.name==='kun_author_workflow') Object.assign(row,{
      nodes:Array.isArray(a?.nodes)?a.nodes.length:undefined,
      edges:Array.isArray(a?.edges)?a.edges.length:undefined,
      start:a?.start===true,
    })
  }
  return [row]
}

// A declaration, a UI selection, a usage claim, and an HTTP success on their
// own do not prove the route. Match the DSH call and the actual serialized
// transport request under the same measured session and response.
export function wireMatches(r) {
  const api=r.model===muse.model?'responses':r.model===route.model?'chat/completions':undefined
  return !!(api && r.api===api && r.headerEvents>0 && r.groupHash && r.transport?.length &&
    r.transport.every(t=>t.api===api && t.sessionHash===r.groupHash && t.chunks===1 &&
      !t.incomplete && t.model===r.model && t.effort===r.effort) &&
    r.transport.some(t=>t.status===200))
}
