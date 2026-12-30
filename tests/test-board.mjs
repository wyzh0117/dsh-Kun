// Run with "node test-board.mjs" in the exercise directory (requires Playwright
// Chromium). With no arguments this is the complete interactive acceptance test.
import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function verifyBoard({path='board.html',out,staticOnly=false}={}) {
  const html=await readFile(path,'utf8')
  const sha256=createHash('sha256').update(html).digest('hex')
  const proof={sha256,started:Date.now(),offline:true,staticOnly,passed:false}
  const browser=await chromium.launch({headless:true,env:{HOME:process.env.HOME,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR}})
  try {
    const page=await browser.newPage({viewport:{width:1000,height:680},locale:'zh-CN',offline:true,serviceWorkers:'block'})
    page.setDefaultTimeout(3500)
    await page.route('**/*',r=>r.abort())
    const errors=[]
    page.on('pageerror',error=>errors.push(error.name))
    await page.setContent(html,{waitUntil:'domcontentloaded'})
    const data=()=>page.evaluate(()=>{
      const items=Array.from(document.querySelectorAll('[data-task]')).map(row=>({
        id:row.dataset.task,text:row.innerText.trim(),status:row.querySelector('.status')?.innerText.trim()
      }))
      const done=document.getElementById('done')?.innerText.trim()
      return {items,done}
    })
    const capture=async label=>{
      if (!out) return
      await mkdir(out,{recursive:true})
      await page.screenshot({path:resolve(out,label+'.png'),animations:'disabled'})
    }
    const check=(values,expected)=>{
      const faults=[]
      if (values.items.length!==3) faults.push('应有三行任务')
      for (const [i,id] of ['T1','T2','T3'].entries()) {
        const row=values.items.find(item=>item.id===id)
        if (!row || !row.text.includes(id) || row.status!==expected[i]) faults.push(id+' 预期 '+expected[i]+'，实际 '+(row?.status??'未显示'))
      }
      if (values.done!==expected[3]) faults.push('完成数预期 '+expected[3]+'，实际 '+(values.done??'未显示'))
      return faults
    }
    proof.before=await data()
    await capture('before')
    const faults=check(proof.before,['待办','进行中','完成','1'])
    if (!faults.length && !staticOnly) {
      await page.locator('[data-task="T1"]').click()
      await page.waitForFunction(()=>document.getElementById('done')?.innerText.trim()==='2',null,{timeout:1250}).catch(()=>{})
      proof.after=await data()
      await capture('after')
      faults.push(...check(proof.after,['完成','进行中','完成','2']))
      for(const id of ['T2','T3']) if (proof.before.items.find(x=>x.id===id).text!==proof.after.items.find(x=>x.id===id)?.text)
        faults.push(id+' 不应变化')
    }
    if (errors.length) faults.push('页面脚本异常 '+errors.join(','))
    proof.passed=!faults.length
    proof.result=faults.join('。') || (staticOnly ? '三条数据和完成数正确' : '点击 T1 后待办变完成，完成数从 1 变为 2，T2、T3 未改变')
  } finally {
    await browser.close()
    if (out) {
      await mkdir(out,{recursive:true})
      await writeFile(resolve(out,'check.json'),JSON.stringify(proof,null,2)+'\n')
    }
  }
  return proof
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const proof=await verifyBoard({out:'checks/'+Date.now()})
    console.log((proof.passed?'PASS':'FAIL')+' · '+proof.result+' · SHA256 '+proof.sha256)
    if (!proof.passed) process.exitCode=1
  } catch(error) {
    console.error('ERROR · 测试未完成 · '+error.name+' '+String(error.message).split('\n')[0].replaceAll(process.cwd(),'<project>'))
    process.exitCode=2
  }
}
