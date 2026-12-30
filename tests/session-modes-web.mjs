// Compare the host's effective defaults and visibility settings with the
// choices offered by Kun. Never stage a choice in an ordinary session.
import assert from 'node:assert/strict'
import { environment, until } from './native-harness.mjs'

const [archive,out] = process.argv.slice(2)
const E = await environment({archive,out,preset:'ptc'})
const modeOf = async sessionId => (await E.api('session/projections',{sessionId})).values.agentPreset
const options = async () => {
  await E.button('New chat').click()
  const select = E.page.getByRole('combobox',{name:'Preset',exact:true})
  await select.locator('option[value=ptc]').waitFor({state:'attached'})
  return select
}
const start = async () => {
  const previous = (await E.snapshot()).active
  await E.button('Start chat').click()
  return until('new Kun session',async()=>{
    const {active} = await E.snapshot()
    return active!==previous && active
  })
}
try {
  await E.start()
  await E.open()
  await E.button('No').click()
  const original = (await E.snapshot()).active
  assert.equal(await modeOf(original),'ptc')
  if (E.proof.host==='0.4.1-alpha.1') {
    const initial = await options()
    assert.deepEqual(await initial.locator('option').evaluateAll(rows=>rows.map(row=>row.value)),['','ptc'])
    assert.equal(await initial.locator('option[value=ptc]').textContent(),'Agent Mode')
    E.check('Agent Mode stays available without enabling Chat or Legacy mode')
    await initial.selectOption('ptc')
    await E.rpc('settings/update',{ns:'ui-agent-preset',patch:{chatEnabled:true}})
    await initial.locator('option[value=chat]').waitFor({state:'attached'})
    assert.equal(await initial.inputValue(),'ptc')
    await E.rpc('settings/update',{ns:'agent-preset-registry',patch:{legacyEnabled:true}})
    await initial.locator('option[value=standard]').waitFor({state:'attached'})
    assert.equal(await initial.inputValue(),'ptc')
    await initial.selectOption('standard')
    await E.rpc('settings/update',{ns:'agent-preset-registry',patch:{legacyEnabled:false}})
    await initial.locator('option[value=standard]:disabled').waitFor({state:'attached'})
    assert.equal(await initial.inputValue(),'standard')
    assert.equal(await E.button('Start chat').isDisabled(),true)
    E.check('Open picker refreshes settings, preserving the selection and blocking an unavailable one')
    await initial.selectOption('chat')
    assert.equal(await modeOf(await start()),'chat')
    E.check('Explicit Chat works after enabling Chat')
  } else {
    const picker = await options()
    await picker.selectOption('standard')
    assert.equal(await modeOf(await start()),'standard')
    E.check('The previous mode picker keeps its standard option')
  }
  await options()
  assert.equal(await modeOf(await start()),'ptc')
  assert.equal(await modeOf(original),'ptc')
  assert.deepEqual(E.proof.errors,[])
  E.check('An explicit mode changes neither the host default nor existing sessions')
  E.proof.result='PASS'
} catch (error) {
  E.proof.result='FAIL'
  E.proof.failure=E.safe(error.message)
  console.error(E.safe(error.stack))
  process.exitCode=1
} finally {
  await E.finish()
  await E.save('session-modes-web')
}
