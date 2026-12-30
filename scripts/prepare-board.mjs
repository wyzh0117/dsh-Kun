// node scripts/prepare-board.mjs [全新项目路径]
// Copy only the exercise and its local browser driver. Nothing is installed.
import { constants } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

async function prepare(destination) {
  const target = destination && resolve(destination)
  if (target) await mkdir(target, {mode: 0o700})
  const root = target || await mkdtemp(join(tmpdir(), 'kun-board-'))
  try {
    const runner = join(root, 'test-board.mjs')
    await copyFile(new URL('../tests/test-board.mjs', import.meta.url), runner, constants.COPYFILE_EXCL)
    const require = createRequire(import.meta.url)
    const playwright = require.resolve('playwright/package.json')
    const core = createRequire(playwright).resolve('playwright-core/package.json')
    for (const entry of [playwright, core]) {
      const name = require(entry).name
      await cp(dirname(entry), join(root, 'node_modules', name), {
        recursive: true, force: false, errorOnExist: true,
      })
    }
    // Use the copied package. A browser launch also checks for a missing
    // headless shell or incompatible platform without loading a page.
    const scratch = await mkdtemp(join(root, '.browser-'))
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = scratch
    const { chromium } = createRequire(runner)('playwright')
    const browser = await chromium.launch({headless: true})
    await browser.close()
    await rm(scratch, {recursive:true, force:true})
    return root
  } catch (error) {
    await rm(root, {recursive: true, force: true})
    throw error
  }
}

const args = process.argv.slice(2)
if (args.length > 1 || args[0]?.startsWith('-') || args[0]?.trim() === '') {
  console.error('用法  node scripts/prepare-board.mjs [尚不存在的新目录]')
  process.exitCode = 1
} else {
  try {
    console.log(await prepare(args[0]))
  } catch (error) {
    console.error(error.code === 'EEXIST' ? '目录已存在，未覆盖。请换一个新目录，或省略路径自动创建。'
      : error.code === 'MODULE_NOT_FOUND' ? '缺少 Playwright 依赖。请在 Kun 仓库根目录运行 npm ci 后重试。'
      : String(error.message).includes('browserType.launch') ? '无法启动 Chromium。请在 Kun 仓库运行 npx playwright install chromium，确保 DSH 使用同一浏览器缓存。'
      : '准备失败。请检查父目录和权限。' + error.message.split('\n')[0])
    process.exitCode = 1
  }
}
