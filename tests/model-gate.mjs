// Isolation for live-model acceptance only. The release never imports this file.
import assert from 'node:assert/strict'

export function disabledComputerUse(config) {
  const entries=config.split(/^(?=- id: )/m)
  const ids=['ui-cua','cua-runtime']
  for (const id of ids) {
    const matches=entries.filter(row=>row.startsWith('- id: '+id+'\n'))
    assert.equal(matches.length,1,'Missing or ambiguous DSH entry '+id)
    assert.match(matches[0],/^  disabled: true$/m)
  }
  return ids
}
