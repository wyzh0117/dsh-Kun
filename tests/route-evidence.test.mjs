import test from 'node:test'
import pkg from '../package.json' with {type:'json'}
import assert from 'node:assert/strict'
import {groupHash,verifyRouteEvidence} from '../scripts/verify-routes.mjs'
import {realCases} from '../scripts/real-cases.mjs'
import {suites} from '../scripts/web-suites.mjs'
import {taskRows,trail} from './cloud-evidence.mjs'
import {route,muse} from './cloud-profile.mjs'

test('model switch evidence preserves ticket receipts and filters files without exposing raw task bodies',()=>{
  const [row]=taskRows([{id:'next',sessionId:'same',ticketId:'original',continues:'first',acceptedSeq:7,
    text:'raw task body',modelSwitch:{restored:true},priorResults:[{evidence:{replySeq:4}}],
    evidence:{replySeq:9,files:[{kind:'link',seq:8},{kind:'files',seq:8,path:'report.md',size:42,digest:'abc'}]}}])
  assert.deepEqual([row.sessionId,row.ticketId,row.continues,row.acceptedSeq,row.reply],['same','original','first',7,9])
  assert.deepEqual(row.prior,[4])
  assert.equal(row.modelSwitch.restored,true)
  assert.deepEqual(row.files,[{seq:8,path:'report.md',size:42,digest:'abc'}])
  assert.equal('text' in row,false)
})

test('evidence rejects a probe substituted for the task, missing wire fields, route drift, or incomplete cleanup',()=>{
  const scenario=realCases('12345678').find(c=>c.key==='natural-isolated')
  const id='session-example'
  const group=groupHash(id)
  const p={host:pkg.engines.dsh.split(' || ')[0],cleaned:true,preset:'ptc',model:'remote',build:'example',group:'isolated',
    loads:[{version:pkg.version,build:'example'}],result:'PASS',communicationVisible:{a:true,b:true},
    metrics:{requests:[{sessionId:id,provider:route.provider,model:route.model,effort:'max',api:'chat/completions',
      groupHash:group,headerEvents:1,usage:{outputTokens:1},finished:{turn:1,step:1},finish:'stop',
      transport:[{api:'chat/completions',chunks:1,sessionHash:group,model:route.model,effort:'max',status:200}]}]}}
  assert.equal(verifyRouteEvidence(p,scenario),1)
  assert.throws(()=>verifyRouteEvidence(p,scenario,'1.0.1-example'))
  const next=structuredClone(p)
  next.loads[0].version='1.0.1-example'
  assert.equal(verifyRouteEvidence(next,scenario,'1.0.1-example'),1)
  assert.throws(()=>verifyRouteEvidence(next,scenario))
  for (const change of [
    p=>{p.host='unsupported'},p=>{p.cleaned=false},p=>{p.preset='standard'},p=>{p.interventions=['help']},p=>{p.loads[0].version='old'},
    (_,r)=>{r.transport=[]},(_,r)=>{r.sessionId='other'},(_,r)=>{r.headerEvents=0},
    (_,r,t)=>{t.sessionHash='other'},(_,r,t)=>{t.status=403},(_,r,t)=>{t.model=muse.model},
    (_,r,t)=>{t.effort='high'},(_,r,t)=>{t.api='responses'},(_,r,t)=>{t.chunks=0},
    (_,r,t)=>{r.effort=t.effort='high'},(_,r,t)=>{r.provider=muse.provider;r.model=t.model=muse.model;r.api=t.api='responses'},
    p=>{p.communicationVisible.b=false},
  ]) {
    const altered=structuredClone(p),[r]=altered.metrics.requests
    change(altered,r,r.transport[0])
    assert.throws(()=>verifyRouteEvidence(altered,scenario))
  }
})

test('handoff preserves opaque access as unverified even next to a harmless name listing',()=>{
  const command=c=>trail([{seq:1,type:'tool/ptc-dispatch',data:{name:'bash',arguments:{command:c}}}])[0]?.fixtureCommand
  for(const c of ['pwd && ls -la','find . -maxdepth 2 -type f | head -20','cat ./tariff.csv'])
    assert.equal(command(c),c)
  for(const c of ['find .. -type f','find . -exec cat {} +','ls -la && cat other.csv','ls -la | grep word',
    'cat ./tariff.csv; env','cat ../tariff.csv','find . -L','pwd && ls -la && find . | xargs cat'])
    assert.equal(command(c),undefined)
})

test('all real case directories and Web suite names are unique',()=>{
  const real=realCases('12345678')
  assert.equal(new Set(real.map(c=>c.key)).size,real.length)
  assert.equal(new Set(suites.map(c=>c[0])).size,suites.length)
  for (const group of ['isolated','open']) assert.equal(real.filter(c=>c.group===group).length,9)
})
