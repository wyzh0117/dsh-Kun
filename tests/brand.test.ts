import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, globSync } from 'node:fs'
import ts from 'typescript'
import { connectLocale, dictionaries, localeTag, t, uiMessage } from '../src/client/i18n.js'
import manifest from '../package.json' with {type:'json'}

test('Kun public metadata and supplied vector preserve package identity',()=>{
  assert.equal(manifest.name,'dsh-kun')
  assert.equal(manifest.icon,'media/brand/Kun-auto.svg')
  assert.ok(manifest.files.includes(manifest.icon))
  assert.ok(readFileSync('README.md','utf8').includes(manifest.icon))
  const logo=readFileSync(manifest.icon,'utf8')
  assert.match(logo,/fill="currentColor"/)
  assert.match(logo,/light-dark\(#181818, #ffffff\)/)
  assert.match(logo,/prefers-color-scheme: dark/)
  assert.match(logo,/viewBox="0 0 1280 1280"/)
  for(const lang of ['en','zh']) assert.equal(JSON.parse(readFileSync('locale/'+lang+'.json','utf8')).meta.title,'Kun')
  const source=readFileSync('src/client/index.tsx','utf8')
  assert.match(source,/const panel = 'kun'/)
  assert.match(source,/id: panel, label: 'Kun'/)
  assert.match(source,/const workflowTab = 'kun-workflows'/)
  assert.match(source,/fill="currentColor".*d=\{KUN_PATH\}/)
})

test('translation dictionaries agree and every static Chinese call has English text',()=>{
  const seen=new Map<string,string>()
  const fields=(s:string)=>s.match(/\{\d+\}/g)?.sort()??[]
  for(const dict of dictionaries) for(const [key,value] of Object.entries(dict)){
    if(seen.has(key)) assert.equal(value,seen.get(key),key)
    assert.ok(value.length,key)
    assert.doesNotMatch(value,/\p{Script=Han}/u)
    assert.deepEqual(fields(value),fields(key),key)
    seen.set(key,value)
  }
  for(const path of globSync('src/{client,requests,workflow,memory,sources}/*.{ts,tsx}')){
    const source=ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true)
    function visit(n:ts.Node){
      if(ts.isCallExpression(n)&&['tr','t'].includes(n.expression.getText(source))){
        const key=n.arguments[0]
        if(key&&ts.isStringLiteralLike(key)&&/\p{Script=Han}/u.test(key.text))
          assert.ok(seen.has(key.text),path+' '+key.text)
      }
      ts.forEachChild(n,visit)
    }
    visit(source)
  }
})

test('live locale uses English fallback and preserves user content literally',()=>{
  let active='zh'
  const disconnect=connectLocale({getSnapshot:()=>({active})})
  try {
    const name='中文 Kun {0} $& /path'
    assert.equal(t('任务收件箱'),'任务收件箱')
    for(active of ['en','fr','ja']){
      assert.equal(localeTag(),'en-US')
      assert.equal(t('任务收件箱'),'Task inbox')
      assert.equal(t('暂时不用'),'Not now')
      assert.equal(uiMessage('上游缺少所选交付，未派发 · '+name),'Missing upstream delivery. Nothing was assigned · '+name)
      assert.equal(uiMessage(name),name)
    }
    active='zh-CN'
    assert.equal(t('工作流'),'工作流')
  } finally { disconnect() }
})
