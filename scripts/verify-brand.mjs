// Run from a fresh checkout after npm ci && npm run pack:local.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import pkg from '../package.json' with { type: 'json' }

const sha = data => createHash('sha256').update(data).digest('hex')
const read = name => readFileSync(name, 'utf8')
const current = 'artifacts/' + pkg.name + '-' + pkg.version + '.tgz'
const entries = ['lib/index.js', 'lib/client.js', 'README.md', 'README.zh-CN.md',
  'LICENSE', 'package.json', 'cordis.patch.yml', pkg.icon]
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
assert.equal(pkg.icon, 'media/brand/Kun-auto.svg')
assert.match(read(pkg.icon), /prefers-color-scheme:\s*dark/)
const icon = readFileSync('media/brand/Kun-icon.png')
assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
assert.equal(icon.readUInt32BE(16), icon.readUInt32BE(20))
assert.ok(icon.readUInt32BE(16) >= 256)
const films = new Set()
for (const [lang, file] of [['en', 'README.md'], ['zh', 'README.zh-CN.md']]) {
  const path = 'locale/' + lang + '.json'
  const { meta } = JSON.parse(read(path))
  assert.equal(meta.title, 'Kun')
  assert.equal(meta.detail, 'locale/detail.' + lang + '.md')
  assert.ok(meta.description.trim() && read(meta.detail).trim())
  entries.push(path, meta.detail)
  const doc = read(file)
  for (const ref of [pkg.icon, pkg.name + '-' + pkg.version + '.tgz',
    ...pkg.engines.dsh.split(' || '), 'media/film/one-window/poster.webp']) {
    assert.ok(doc.includes(ref), file + ' missing ' + ref)
  }
  const film = doc.match(/\[!\[.+?\]\(media\/film\/one-window\/poster\.webp\)\]\((https:\/\/github\.com\/user-attachments\/assets\/[\da-f-]+)\)/)
  assert.ok(film, file + ' missing inline film')
  films.add(film[1])
  const base = 'media/screenshots/diagrams/' + lang
  const diagram = read(base + '.mmd').trim()
  assert.ok(diagram.startsWith('flowchart') && doc.includes(diagram), file + ' diagram differs')
  const title = diagram.match(/accTitle: (.+)/)?.[1]
  assert.ok(title && doc.includes(`![${title}](${base}.svg)`), file + ' missing diagram preview')
  const preview = read(base + '.svg')
  assert.ok(preview.includes(`<title id="title">${title}</title>`), file + ' diagram title differs')
  assert.match(preview, /prefers-color-scheme:\s*dark/)
}
assert.equal(films.size, 1, 'Both READMEs should play the same film')
const listing = execFileSync('tar', ['-tzf', current], { encoding: 'utf8' }).trim().split('\n')
assert.deepEqual(listing.sort(), entries.map(name => 'package/' + name).sort())
for (const name of entries) {
  const bytes = execFileSync('tar', ['-xOf', current, 'package/' + name], { maxBuffer: 8 * 1024 * 1024 })
  assert.equal(sha(bytes), sha(readFileSync(name)), name)
}
console.log({ current, sha256: sha(readFileSync(current)), files: entries.length })

// All display assets must be usable from the repository, independently of
// the local production environment. The marketplace reads paths from main.
const gallery = JSON.parse(read('screenshots.json'))
assert.ok(Array.isArray(gallery) && gallery.length >= 1 && gallery.length <= 8)
assert.equal(new Set(gallery).size, gallery.length)
const available = new Set()
for (const [lang, file] of [['en', 'README.md'], ['zh', 'README.zh-CN.md']]) {
  const doc = read(file)
  const paths = [...doc.matchAll(/media\/screenshots\/[\w/-]+\.(?:gif|png)/g)].map(m => m[0])
  const demos = paths.filter(x => x.endsWith('.gif'))
  assert.deepEqual(demos, ['01-workflow', '02-delegate', '03-inbox', '04-overview', '05-rerun']
    .map(name => 'media/screenshots/demos/' + lang + '/' + name + '.gif'))
  const screens = paths.filter(x => x.endsWith('.png'))
  // The workflow canvas appears both below the film and in the original gallery.
  assert.equal(screens.length, 14)
  assert.equal(new Set(screens).size, 12)
  assert.deepEqual(screens.slice(0, 2), ['dark', 'light']
    .map(theme => 'media/screenshots/' + lang + '-' + theme + '/02-workflow.png'))
  for (const theme of ['light', 'dark']) {
    const group = screens.filter(x => x.startsWith('media/screenshots/' + lang + '-' + theme + '/'))
    assert.deepEqual(group.map(x => x.split('/').at(-1)).sort(),
      ['01-overview.png', '02-workflow.png', '02-workflow.png', '03-inbox.png',
        '04-trace.png', '05-automation.png', '06-delivery.png'])
  }
  for (const path of paths) {
    const bytes = readFileSync(path)
    assert.equal(bytes.toString('hex', 0, 4), path.endsWith('.gif') ? '47494638' : '89504e47', path)
    available.add(path)
  }
}
for (const path of gallery) assert.ok(available.has(path) && path.endsWith('.png'), path)
assert.equal(readFileSync('media/film/one-window/poster.webp').toString('ascii', 8, 12), 'WEBP')
console.log({ readmeImages: available.size, marketplaceScreenshots: gallery.length })
