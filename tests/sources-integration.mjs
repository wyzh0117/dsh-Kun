// Run the same Web exercise with a future schedule to check removal/restart
// independently of the separate timed-delivery case in native-sources.
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {runSources} from './native-sources.mjs'

const [archive,out]=process.argv.slice(2)
assert.ok(archive,'Pass the built dsh-kun tarball.')
await runSources(archive,out??join(process.env.KUN_TEST_ROOT??'/tmp','sources-results'),'--web','--future')
