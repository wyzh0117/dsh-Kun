import { build } from 'esbuild'
import { mkdir, readFile, writeFile, glob, readdir } from 'node:fs/promises'
import manifest from '../package.json' with { type: 'json' }

// The installable archive has no node_modules. Preserve each bundled
// dependency's license in the corresponding entry, including parser utilities.
async function writeBundle(file, result) {
  const modules = Object.keys(result.metafile.inputs)
    .map(path => path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/u)?.[1]).filter(Boolean)
  const notices = new Map()
  for (const name of [...new Set(modules)].sort()) {
    const dir = 'node_modules/' + name
    const license = (await readdir(dir)).find(name => /^licen[cs]e(?:\.(?:md|txt))?$/iu.test(name))
    if (!license) throw new Error('Missing license for ' + name)
    const text = (await readFile(dir + '/' + license, 'utf8')).trim()
    notices.set(text, [...(notices.get(text) ?? []), name])
  }
  const licenses = [...notices].map(([text, names]) => names.join(', ') + '\n' + text).join('\n\n')
  await writeFile(file, result.outputFiles[0].text + '\n/*!\n' + licenses.replaceAll('*/', '* /') + '\n*/\n')
}

const common = { bundle: true, legalComments: 'inline', charset: 'utf8', metafile: true, write: false }
const host = await build({ ...common, entryPoints: ['src/host/index.ts'], outfile: 'lib/index.js', platform: 'node', target: 'node24', format: 'esm' })

await mkdir('lib', { recursive: true })
await writeBundle('lib/index.js', host)

const styles = []
for await (const file of glob('src/**/*.css')) styles.push(file)
const css = (await Promise.all(styles.sort().map(file => readFile(file, 'utf8')))).join('\n')
// Inline the supplied geometry so DSH controls contrast, hover and disabled states.
if (!manifest.files.includes(manifest.icon)) throw new Error('Missing package icon in files')
const logo = await readFile(manifest.icon, 'utf8')
const path = logo.match(/ d="([^"]+)"/)?.[1]
if (!path || !logo.includes('transform="translate(12 0)"')) throw new Error('Unexpected Kun SVG')
const client = await build({
  ...common, entryPoints: ['src/client/index.tsx'], platform: 'browser',
  format: 'cjs', target: 'es2022', loader: { '.css': 'empty' }, external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives/client'], jsx: 'automatic',
  define: { KUN_PATH: JSON.stringify(path), KUN_CSS: JSON.stringify(css), 'process.env.NODE_ENV': '"production"' },
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:(require)=>{const module={exports:{}};const exports=module.exports;` },
  footer: { js: 'return module.exports;}});' },
})
await writeBundle('lib/client.js', client)
