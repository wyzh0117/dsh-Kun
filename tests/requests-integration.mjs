// Run node tests/requests-integration.mjs <tgz> <validation directory>.
import { redactTestOutput } from './redact.mjs'
import { assertHost, fixturePreset } from './compatibility.mjs'
import { installedPackage } from './native-harness.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { call, fixture, next, text } from './requests-provider.mjs'

const [archivePath, validationPath, mode] = process.argv.slice(2)
const extraEvidence = mode === '--extra-evidence'
assert.ok(archivePath && validationPath)
const archive = resolve(archivePath)
const validation = resolve(validationPath)
const root = await mkdtemp(join(process.env.KUN_TEST_ROOT||tmpdir(),'kun-requests.'))
const workspace = join(root, 'work')
const config = join(root, 'requests.yml')
const log = join(root, 'host.log')
const dsh = process.env.KUN_DSH_CLI || 'dsh'
const profile = ['--profile', 'web']
const env = {
  PATH: process.env.PATH, HOME: join(root, 'home'), DSH_HOME: join(root, 'profile'), DSH_AGENTS_HOME: join(root, 'agents'),
  XDG_CONFIG_HOME: join(root, 'home/.config'), XDG_DATA_HOME: join(root, 'home/.local/share'),
  XDG_CACHE_HOME: join(root, 'home/.cache'), TMPDIR: join(root, 'tmp'),
  npm_config_cache: join(root, 'home/.npm-cache'), DSH_TELEMETRY_DISABLED: '1',
  KUN_LOCAL_PLACEHOLDER: 'fixture-only',
}
const redact = value => redactTestOutput(value).replaceAll(root, '<fixture>').replaceAll(archive, '<tgz>')
const sibling = name => fileURLToPath(new URL(name, import.meta.url))
let provider
let host
let facts

function begin(binary, args, extra = {}) {
  const child = spawn(binary, args, { cwd: workspace, env: { ...env, ...extra } })
  const done = new Promise((settle, fail) => {
    child.on('error', fail)
    child.on('close', (code, signal) => settle({ code, signal }))
  })
  return { child, done }
}

async function run(binary, args, extra) {
  const process = begin(binary, args, extra)
  let output = ''
  let error = ''
  process.child.stdout.on('data', bytes => { output += bytes })
  process.child.stderr.on('data', bytes => { error += bytes })
  assert.equal((await process.done).code, 0, redact(error.trim() || output.trim()))
  return output
}

function ready(process, pattern) {
  process.child.stderr.resume()
  let output = ''
  const url = new Promise(settle => {
    process.child.stdout.on('data', bytes => {
      output += bytes
      const result = output.match(pattern)
      if (result) settle(result[0])
    })
  })
  return Promise.race([url, process.done.then(() => { throw new Error('Fixture exited before readiness') }),
    delay(20_000, undefined, { ref: false }).then(() => { throw new Error('Fixture readiness timed out') })])
}

async function stop(process) {
  if (!process) return
  process.child.kill('SIGINT')
  if (!await Promise.race([process.done, delay(6000, undefined, { ref: false })])) process.child.kill('SIGKILL')
  await process.done
}

try {
  for (const folder of ['home', 'profile', 'work', 'docs', 'tmp', 'agents']) await mkdir(join(root, folder))
  await mkdir(validation, { recursive: true })
  const version = (await run(dsh, ['--version'])).trim()
  assertHost(version)
  let requests=0
  provider = fixture(body => {
    requests++
    const reply = next(body)
    const prompt = body.messages?.findLast(message => message.role === 'user' && text(message.content).includes('KUN_FIXTURE_'))
    if (text(prompt?.content).includes('KUN_FIXTURE_CHECK_STATUS')) {
      return body.messages.slice(body.messages.indexOf(prompt)+1).some(message=>message.role==='tool')
        ? {content:'KUN fixture received the message.'}
        : call('kun_status',{filter:'all',limit:100})
    }
    const question = reply.tool_calls?.find(item => item.function.name === 'ask_user_question')
    if (question && text(prompt?.content).includes('KUN_FIXTURE_QUESTION_TIMED')) {
      question.function.arguments = JSON.stringify({ ...JSON.parse(question.function.arguments), timeout: 15 })
    }
    return reply
  })
  const listening = once(provider, 'listening')
  provider.listen(0, '127.0.0.1')
  await listening
  const baseURL = `http://127.0.0.1:${provider.address().port}/v1`
  const model = 'kun-request-fixture'
  const viewer = join(root, 'viewer')
  if (extraEvidence) {
    await mkdir(viewer)
    await copyFile(sibling('requests-viewer.mjs'), join(viewer, 'index.mjs'))
    await writeFile(join(viewer, 'package.json'), JSON.stringify({
      name: 'kun-requests-viewer', version: '0.0.0-fixture', type: 'module', exports: './index.mjs',
    }))
  }
  await writeFile(config, [
    '- id: ui-cua','  disabled: true','- id: cua-runtime','  disabled: true',
    ...fixturePreset(version, 'standard'),
    '- id: agent-default-model', '  config:', '    provider: local', '    model: ' + model,
    '- id: llm-pi-ai', '  config:', '    providers:', '      local:', '        displayName: Request fixture',
    '        api: openai-completions', '        apiKeyEnv: KUN_LOCAL_PLACEHOLDER', '        baseURL: ' + baseURL,
    '        models:', '          - id: ' + model, '            name: Request fixture', '            contextWindow: 32768',
    '- id: session-title-llm', '  disabled: true', '- id: workspace-controller', '  config:',
    '    documentsDirectory: ' + join(root, 'docs'),
    ...(extraEvidence ? ['- insert:', '    - id: kun-requests-viewer', '      name: kun-requests-viewer'] : []),
  ].join('\n') + '\n')
  await run(dsh, ['plugin', ...profile, 'add', archive, ...(extraEvidence ? [viewer] : [])])
  const loaded=await installedPackage(join(env.DSH_HOME,'profiles','web'),archive)
  const composed = await run(dsh, [...profile, '--patch', config, '--dump-config'])
  assert.ok(composed.includes('documentsDirectory: '+join(root,'docs')))
  assert.ok(composed.includes('model: ' + model))
  // The native timed tool is an opt-in setting inside the shipped standard preset.
  const standardPreset = output => output.split(/(?=^- id: )/m).find(entry => entry.startsWith('- id: preset-standard\n'))
  const questionTool = /^([ ]+)- id: tool-ask-user\n\1  name: [^\n]+\n(?!\1  config:)/m
  const standard = standardPreset(composed)
  assert.ok(standard && questionTool.test(standard), 'Expected the stock standard preset and its blocking question tool')
  const timed = join(root, 'timed.yml')
  await writeFile(timed, standard.replace(questionTool, (row, indent) =>
    `${row}${indent}  config:\n${indent}    mode: timed\n${indent}    timeout: -1\n`))
  const patches = [...profile, '--patch', config, '--patch', timed]
  const effective = await run(dsh, [...patches, '--dump-config'])
  assert.match(standardPreset(effective) ?? '', /- id: tool-ask-user\n[ ]+name: [^\n]+\n[ ]+config:\n[ ]+mode: timed\n[ ]+timeout: -1/)
  host = begin(dsh, [...patches, '--host', '127.0.0.1', '--port', '0', '--no-open'])
  const url = await ready(host, /http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)
  await writeFile(log, url + '\n', { mode: 0o600 })
  const screenshot = join(root, 'requests-integration.png')
  const browserCache = chromium.executablePath().match(/^(.*)[/\\]chromium-\d+[/\\]/)?.[1]
  assert.ok(browserCache, 'Expected an installed Playwright Chromium cache')
  const result = await run(process.execPath, [sibling('requests-web.mjs'), log, workspace, 'kun'], {
    KUN_TEST_ROOT:resolve(root,'..'), KUN_REQUEST_TIMELINE: '1', KUN_REQUEST_RECONNECT: '1', KUN_REQUEST_TIMEOUT: '1', KUN_REQUEST_STATUS:'1',
    ...(extraEvidence ? { KUN_REQUEST_EXTRA_EVIDENCE: screenshot } : { KUN_REQUEST_EVIDENCE: screenshot }),
    PLAYWRIGHT_BROWSERS_PATH: browserCache,
  })
  console.log(redact(result.trim()))
  await stop(host)
  host = undefined
  await run(dsh, ['plugin', ...profile, 'remove', 'dsh-kun', ...(extraEvidence ? ['kun-requests-viewer'] : [])])
  const extra = [
    { id: 'B09', trigger: '测试端在原生回答请求抵达 Host 前中止该次传输',
      expected: '显示失败，不能宣告回答成功', observed: '页面提示提交失败并要求回原处核对，原问题无回答，核对后可再次手动提交', screenshot: 'answer-failed' },
    { id: 'B09', trigger: '将测试窗的 Kun 读取切换为合成只读访客，由 Host 实际裁决',
      expected: '收到 403 后撤下旧内容和审批入口，所有者窗口不受影响',
      observed: '访客路径显示仅所有者可用，旧队列与收件箱退出。另一端仍有待处理审批，未产生决定。仅 Kun 路由采用合成访客，未登录真实访客账号', screenshot: 'viewer-denied' },
    { id: 'B09', trigger: '计时问题重新选择后提交，测试端暂留原生回答 RPC', expected: '提交中禁用改选与重复提交',
      observed: '提交中按钮和选项均禁用，再点未增加请求。放行前未记答案，放行后同一调用仅一条回复', screenshot: 'submitting' },
    { id: 'B10', trigger: '网络恢复后测试端暂留真实目录拉取', expected: '显示同步中和旧计数，禁用旧选择',
      observed: '正在同步时保留上次待处理 1 项，逐条提交禁用。放行后旧选择被判过期，原审批仅被拒绝一次', screenshot: 'reconnecting' },
    { id:'B07', trigger:'按优先级排列后折叠正文请求', expected:'只收起详情', observed:'正文子卡收起，展开后三项均仍在', screenshot:'collapsed' },
    { id:'B17', trigger:'暂缓普通问题后请求清空面板记录', expected:'清空前说明保留范围', observed:'确认框列出将移除的链接和保留项', screenshot:'before-clear' },
    { id:'B17', trigger:'确认清空并打开暂缓分组', expected:'普通问题可恢复且审批仍计数', observed:'暂缓数为 1，角标为 2，三项请求均待处理', screenshot:'after-clear' },
    { id: 'B09', trigger: '在批量核对页停留时从原会话撤回计划', expected: '旧项立即标为过期，新决定仍独立',
      observed: '提交前的核对页仅给旧计划显示过期，第二项保留', screenshot: 'batch-expired-before-submit' },
    { id: 'B08', trigger: '从原会话撤回已经暂缓的提问', expected: '旧项从暂缓分组清除',
      observed: '暂缓计数归零，列表为空', screenshot: 'source-withdrawn' },
    { id: 'B08', trigger: '已撤回提问的同一原会话再次发出提问', expected: '新问题进入正文队列，不继承暂缓',
      observed: '新卡进入活动队列，可按原生选项回答', screenshot: 'source-new-question' },
    { id: 'B09', trigger: '两个独立浏览器窗口打开同一审批', expected: '两窗口均显示同一个有效决定入口',
      observed: '两个窗口均已渲染允许一次和拒绝，等待并发点击', screenshot: 'dual-before' },
    { id: 'B09', trigger: '两个窗口并发点击允许一次', expected: '两端卡片都退出，Host 只受理一次',
      observed: '两个窗口均无该审批卡，Host 只增加一条带唯一请求 ID 的允许记录', screenshot: 'dual-after' },
    { id: 'B10', trigger: '一端离线时另一端撤回该审批，再恢复联网', expected: '新快照不恢复已经撤回的审批',
      observed: '重连后待处理为零，Host 的决定事件 ID 清单与取消后相同', screenshot: 'reconnected-after-source-withdrawal' },
    { id: 'B09', trigger: '在原会话隐藏原生问题面板，再打开 Kun', expected: 'Kun 标明需要核对且仅可定位原会话',
      observed: '正文显示上次状态或待核对，保留来源入口，无可提交卡、暂缓按钮及角标', screenshot: 'passive-review' },
    { id: 'B09', trigger: '核对中的计时问题达到时限后提交旧决定', expected: '旧决定按版本失效，不写入回答',
      observed: '提交结果显示过期，同一个工具调用仍没有已提交回答', screenshot: 'timed-old-expired' },
    { id: 'B09', trigger: '关闭旧核对并在正文重新选择该问题的另一答案', expected: '新提交渠道允许当前作答',
      observed: '正文显示新选择可提交，Host 随后只记录一次新答案', screenshot: 'timed-fresh-reply' },
  ].map(item => ({ ...item, screenshot: 'requests-integration-' + item.screenshot + '.png' }))
  const artifacts = extraEvidence ? extra.map(item => item.screenshot) : ['requests-integration.png', ...['upper', 'deferred', 'batch', 'offline', 'reconnected', 'question-only', 'native', 'plan-only', 'question-restored', 'answered']
    .map(stage => 'requests-integration-' + stage + '.png')]
  for (const name of artifacts) await copyFile(join(root, name), join(validation, name))
  facts = {
    dsh: version, requests, loads:[loaded], model:'controlled', preset:'standard',
    packageSha256: createHash('sha256').update(await readFile(archive)).digest('hex'),
    environment: 'DSH '+version+' 实装 Web Host、隔离 Profile、无头 Chromium、回环模型替身',
    check: 'node tests/requests-integration.mjs <tgz> <validation directory>' + (extraEvidence ? ' --extra-evidence' : ''),
    access: extraEvidence ? '在隔离 Web 中将 Kun 读请求交由合成 share-viewer，实际 Host 返回 403，实测界面退场。非真实访客登录，未创建共享。'
      : '普通 Web 页面为 owner，非 owner ACL 在 --extra-evidence 中单独验证。',
    exit: 0,
    result: redact(result.trim()).split('\n'),
    artifacts,
    evidence: extraEvidence ? extra : [
      { id: 'B07', trigger: '三个来源会话分别发起权限、提问与计划，Kun 聊天发送「同意」',
        expected: '三个实际请求进入正文，聊天不能审批', observed: '三项出现，原生权限在聊天后仍待处理', screenshot: artifacts[1] },
      { id: 'B08', trigger: '暂缓普通问题并打开收件箱「已暂缓」', expected: '正文移除、角标减少，原问题仍待处理',
        observed: '角标从 3 减至 2，暂缓项仍有项目与原会话，关闭再打开后可恢复', screenshot: artifacts[2] },
      { id: 'B09', trigger: '暂存两个决定并在提交前替换计划请求', expected: '逐项报告，替换和未选项不被提交',
        observed: '旧计划过期、一项回答等待核对、替换计划与未选权限仍待处理', screenshot: artifacts[3] },
      { id: 'C11', trigger: '另一窗口在原会话拒绝权限', expected: '仅剩一项计划', observed: '角标减至 1，权限只决定一次', screenshot: artifacts[8] },
      { id: 'B08', trigger: '原处拒绝权限，再批准计划', expected: '角标与跨会话正文队列消失，收件箱仍可恢复',
        observed: '角标隐藏，暂缓问题恢复后角标为 1，回答后隐藏', screenshot: artifacts[6] },
      { id: 'C11', trigger: '恢复普通问题', expected: '问题回到队列', observed: '角标为 1', screenshot: artifacts[9] },
      { id: 'C11', trigger: '回答该普通问题', expected: '角标隐藏', observed: '原会话问题退出，角标隐藏', screenshot: artifacts[10] },
      { id: 'B07', trigger: 'Kun 自身发起权限请求', expected: '原生正文只出现一张卡，角标包含该项',
        observed: 'Kun 自身卡在原生正文出现一次，收件箱引导向原生卡并省略暂缓按钮，拒绝后请求结束', screenshot: artifacts[7] },
      { id: 'B10', trigger: '逐项核对期间将浏览器上下文离线，再重新联网', expected: '保留上次可信值、禁止提交，恢复后拒绝旧选择',
        observed: '离线显示旧值且提交禁用，重连后返回过期，原窗口只处理一次', screenshot: artifacts[4] },
    ],
    cleanup: '关闭 Host、移除测试插件并删除临时 Profile',
  }
} catch (error) {
  console.error(redact(error.message))
  process.exitCode = 1
} finally {
  await stop(host)
  if (provider) await new Promise(settle => provider.close(settle))
  await rm(root, { recursive: true })
  if (facts) await writeFile(join(validation, 'requests-integration.json'), JSON.stringify({...facts,cleaned:true}, null, 2) + '\n')
}
