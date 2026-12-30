import assert from 'node:assert/strict'
import pkg from '../package.json' with {type:'json'}
import { createHash } from 'node:crypto'
import { route,muse,wireMatches } from '../tests/cloud-profile.mjs'

const hash=s=>createHash('sha256').update(s).digest('hex')
export function groupHash(id) {
  const key=hash('kun05-ephemeral:'+id)
  return hash([key.slice(0,8),key.slice(8,12),'4'+key.slice(13,16),'8'+key.slice(17,20),key.slice(20,32)].join('-')).slice(0,16)
}
export function verifyRouteEvidence(p,scenario,expectedVersion=pkg.version) {
  assert.ok(pkg.engines.dsh.split(' || ').includes(p.host))
  assert.equal(p.cleaned,true)
  assert.equal(p.preset,'ptc')
  assert.equal(p.model,'remote')
  assert.ok(p.loads?.length && p.loads.every(l=>l.version===expectedVersion && l.build===p.build),'安装文件与候选不一致')
  assert.ok(!p.failure && ['PASS','CHECKS_PASSED'].includes(p.result),'原用例未通过')
  assert.ok(!p.errors?.length && !p.interventions?.length,'有浏览器错误或人工补救')
  if (scenario.group) assert.equal(p.group,scenario.group)
  const calls=p.metrics?.requests
  assert.ok(calls?.length,'缺少请求')
  const flashOnly=scenario.group || scenario.script==='business' || scenario.script==='weekly' ||
    ['rework','probe-flash','parallel-control','direct-plan'].includes(scenario.key)
  for (const r of calls) {
    const result=r.provider===route.provider?route:r.provider===muse.provider?muse:undefined
    assert.ok(result && (!flashOnly || result===route) && r.model===result.model,'实际模型不符')
    assert.ok(r.effort==='max' || ['direct-efforts','direct-named','schedule-order','schedule-pool'].includes(scenario.key) && r.effort==='high',
      '未经场景授权的档位')
    assert.ok(r.sessionId && r.groupHash===groupHash(r.sessionId),'会话标识不符')
    assert.ok(wireMatches(r),'实际请求缺少有效的协议、模型、档位或成功响应')
  }
  assert.ok(calls.some(r=>r.usage?.outputTokens>0 && r.finished && r.finish==='stop'),'未观测到完整原生回答')
  if (scenario.group) {
    assert.ok(p.communicationVisible && Object.values(p.communicationVisible).length>=2,'未核对原生通信能力')
    assert.ok(Object.values(p.communicationVisible).every(value=>value===(scenario.group==='open'||scenario.script==='handoff-live')),
      '通信条件不符')
  }
  return calls.length
}
