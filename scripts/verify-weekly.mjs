// Shared by the live two-period test and the offline evidence checker.
// Use DSH identities, never the wording of the model's instructions or reply.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
const hash=data=>createHash('sha256').update(data).digest('hex')

export function verifyWeekly(proof) {
  assert.equal(proof.weeks.length,2)
  const [first,second]=proof.weeks
  const used=new Set()
  const summary=[]
  for (const [i,w] of proof.weeks.entries()) {
    assert.equal(w.completion,'settled')
    assert.equal(w.originalUnchanged,true)
    assert.equal(hash(w.input),w.sourceSha256)
    assert.equal(w.runs.length,1,'one workflow run for this period')
    const [run]=w.runs
    const graph=w.saved.find(g=>g.id===run.workflowId)
    assert.ok(graph && run.id && run.version)
    const chats=w.tasks.filter(t=>t.kind==='chat')
    assert.equal(chats.length,1)
    assert.equal(chats[0].id,w.id)
    assert.equal(chats[0].status,'completed')
    const workers=w.tasks.filter(t=>t.kind==='workflow')
    const direct=w.tasks.filter(t=>t.kind==='dispatch')
    assert.equal(w.tasks.length,1+workers.length+direct.length)
    // A separate archival instruction may precede execution. It cannot
    // stand in for a workflow participant, a final delivery or a retest.
    assert.deepEqual(workers.map(t=>t.id).sort(),run.attempts.map(a=>a.id).sort())
    assert.ok(run.attempts.filter(a=>a.status==='passed').length>=2)
    assert.ok(workers.every(t=>t.ticketId===run.id && t.workflowId===run.workflowId))
    const actors=new Set(workers.map(t=>t.sessionId))
    assert.ok(actors.size>=2,'independent calculation and review')
    for (const t of [...workers,...direct]) {
      assert.equal(t.originId,w.id)
      assert.ok(t.acceptedSeq && t.replySeq && t.ticketId && t.sessionId)
      assert.equal(t.status,'completed')
    }
    const assignedNow=new Set(actors)
    for (const t of direct) {
      assert.ok(!t.workflowId && !actors.has(t.sessionId))
      // A continuation of last week's work requires the *old* ticket and
      // its actual recipient. A new ticket cannot borrow a previous worker.
      const previous=i===1 && first.tasks.find(task=>task.kind==='workflow' &&
        task.ticketId===t.ticketId && task.sessionId===t.sessionId)
      if (previous) {
        assert.equal(t.ticketId,first.runs[0].id)
        assert.ok(used.has(t.sessionId) && previous.replySeq<t.acceptedSeq)
      } else {
        assert.ok(!proof.weeks.some(other=>other.runs.some(r=>r.id===t.ticketId)))
        assignedNow.add(t.sessionId)
      }
    }
    for (const id of assignedNow) {
      assert.ok(!used.has(id),'fresh recipients for each period')
      used.add(id)
    }
    assert.equal(hash(w.artifact.body),w.artifact.sha256)
    assert.equal(Buffer.byteLength(w.artifact.body),w.artifact.bytes)
    if (w.projectFiles) assert.ok(w.projectFiles.some(f=>f.path==='restock.md' &&
      f.sha256===w.artifact.sha256 && f.bytes===w.artifact.bytes))
    assert.equal(w.downloads.length,i+1)
    for (const [j,d] of w.downloads.entries()) {
      const prior=proof.weeks[j]
      assert.equal(d.status,200)
      assert.equal(d.sha256,prior.artifact.sha256)
      assert.equal(d.bytes,prior.artifact.bytes)
      assert.ok(prior.tasks.some(t=>t.kind==='workflow' && t.id===d.taskId &&
        t.files.some(f=>f.seq===d.seq && f.digest===d.sha256 && f.size===d.bytes)))
    }
    summary.push({workflowId:run.workflowId,runId:run.id,version:run.version,
      workers:actors.size,direct:direct.map(t=>({taskId:t.id,ticketId:t.ticketId,sessionId:t.sessionId})),
      sha256:w.artifact.sha256,downloads:w.downloads.length})
  }
  assert.equal(first.runs[0].workflowId,second.runs[0].workflowId,'saved definition reused')
  if (proof.keepVersion) {
    assert.equal(first.runs[0].version,second.runs[0].version,'one-time request must not publish a revision')
    assert.ok(first.saved.every(w=>w.definitionSha256 && w.nodes.every(n=>n.model)))
    assert.deepEqual(second.saved,first.saved,'persisted definitions, steps and routes must remain intact')
  }
  assert.notEqual(first.runs[0].id,second.runs[0].id)
  assert.notEqual(first.sourceSha256,second.sourceSha256)
  assert.notEqual(first.artifact.sha256,second.artifact.sha256)
  assert.deepEqual(second.downloads[0],first.downloads[0])
  return summary
}
