// No prompt may be sent until the active preset and native model selections
// have both been verified. The caller supplies a test harness and a scoped route.
import assert from 'node:assert/strict'
import { disabledComputerUse } from './model-gate.mjs'
import { kunVersion } from './compatibility.mjs'

export async function checkPreset(E, sessionId, route) {
  const {values} = await E.api('session/projections', {sessionId})
  assert.equal(values.agentPreset, 'ptc')
  for (const key of ['next', 'lastUsed']) {
    const selected = values.modelSelection?.[key]
    if (!selected) continue
    assert.equal(selected.provider, 'opencode-go')
    assert.equal(selected.model, route.model)
    assert.equal(selected.reasoningEffort, route.effort)
  }
}

export async function preflight(E, route, config, onReady) {
  const { proof } = E
  const count = async () => {
    const report = await E.post('kun-test-counts')
    assert.equal(report.ptcScope, route.scope)
    proof.requestCount = report.requests.length
    assert.equal(proof.requestCount, 0)
  }
  try {
    assert.equal(proof.loads[0].version, kunVersion)
    proof.disabled = disabledComputerUse(config)
    assert.ok(config.includes(route.base) && config.includes(route.model))
    assert.ok(config.includes('default: ptc') && config.includes('reasoningEffort: ' + route.effort))
    await E.start()
    await E.open()
    const { active } = await E.snapshot()
    await checkPreset(E, active, route)
    await count()
    await onReady(E.page)
  } catch (error) {
    proof.result = 'BLOCKED'
    proof.cause = error.name
    await count()
    await E.finish()
    process.exitCode = 1
  }
}
