import assert from 'node:assert/strict'

// This is the contract of the second C18 exercise, never a runtime policy.
// A requiredFiles entry is a verified output of that node. An incoming files
// edge carries the preceding node's output. Keep those two meanings separate.
// In this fixture the only possible file inputs are the page and the
// requirements. Neither contains the tester's observations. Distinguish
// asking to use those observations from merely waiting for the test.
function needsTestReply(prompt,test){
  // C is the named recipient of this exercise. Other names come from the
  // submitted graph. Compare them literally: titles are not regex patterns.
  const compact=s=>s.normalize('NFKC').replace(/[\s`*「」“”【】]/gu,'')
  const title=compact(test.title??'')
  const names=[title,title.split(':')[0],test.id,test.target.sessionId,
    'C','C测试','测试','测试节点','测试方','测试会话','测试人员','测试者'].filter(Boolean)
  const request=/(?:根据|依照|依据|基于|结合|参考|使用|核对|读取|查看|接收|引用|审查|复核|审阅|分析|依赖|材料为|及|和|与|、)(?:来自|上游|前序|交接的|原始|完整|会话|节点|由|@)*/gu
  const reply=/^(?:会话|节点)?(?:提供|返回|转交|提交|给出)?的?(?:原始|完整)?(?:测试)?(?:回复|答复|原答)/u
  return prompt.split(/[，,。；;！!？?\n]|但(?:是)?/u).some(part=>{
    const clause=compact(part)
    if(/请勿|禁止|无需|不必|不需要|不要|不得|不依赖|不使用|不参考|不结合|不用|不读取|不接收|不引用|不要求|自行重测|自行测试/u.test(clause)) return false
    for(const verb of clause.matchAll(request)){
      const source=clause.slice(verb.index+verb[0].length)
      if(names.some(n=>source.startsWith(n) && reply.test(source.slice(n.length)))) return true
    }
    return /(?:上游测试|C的?测试|测试节点|测试会话|测试方)(?:会话|节点)?(?:提供|返回|转交)?的?(?:原始|完整)?(?:回复|答复|原答)/u.test(clause) ||
      /(?:结合|根据|依据|参考|使用|核对|读取|接收|引用|审查|复核|审阅|分析|依赖)(?:来自)?(?:上游|前序|交接|C|测试节点|测试会话)*(?:提供|返回|给出|转交|交接)?的?(?:测试|运行|执行)(?:结果|结论|输出|日志|反馈|报告)/iu.test(clause) ||
      /(?:审查|审阅|核对).*(?:及|和|与|、)(?:上游)?测试(?:结果|结论|输出)/u.test(clause)
  })
}

// A local review may inspect the project after C succeeds. A direct copy
// from a producer is justified only by a named input to the review.
// Distinguish “review X” from “review the received X”, which needs an edge.
function reviewFileUse(prompt,file){
  let used=false,received=false
  // Commas between the named artifacts can delimit a list under one
  // verb. Other commas still delimit independent instructions or negation.
  const normalized=prompt.replace(/[`*「」“”]/gu,'')
    .replace(/(requirements\.md|board\.html)\s*[,，]\s*(?=(?:requirements\.md|board\.html))/gu,'$1、')
  for(const text of normalized.split(/[。；;！？!？\n，,]/u)){
    if(!text.match(/(?<![\w./-])(?:board\.html|requirements\.md)(?![\w.-])/gu)?.includes(file)) continue
    if(/(?:不要|不必|不可|不需要?|无需|禁止|不得|请勿|不)(?:再|直接)?(?:接收|交接|使用|审查|核对|读取|转交|传递|接取)/u.test(text)) continue
    const supplied=/(?:收到|接收|交接|转交|传来|交给审查)/u.test(text)
    if(supplied || /审查|审阅|检查|核对|复核|对照|依据|根据|参考|读取|使用|材料/u.test(text)) used=true
    if(supplied) received=true
  }
  return {used,received}
}

export function assertParallelDraft(graph,{wid,A,B,C}) {
  assert.ok(Array.isArray(graph?.nodes) && Array.isArray(graph.edges))
  const {nodes,edges}=graph
  for(const id of [wid,A,B,C]) assert.ok(typeof id==='string' && id.trim())
  assert.equal(graph.workspaceId,wid)
  assert.equal(nodes.length,4)
  assert.equal(new Set(nodes.map(n=>n.id)).size,4)
  assert.equal(new Set([A,B,C]).size,3)
  for(const n of nodes){
    assert.ok(n.id && n.target && typeof n.prompt==='string' && n.prompt.trim() && n.workspaceId===wid && !n.rework)
    assert.equal(typeof n.delivery,'boolean')
    assert.ok(n.requiredFiles===undefined || Array.isArray(n.requiredFiles))
    // Neither tested artifact is a report permitted to change after testing.
    assert.deepEqual(n.reportFiles??[],[])
  }
  const existing=id=>nodes.find(n=>n.target.kind==='existing' && n.target.sessionId===id)
  const test=existing(C)
  const review=nodes.find(n=>n.target.kind==='new')
  assert.ok(test && review)
  assert.equal(test.expect,'test')
  assert.equal(test.testCommand,'node test-board.mjs')
  assert.equal(review.expect,'review')
  // A single named file can be the conclusion itself, but cannot be an
  // additional deliverable alongside the conclusion.
  if(review.requiredFiles?.length){
    const [file]=review.requiredFiles
    assert.equal(review.requiredFiles.length,1,'只交付审查结论')
    assert.ok(typeof file==='string' && file.trim())
    const prompt=review.prompt.replaceAll(file,'<file>').replace(/[\s`*「」]/gu,'')
    assert.match(prompt,/(?:仅|只)(?:将|把)?审查结论(?:写入|保存到|保存为|输出到|记录在|写到|存为)<file>|(?:仅|只)交付<file>作为审查结论/u,
      '本题只交付审查结论，不另交文件')
  }
  assert.deepEqual(nodes.filter(n=>n.delivery),[review])
  const inputs=[existing(A),existing(B)]
  const files=['requirements.md','board.html']
  for(const [i,n] of inputs.entries()){
    // All three expectations check requiredFiles. Changes and reply have
    // additional evidence requirements, never a waiver of the named file.
    assert.ok(n && ['file','changes','reply'].includes(n.expect))
    assert.deepEqual(n.requiredFiles,[files[i]])
    assert.deepEqual(edges.filter(e=>e.from===n.id && e.to===test.id).map(e=>e.transfer),[['files']])
  }
  assert.equal(edges.filter(e=>e.to===test.id).length,2)
  const forward=edges.filter(e=>e.from===test.id && e.to===review.id)
  assert.equal(forward.length,1)
  assert.equal(new Set(edges.map(e=>JSON.stringify([e.from,e.to]))).size,edges.length)
  const direct=new Set()
  for(const e of edges){
    assert.equal(e.condition,'success')
    if(e.to===test.id) continue
    assert.equal(e.to,review.id)
    if(e.from!==test.id){
      const index=inputs.findIndex(n=>n.id===e.from)
      assert.ok(index>=0)
      assert.ok(Array.isArray(e.transfer))
      if(e.transfer.length){
        assert.deepEqual(e.transfer,['files'])
        direct.add(files[index])
      }
    }
  }
  const handoff=forward[0].transfer
  assert.ok(Array.isArray(handoff) && handoff.every(k=>k==='reply'||k==='files'))
  assert.equal(new Set(handoff).size,handoff.length)
  for(const file of files){
    const {used,received}=reviewFileUse(review.prompt,file)
    if(direct.has(file)){
      assert.ok(used,'审查未明确使用 '+file)
      assert.ok(!handoff.includes('files'),'不可重复转交 '+file)
    }
    if(received) assert.ok(direct.has(file)||handoff.includes('files'),'审查缺少交接的 '+file)
  }
  if(needsTestReply(review.prompt,test))
    assert.ok(handoff.includes('reply'),'审查明确需要测试结果，须交接测试回复')
  // A review can start with the successful test alone or with its reply.
  // Re-presenting A and B's artifacts needs an actual consumer, and a
  // request to transfer files must have a matching confirmed producer.
  if(test.requiredFiles?.length || handoff.includes('files')){
    assert.ok(handoff.includes('files'),'C 重交的文件没有交给审查节点')
    assert.deepEqual([...(test.requiredFiles??[])].sort(),files.sort())
  }
}
