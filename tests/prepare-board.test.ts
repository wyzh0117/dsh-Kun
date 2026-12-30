import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const command = fileURLToPath(new URL('../scripts/prepare-board.mjs', import.meta.url))

test('体验项目拒绝覆盖现有目录，缺浏览器时删除本次新建目录', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'prepare-board-'))
  t.after(() => rm(cwd, {recursive:true, force:true}))
  const run = (...args:string[]) => spawnSync(process.execPath, [command, ...args], {
    cwd, encoding:'utf8', env:{ ...process.env, TMPDIR:cwd, TEMP:cwd, TMP:cwd,
      PLAYWRIGHT_BROWSERS_PATH:join(cwd,'no-browsers') },
  })
  await writeFile(join(cwd,'board.html'), 'keep')
  const previous = run('.')
  assert.equal(previous.status,1)
  assert.match(previous.stderr,/未覆盖/)
  for (const args of [[], ['新项目 1']]) {
    const missing = run(...args)
    assert.equal(missing.status,1)
    assert.match(missing.stderr,/playwright install chromium/)
    assert.equal(missing.stdout,'')
    assert.deepEqual(await readdir(cwd),['board.html'])
    assert.equal(await readFile(join(cwd,'board.html'),'utf8'),'keep')
  }
})
