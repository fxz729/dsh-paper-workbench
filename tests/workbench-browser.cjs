'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {chromium}=require('playwright'),{start}=require('./demo-fixture.cjs')
;(async()=>{
 const f=await start(),errors=[]
 let browser
 try{
 const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync)
 browser=await chromium.launch({headless:true,executablePath})
 const page=await browser.newPage({viewport:{width:1160,height:732}})
 const shot=async name=>{
   if(!process.env.DPR_SHOTS)return
   const old=page.viewportSize()
   await page.setViewportSize({width:1160,height:name==='enrich'?894:name==='reading'?986:732})
   try{
     if(name==='batch'){
       await page.locator('#papers .paper-preview').first().waitFor()
       await page.waitForFunction(()=>!document.getElementById('queue-list').textContent.includes('加载'))
     }
     await page.mouse.move(1,1)
     await page.evaluate(async()=>{
       await document.fonts.ready
       await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished))
       await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
     })
     await page.screenshot({animations:'disabled',path:path.join(process.env.DPR_SHOTS,name+'.png')})
   }finally{await page.setViewportSize(old)}
 }
 page.setDefaultTimeout(8000)
 page.on('pageerror',e=>errors.push(e.message))
 await page.goto(f.origin+'/paper-reader/batch?settings=reading')
 const click=s=>page.locator(s).click()
 await click('[data-theme-option=iris]');await click('#opt-pick')
 assert.equal(await page.evaluate(()=>localStorage.getItem('dpr.hideLibraryPicker')),'1')
 await shot('reading')
 await click('[data-dpr-settings-tab=enrichment]')
 await page.locator('#e-pieces .name-piece').first().waitFor()
 await page.locator('#e-format').selectOption('critique')
 await page.locator('#e-length').selectOption('long')
 await click('[value=keywords]');await click('[aria-label=左移年份]');await click('[aria-label=移除姓名]')
 await click('#e-save');await page.locator('#e-status').filter({hasText:'已保存'}).waitFor()
 await page.evaluate(()=>document.querySelector('#e-format').value='points')
 await click('#e-reload');await page.waitForFunction(()=>document.querySelector('#e-format').value==='critique')
 assert.equal(await page.locator('#e-example').textContent(),'示例　2025-开放数据与研究复现.pdf')
 await shot('enrich')
 await page.locator('#e-scope').selectOption('all');await click('#e-repair')
 await page.locator('#e-list label').first().waitFor()
 await click('#e-all');await click('#e-start');await click('#decline')
 await click('[data-dpr-settings-tab=translation]')
 await click('#service-parser')
 await page.locator('#parse-info').filter({hasText:'内置'}).waitFor()
 await page.locator('#parser-mode').selectOption('cloud')
 assert.ok(await page.locator('#cloud-key').isVisible())
 await click('[data-dpr-settings-tab=reading]')
 await click('#dpr-settings-back')
 await page.locator('.paper-preview').first().waitFor()
 const t=performance.now()
 await click('.paper-preview >> nth=0');await page.locator('#look-page canvas').first().waitFor()
 console.log('preview ms',Math.round(performance.now()-t))
 await shot('look');await click('#look-close')
 await click('[data-batch-page=automation]')
 await page.locator('#auto-target').selectOption('ja')
 await click('#save-pair');await page.locator('#auto-info').filter({hasText:'已保存'}).waitFor()
 await page.reload()
 await page.waitForFunction(()=>document.getElementById('target').value==='ja')
 await shot('batch')
 for(const w of [360,580,880,1160]){
   await page.setViewportSize({width:w,height:715})
   await click('#dpr-settings-open')
   for(const tab of ['reading','enrichment','translation','data']){
     await click('[data-dpr-settings-tab='+tab+']')
     if(tab==='translation'){
       await click('#service-parser')
       assert.ok(await page.locator('#parser-mode').isVisible())
       const parserOverflow=await page.locator('[data-dpr-settings-section=translation]').evaluate(s=>s.scrollWidth-s.clientWidth)
       assert.ok(parserOverflow<3,'parser '+w+' overflow '+parserOverflow)
       await click('#service-translation')
     }
     const diff=await page.locator('[data-dpr-settings-section='+tab+']').evaluate(s=>s.scrollWidth-s.clientWidth)
     assert.ok(diff<3,tab+' '+w+' overflow '+diff)
   }
   await click('#dpr-settings-back')
 }
 assert.deepEqual(errors,[])
 assert.equal(f.paid.length,0)
 assert.equal(f.blocked.length,0)
 console.log('SETTINGS_OK')
 }finally{await browser?.close();await f.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1})
