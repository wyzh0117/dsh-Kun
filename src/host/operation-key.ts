import { createHash } from 'node:crypto'

// A repeated PTC call can reserialize a JSON object in a different order.
// Preserve positional arrays, actual field values and caller-provided IDs.
export function operationKey(input: unknown) {
  const json=JSON.stringify(input, (_key, value) =>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]))
      : value)
  return createHash('sha256').update(json).digest('hex')
}
