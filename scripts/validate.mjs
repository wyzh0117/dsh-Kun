// Current package only. No real provider, desktop, or historical package is
// used here. Every DSH suite must prove which archive it loaded.
import { suites } from './web-suites.mjs'
import { assertHost, kunVersion } from '../tests/compatibility.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

assert.ok(process.argv[2], '请显式提供本轮安装包路径')
assert.ok(process.argv.length<=4, '请用 KUN_VALIDATION_SUITES 选择套件')
const archive = resolve(process.argv[2])
const dir = resolve(process.argv[3] ?? join(await mkdtemp(join(tmpdir(),'kun-results-')),'validation'))
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const report = {package:basename(archive),sha256:await digest(archive),node:process.version,startedAt:new Date().toISOString(),suites:[]}
const names=process.env.KUN_VALIDATION_SUITES?.split(',').map(v=>v.trim()).filter(Boolean)
const selected=names?.length?names.map(key=>{
  const suite=suites.find(([name])=>name===key)
  assert.ok(suite,'未知套件 '+key)
  return suite
}):suites
assert.equal(new Set(selected).size,selected.length,'请勿同时重复同一套件')
const jobs=Number(process.env.KUN_VALIDATION_JOBS??1)
assert.ok(Number.isInteger(jobs) && jobs>=1 && jobs<=2,'每个进程使用独立 DSH 和浏览器，请将并发数设为 1 或 2')
await mkdir(dir,{recursive:true})
assert.equal((await readdir(dir)).length,0,'请用不同的输出目录，保留每次原始证据')
console.log('证据目录',dir)
let stopping=false, next=0, saving=Promise.resolve()
function stop() {stopping=true;console.log('当前测试清理完隔离进程后结束。')}
process.once('SIGINT',stop)
process.once('SIGTERM',stop)
const save=()=>saving=saving.then(()=>writeFile(join(dir,'suites.json'),JSON.stringify(report,null,2)+'\n'))

async function run([name,test=name,file=test+'.json',...extra]) {
  const editor=test==='workflow-web'
  const out=join(dir,name)
  await mkdir(out,{recursive:true})
  const start=Date.now()
  const args=editor?[out]:[archive,out,...extra]
  const entry={name,test,args:extra,type:editor?'synthetic editor':'DSH Web',file:name+'/'+file,result:'FAIL'}
  console.log('▶',name)
  try {
    assert.equal(await digest(archive),report.sha256,'套件启动前安装包已更改')
    const env={...process.env}
    delete env.KUN_OPENCODE_GO_API_KEY
    const child=spawn(process.execPath,['tests/'+test+'.mjs',...args],{
      detached:process.platform!=='win32',stdio:['ignore','inherit','inherit'],env,
    })
    entry.exit=await new Promise((resolve,reject)=>child.once('error',reject).once('exit',resolve))
    assert.equal(entry.exit,0,'套件异常退出')
    const path=join(out,file)
    const proof=JSON.parse(await readFile(path,'utf8'))
    assert.ok((await stat(path)).mtimeMs>=start-1,'未拿到本次新证据')
    if (!editor) {
      assert.equal(proof.build??proof.packageSha256,report.sha256)
      assertHost(proof.host??proof.dsh)
      assert.equal(proof.model,'controlled')
      assert.equal(proof.cleaned,true)
      assert.ok(proof.loads?.length && proof.loads.every(p=>p.version===kunVersion && p.build===report.sha256))
    }
    if (typeof proof.result==='string') assert.equal(proof.result,'PASS')
    if (proof.passed!==undefined) assert.equal(proof.passed,true)
    if (proof.errors) assert.equal(proof.errors.length,0,'浏览器或程序出现未预期的错误')
    assert.ok(!proof.error && !proof.failure)
    entry.checks=(proof.checks??proof.evidence)?.length
    assert.ok(entry.checks>0,'未发现完成的检查')
    entry.requests=proof.requests??proof.controlledRequests??null
    entry.evidenceSha256=await digest(path)
    assert.equal(await digest(archive),report.sha256,'套件结束后安装包已更改')
    entry.result='PASS'
  } catch (e) {
    entry.error=String(e.message).slice(0,300)
    process.exitCode=1
    console.error('✗',name,entry.error)
  }
  entry.elapsedMs=Date.now()-start
  return entry
}
async function worker() {
  while (!stopping && next<selected.length) {
    const index=next++
    report.suites[index]=await run(selected[index])
    await save()
  }
}
await Promise.all(Array.from({length:jobs},worker))
if (stopping) process.exitCode=1
report.endedAt=new Date().toISOString()
report.result=process.exitCode?'FAIL':'PASS'
await save()
console.log(report.result,report.suites.filter(s=>s.result==='PASS').length+'/'+selected.length)
