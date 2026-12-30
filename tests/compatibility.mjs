import assert from 'node:assert/strict'
import manifest from '../package.json' with {type:'json'}

// Keep the receipt check exact. A range or an untested prerelease should never
// be accepted as evidence of running the requested host.
export function assertHost(version) {
  assert.ok(manifest.engines.dsh.split(' || ').includes(version), 'Unsupported DSH version: ' + version)
}

export const kunVersion = manifest.version
export const packageFiles = [
  'lib/client.js', 'lib/index.js', 'package.json', 'cordis.patch.yml',
  'README.md', 'README.zh-CN.md', 'LICENSE', 'media/brand/Kun-auto.svg',
  'locale/en.json', 'locale/zh.json', 'locale/detail.en.md', 'locale/detail.zh.md',
]

// As of DSH 0.4.1-alpha.1, standard mode is opt-in. Controlled fixtures
// emitting native tool calls need it. PTC fixtures keep the shipped defaults.
export function fixturePreset(version, preset) {
  return [
    '- id: agent-preset-registry', '  config:', '    default: ' + preset,
    ...(version === '0.4.1-alpha.1' && preset === 'standard' ? ['    legacyEnabled: true'] : []),
  ]
}
