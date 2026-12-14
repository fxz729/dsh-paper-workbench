// Render the real reader and preview with two editions of an original teaching note.
const {chromium}=require('playwright'),{start}=require('./demo-fixture.cjs')
const {writeFile,mkdir}=require('node:fs/promises'),{join}=require('node:path'),assert=require('node:assert/strict')
const dir=process.env.DPR_SHOTS||'artifacts/gallery'
const note=(zh)=>`<html lang="${zh?'zh':'en'}"><meta charset="utf-8"><style>
@page{size:640px 875px;margin:0}
body{margin:0;font:17px/1.65 Georgia,"SimSun",serif;color:#233239}
section{height:875px;padding:46px 48px;box-sizing:border-box;break-after:page}
header{font:600 12px Arial,sans-serif;letter-spacing:1.8px;color:#286660;border-bottom:1px solid #648c84;padding-bottom:12px}
h1{font:bold 33px/1.3 Georgia,"SimSun",serif;margin:28px 0 14px;color:#193e40}
h2{font-size:21px;margin:26px 0 6px}p{margin:7px 0 15px}aside{background:#edf5f2;padding:17px 20px;border-left:3px solid #367e73}
b{color:#1c5a53}table{font:15px/1.7 Georgia,"SimSun",serif;border-collapse:collapse;width:100%;margin:18px 0;border-top:1.4px solid #496d6b;border-bottom:1.4px solid #496d6b}td,th{text-align:left;padding:7px 9px}th{border-bottom:1px solid #a4b9b6}
</style><section><header>RESEARCH NOTES　　 /　　 01　　　　　　　　　 METHODS</header>
<h1>${zh?'如何核对论文中的证据':'Checking a paper’s evidence'}</h1>
<aside>${zh?'<b>摘要　</b> 重读一项研究时，先找出决定结论的比较对象。本例用一组模拟数据，说明为什么报告百分比变化时应同时记录基准值。':'<b>Abstract. </b> Start with the comparison behind a claim. This example uses simulated data to show why a percentage change needs a baseline.'}</aside>
<h2>${zh?'1　先确认比较基准':'1　Identify the baseline'}</h2>
<p>${zh?'设想两组读者在不同条件下完成同一项检索任务。两组读者的平均用时都缩短了六分钟，但相对各自基准用时的改善幅度并不相同。':'Two groups of readers complete the same search task under different conditions. Both reduce their mean search time by six minutes, but the relative improvement depends on each group’s starting point.'}</p>
<table><tr>${(zh?['读者组','初始用时','复测用时','降幅']:['Group','Baseline','Follow-up','Reduction']).map(a=>'<th>'+a+'</th>').join('')}</tr>
${[['A',24,18,25],['B',15,9,40]].map(([g,a,b,c])=>'<tr><td>'+g+'</td><td>'+a+(zh?' 分钟':' min')+'</td><td>'+b+(zh?' 分钟':' min')+'</td><td>'+c+'%</td></tr>').join('')}</table>
<p>${zh?'A 组从 24 分钟降到 18 分钟，降幅为 25%。B 组从 15 分钟降到 9 分钟，降幅为 40%。只摘录百分比，很容易遗漏两组用时减少量相同这一事实。':'Group A went from 24 to 18 minutes, a 25% reduction. Group B went from 15 to 9 minutes, a 40% reduction. Quoting percentages alone can obscure the identical absolute change.'}</p>
<h2>${zh?'2　记录结论的边界':'2　Record the limits of the claim'}</h2><p>${zh?'若缺少随机分组和样本量信息，这张表只能描述这两组读者的表现。':'Without information on assignment and sample size, the table describes only the readers observed.'}</p></section>
<section><header>RESEARCH NOTES　　 /　　 02　　　　　　　　　 METHODS</header><h1>${zh?'从摘录回到原文':'From a note back to its source'}</h1><p>${zh?'在笔记中保留表格编号、页码和指标单位。重读时，逐一检查原文数字与推论。':'Keep the table number, page number and unit of measurement together. When you return, verify the figures and the inference independently.'}</p></section></html>`
;(async()=>{
 await mkdir(dir,{recursive:true})
 const f=await start()
 let browser
 try{
  browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||(process.platform==='win32'?'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe':undefined)})
  const p=await browser.newPage({viewport:{width:1376,height:936},serviceWorkers:'block'})
  p.setDefaultTimeout(15000)
  const paper=f.runtime.catalog.resolvePaper({paperId:f.paperId})
  const {editionPaths}=await import('../src/translation-languages.js')
  for(const zh of [false,true]){
   await p.setContent(note(zh))
   await writeFile(zh?editionPaths(paper,'zh')[0]:paper.pdfPath,await p.pdf({preferCSSPageSize:true,printBackground:true}))
  }
  await p.route('**/*',r=>[f.origin,'null'].includes(new URL(r.request().url()).origin)?r.continue():r.abort())
  const shot=async name=>{await p.mouse.move(0,0);await p.evaluate(()=>document.fonts.ready);await p.screenshot({path:join(dir,name+'.png'),animations:'disabled'})}
  await p.goto(f.origin+'/paper-reader/?dock=1&paperId='+paper.paperId)
  await p.locator('#pdf-pages .textLayer').first().waitFor()
  const menu=p.locator('#dock-reader-more>summary')
  await menu.click();await p.locator('#split-toggle').click()
  await p.waitForFunction(()=>document.querySelector('#pdf-pages-zh .textLayer')?.textContent.includes('证据'))
  if(await p.locator('#dock-reader-more[open]').count())await menu.click()
  await p.waitForFunction(()=>['#pdf-pages','#pdf-pages-zh'].every(k=>document.querySelector(k+' .page')?._dprPainted))
  await shot('parallel-reading')
  await p.locator('#pdf-pages').hover();await p.mouse.wheel(0,850)
  await p.waitForFunction(()=>document.querySelector('#pdf-pane-zh').scrollTop>150)
  await p.goto(f.origin+'/paper-reader/batch')
  await p.locator('#translation-filter:enabled').selectOption('all')
  await p.locator('.paper-preview').filter({hasText:'阅读工作流'}).first().click()
  await p.locator('.look-sheet[data-page="1"] canvas').waitFor()
  await p.waitForFunction(()=>document.querySelector('.look-sheet canvas')?.width>400)
  await p.waitForFunction(()=>!document.querySelector('#papers').textContent.includes('语言待核对'),null,{timeout:3500}).catch(()=>{});await shot('translation-preview')
  assert.deepEqual(f.paid,[]);console.log('GALLERY_OK')
 }finally{await browser?.close();await f.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
