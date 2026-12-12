'use strict';
// Finite public release demonstration. Only owned synthetic data; no model, credential or production profile access.
const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{start,inputs,digest}=require('./demo-fixture.cjs');
const root=path.resolve(__dirname,'..'),images=path.join(root,'artifacts/ui-tests');
async function run(){
 const report={pass:false,startedAt:new Date().toISOString(),inputs:inputs(),inputsStable:false,resourcesClosed:false,cases:[],screenshots:[],externalNetwork:[],pageErrors:[],realPaidCalls:0};let fixture,browser,page;
 const deadline=setTimeout(()=>{report.deadlineExceeded=true;void browser?.close();},150000);
 const shot=async(name,target=page)=>{const file=path.join(images,name);await target.screenshot({path:file,animations:'disabled'});report.screenshots.push('artifacts/ui-tests/'+name);};
 const check=async(name,fn)=>{const at=Date.now();try{const result=await fn();report.cases.push({name,pass:true,ms:Date.now()-at,...result});}catch(e){report.cases.push({name,pass:false,ms:Date.now()-at,error:String(e.message).replace(/https?:\/\/\S+/g,'[demo-origin]').slice(0,600)});}};
 try{
  await fsp.mkdir(images,{recursive:true});fixture=await start();report.scope=fixture.scope;
  const exe=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&fs.existsSync(p));
  browser=await chromium.launch({headless:true,...(exe?{executablePath:exe}:{})});const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,reducedMotion:'reduce',serviceWorkers:'block'});
  await context.route('**/*',route=>{const u=new URL(route.request().url());if(![fixture.origin].includes(u.origin)&&!['blob:','data:'].includes(u.protocol)){report.externalNetwork.push(u.origin);return route.abort();}return route.continue();});
  await context.routeWebSocket('**/*',socket=>{report.externalNetwork.push('websocket');socket.close();});
  page=await context.newPage();page.setDefaultTimeout(12000);page.setDefaultNavigationTimeout(20000);page.on('pageerror',e=>report.pageErrors.push(String(e.message).slice(0,200)));
  await check('self-authored-three-page-PDF-and-production-reader',async()=>{
   await page.goto(fixture.origin+'/demo');const reader=page.frameLocator('#demo-reader');await reader.locator('#page-total').filter({hasText:'/ 3'}).waitFor();await reader.locator('#pdf-pages .page canvas').first().waitFor();await page.locator('[data-dpr-library-kind="paper"]').filter({hasText:'阅读工作流'}).waitFor();
   await reader.locator('.dpr-ink-toggle').click();
   await reader.locator('#dpr-pdf-toolbar').waitFor();
   assert.equal(await reader.locator('.dpr-ink-license,[data-reader-set=ink]').count(),0);
   await reader.locator('.dpr-ink-toggle').click();
   assert.equal(await reader.locator('#pdf-pages .page').count(),3);await shot('workbench.png');return {pdfPages:3,productionTree:true,libraryAnnotations:true};
  });
  await check('dock-fullscreen-keeps-the-PDF-and-compact-controls',async()=>{
   const dock=await context.newPage();
   dock.setDefaultTimeout(6000); dock.on('pageerror',e=>report.pageErrors.push(String(e.message).slice(0,200)));
   try{
    await dock.goto(fixture.origin+'/demo');
    const source=await fsp.readFile(path.join(root,'lib/client.js'),'utf8');
    await dock.evaluate(({source,paperId})=>{
     document.body.innerHTML='<section id="test-dock" data-sidebar-right-panel="dock"><div id="test-anchor"></div></section>';
     const style=document.createElement('style');style.textContent='#test-dock{position:fixed;inset:45px 0 0 auto;width:min(550px,100vw);--dsh-dockkit-dock-layer:10;z-index:var(--dsh-dockkit-dock-layer);background:white}#test-dock[data-sidebar-right-panel=fullscreen]{width:80vw;--dsh-dockkit-dock-layer:40}#test-anchor{position:absolute;inset:28px 0 0}';document.head.append(style);
     const sessionId='demo-workspace',id='test-tab',ref={paperId,topic:'研究资料',name:'阅读工作流'};
     const create=Function(source.slice(source.indexOf('function dprDockReaderSource'),source.indexOf('function dprSessionPaper'))+';return createDprDockReading')();
     const tab={id,kind:'dpr-dock-reader',contentId:'sidebar://dpr-dock-reader/'+crypto.randomUUID(),navigation:{params:{...ref,workspaceSessionId:sessionId}}};
     const reading=create({tabsIn:()=>[tab],mounted:{getSnapshot:()=>sessionId},registerCloseHandler:()=>()=>{}});
     reading.mountPage(sessionId,id,ref,'/paper-reader/?paperId='+paperId+'&variant=orig&dock=1&workspaceSessionId='+sessionId,()=>document.getElementById('test-anchor'));
     void reading.visible(sessionId,id,true);
    },{source,paperId:fixture.paperId});
    const frame=dock.frameLocator('[data-dpr-dock-frame]');
    await frame.locator('#pdf-pages .page canvas').first().waitFor();
    await frame.locator('#page-input').fill('2');
    await frame.locator('#page-input').press('Enter');
    await frame.locator('#page-input').evaluate(el=>el.blur());
    await frame.locator('body').evaluate(()=>{window.__dockReadingMarker=true;});
    const checkTop=()=>dock.waitForFunction(()=>{
     const anchor=document.getElementById('test-anchor').getBoundingClientRect();
     const frame = document.elementFromPoint(anchor.left+20,anchor.top+70); return frame?.hasAttribute('data-dpr-dock-frame') && Math.abs(frame.getBoundingClientRect().width-anchor.width)<1;
    },{}, {timeout:3000});
    await checkTop();
    await dock.locator('#test-dock').evaluate(el=>el.dataset.sidebarRightPanel='fullscreen');
    await checkTop();
    assert.equal(await frame.locator('body').evaluate(()=>window.__dockReadingMarker),true);
    assert.equal(await frame.locator('#page-input').inputValue(),'2');
    await dock.locator('#test-dock').evaluate(el=>el.dataset.sidebarRightPanel='dock');
    await checkTop();
    assert.equal(await frame.locator('body').evaluate(()=>window.__dockReadingMarker),true);
    await frame.locator('.dpr-ink-toggle').waitFor();
    const chromeHeight=await frame.locator('#main').evaluate(el=>el.getBoundingClientRect().top);
    assert.ok(chromeHeight<=72,'collapsed tool rail should keep the PDF close to the top: '+chromeHeight);
    await frame.locator('.dpr-ink-toggle').filter({hasText:'展开笔记工具'}).click();
    await frame.locator('#dpr-pdf-toolbar').waitFor();
    assert.equal(await dock.evaluate(()=>localStorage.getItem('dpr.reader.notes-expanded')),'1');
    await frame.locator('.dpr-ink-toggle').filter({hasText:'收起笔记工具'}).click();
    await frame.locator('#dpr-pdf-toolbar').waitFor({state:'hidden'});
    await frame.locator('#annotation-open').click();
    await frame.locator('#annotation-panel').waitFor();
    await frame.locator('#annotation-close').click();
    await frame.locator('#annotation-panel').waitFor({state:'hidden'});
    await frame.locator('.dpr-ink-toggle').click();
    await frame.locator('#dpr-pdf-toolbar').waitFor();
    await frame.locator('.dpr-ink-toggle').click();
    assert.equal(await frame.locator('#main').evaluate(el=>el.getBoundingClientRect().top),chromeHeight);
    await frame.locator('#dock-reader-more > summary').click();
    await frame.locator('#details-open').waitFor();
    await frame.locator('#find-open').click();
    await frame.locator('#find-input').waitFor();
    await frame.locator('#find-window-close').click();
    const key='dpr.reader.position.v1.'+fixture.paperId+'.orig';
    await frame.locator('#pdf-pane').evaluate(el=>{
     const page=origPageNode(2);
     el.scrollTop=page.offsetTop+Math.round(page.offsetHeight*.3);
    });
    const handle=await dock.locator('[data-dpr-dock-frame]').elementHandle(), inner=await handle.contentFrame();
    await inner.waitForFunction(key=>{const row=JSON.parse(localStorage.getItem(key));return row?.page===2&&row.ratio>.15;},key);
    const stableRatio=await inner.evaluate(key=>JSON.parse(localStorage.getItem(key)).ratio,key);
    await inner.goto(inner.url());
    await frame.locator('#pdf-pages .page canvas').first().waitFor();
    await frame.locator('#page-input').waitFor();
    assert.equal(await frame.locator('#page-input').inputValue(),'2');
    assert.equal(await frame.locator('body').evaluate(()=>window.__dockReadingMarker),undefined);
    await inner.waitForFunction(stableRatio=>{const pane=document.getElementById('pdf-pane'),page=origPageNode(2);return page&&Math.abs((pane.scrollTop-page.offsetTop)/page.offsetHeight-stableRatio)<.035;},stableRatio);
    await dock.setViewportSize({width:410,height:720});
    assert.equal(await frame.locator('#bar').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    return {fullscreenAndBack:true,retainedFrameAndPage:true,reopenedPage:2,restoredPageFraction:stableRatio,dockToolbarHeight:chromeHeight};
   }finally{await dock.close();}
  });
  await check('reading-preferences-outline-history-and-cited-excerpts',async()=>{
   const p=await context.newPage(),open=async id=>{
    await p.goto(fixture.origin+'/paper-reader/?dock=1&paperId='+id+'&workspaceSessionId=demo-workspace');
    await p.locator('#pdf-pages .page canvas').first().waitFor();
    await p.locator('.dpr-ink-toggle').waitFor();
   };
   p.on('pageerror',e=>report.pageErrors.push(e.message));
   try{
    p.setDefaultTimeout(4500);
    const b=fixture.runtime.catalog.listPapers().find(row=>row.paperId!==fixture.paperId).paperId;
    await open(b);await p.locator('#dpr-pdf-toolbar').waitFor({state:'hidden'});
    await p.locator('.dpr-ink-toggle').click();await p.locator('#dpr-pdf-toolbar').waitFor();
    await open(fixture.paperId);await p.locator('#dpr-pdf-toolbar').waitFor();
    await p.locator('.dpr-ink-toggle').click();await p.reload();await p.locator('.dpr-ink-toggle[aria-expanded=false]').waitFor();
    await p.locator('#pdf-pages .page canvas').first().waitFor();
    await p.locator('#page-input').fill('1');await p.locator('#page-input').press('Enter');
    const menu=()=>p.locator('#marks-menu>summary').click();
    await menu();await p.locator('[data-study-tab=outline]').click();
    await p.locator('#chapter-search').fill('checklist');
    await p.locator('#chapters button').filter({hasText:'checklist'}).click();
    const at=n=>p.waitForFunction(n=>document.querySelector('#page-input').value===String(n),n,{timeout:2500});
    await at(3);await p.keyboard.press('Alt+ArrowLeft');await at(1);
    await menu();await p.locator('#trail-next').click();await at(3);
    await p.keyboard.press('Alt+ArrowLeft');await at(1);
    const select=async()=>{
     const span=p.locator('#pdf-pages .page .textLayer span').filter({hasText:'A small library'}).first();
     await span.waitFor();
     await span.scrollIntoViewIfNeeded();
     const rect=await span.boundingBox();
     await p.mouse.move(rect.x+1,rect.y+rect.height/2);
     await p.mouse.down();
     await p.mouse.move(rect.x+rect.width-1,rect.y+rect.height/2,{steps:15});
     await p.mouse.up();
     await p.locator('#ask-clip').click();
    };
    await select();await select();
    await menu();await p.locator('[data-study-tab=clips]').click();
    assert.equal(await p.locator('#clips-list article').count(),1);
    await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.demoCopied=t}}}));
    await p.locator('#clips-copy').click();
    const text=await p.evaluate(()=>window.demoCopied);
    assert.match(text,/> A small library/);assert.match(text,/《阅读工作流》 · 原文 · 第 1 页/);
    await open(b);await menu();await p.locator('[data-study-tab=clips]').click();
    assert.equal(await p.locator('#clips-list article').count(),0);
    await open(fixture.paperId);await menu();await p.locator('[data-study-tab=clips]').click();
    await p.locator('#clips-list article').getByText('移除').click();
    assert.equal(await p.locator('#clips-list article').count(),0);
    await p.locator('#clips-undo').click();assert.equal(await p.locator('#clips-list article').count(),1);
    await menu();
    for(const width of [360,410,430,530,531,550,568,575,720,800,801,1100]){
      await p.setViewportSize({width,height:730});
      await p.waitForFunction(w=>innerWidth===w,width);
      for(const font of [13,14,16]){
        const fits=await p.evaluate(size=>{
         document.documentElement.style.setProperty('--reader-font',size+'px');
         document.querySelector('#page-total').textContent='/ 1200';
         const rows=[['#pager','.dock-reader-zoom','#marks-menu','#dock-reader-more>summary'],['.dpr-ink-toggle','#dpr-reader-modes','#dpr-pdf-actions']];
         return rows.every(selectors=>selectors.map(sel=>document.querySelector(sel).getBoundingClientRect()).every((r,i,rects)=>r.left>=0&&r.width>5&&r.right<=innerWidth&&Math.abs(r.top-rects[0].top)<7&&(!i||r.left>=rects[i-1].right-1)));
        },font);assert.ok(fits,'Toolbar overflow at '+width+' / '+font);
      }
    }
    return {restored:true,quickNavigation:true,excerptIsolation:true,widthFontCombinations:36};
   }finally{await p.close();}
  });
  await check('production-tree-creates-subcollection-and-note-survives-reload',async()=>{
   const parent=page.locator('[data-dpr-library-kind="topic"]').filter({hasText:'研究资料'}).first();await parent.click({button:'right'});await page.getByRole('menuitem',{name:'新建子库',exact:true}).click();await page.getByRole('textbox').fill('阅读计划');await page.getByRole('button',{name:'确定',exact:true}).click();
   const child=page.locator('[data-dpr-library-kind="topic"]').filter({hasText:'阅读计划'}).first();await child.waitFor();const entity=fixture.runtime.catalog.listCollections().find(c=>c.name==='阅读计划');assert(entity);assert.equal(entity.parentId,fixture.rootCollectionId);
   await child.click({button:'right'});await page.getByRole('menuitem',{name:'库备注',exact:true}).click();const frameEl=await page.locator('#dpr-paper-details-dialog iframe').elementHandle(),frame=await frameEl.contentFrame();
   const note='阅读目标：比较研究假设与证据质量。\n\n本周计划\n1. 精读原文，记录方法与局限。\n2. 保留来源文件，整理对照资料。\n3. 将下一步问题写入库备注。';
   await frame.locator('#editor').fill(note);await frame.locator('#save-local').click();await frame.locator('#status').filter({hasText:'已保存'}).waitFor();await frame.goto(frame.url());await frame.locator('#editor').waitFor();assert.equal(await frame.locator('#editor').inputValue(),note);assert.equal((await fixture.runtime.service.getDetails({collectionId:entity.collectionId})).metadata.note,note);
   await shot('library-management.png');await frame.locator('#close-panel').click();await page.locator('#dpr-paper-details-dialog').waitFor({state:'detached'});return {parentIdPreserved:true,noteSavedAndReloaded:true,contextMenu:true};
  });
  await check('real-service-import-never-overwrites-and-preserves-source',async()=>{
   const source=fixture.generated[2],sourceHash=digest(source),before=fixture.runtime.catalog.listPapers().length;
   const result=await fixture.runtime.service.importPdfs({collectionId:fixture.collectionId,sources:[{path:source,name:'方法比较'}],operationId:'public-demo-import'});assert(result.results.some(r=>r.created));
   const duplicate=await fixture.runtime.service.importPdfs({collectionId:fixture.collectionId,sources:[{path:source,name:'方法比较'}],operationId:'public-demo-import-again'});assert.equal(duplicate.results.some(r=>r.created),false);assert.equal(fixture.runtime.catalog.listPapers().length,before+1);assert.equal(digest(source),sourceHash);assert.equal(fixture.sourcePreserved(),true);
   const saved=fixture.runtime.catalog.listPapers().find(p=>p.name==='方法比较');assert.equal(digest(fixture.runtime.catalog.resolvePaper({paperId:saved.paperId}).pdfPath),sourceHash);await page.evaluate(()=>window.dispatchEvent(new Event('dpr:library-updated')));return {newPaperCount:1,duplicateCreated:0,sourceBytesPreserved:true};
  });
  await check('production-paper-details-render-safe-local-summary-and-default-off',async()=>{
   const details=await context.newPage();try{await details.goto(fixture.origin+'/paper-reader/paper-details.html?paperId='+fixture.paperId);await details.locator('#summary-content').filter({hasText:'公开演示'}).waitFor();assert.equal(await details.locator('#auto-summary').isChecked(),false);assert.equal(await details.locator('#auto-name').isChecked(),false);assert.equal(await details.locator('#collection-editor').isVisible(),false);await shot('paper-details.png',details);
    const current=await fixture.runtime.service.getDetails({paperId:fixture.paperId});const literal='字面安全测试 <img src=x onerror=window.demoInjected=1> & 保留文本';await fixture.runtime.service.updateDetails({paperId:fixture.paperId,revision:current.metadata.revision,summaryText:literal},'manual');await details.reload();await details.locator('#summary-content').filter({hasText:literal}).waitFor();assert.equal(await details.locator('#summary-content img').count(),0);assert.equal(await details.evaluate(()=>window.demoInjected),undefined);return {summarySource:'manual fictional text',literalHtmlSafe:true,automaticFlagsDefaultOff:true};
   }finally{await details.close();}
  });
  await check('production-batch-filter-selection-and-zero-paid-queue',async()=>{
   const batch=await context.newPage();try{await batch.goto(fixture.origin+'/paper-reader/batch');await batch.locator('#papers .paper input').first().waitFor();assert.equal(await batch.locator('#global-automation').isChecked(),false);assert.equal(await batch.locator('#automation-topics input:checked').count(),0);
    await batch.locator('#search').fill('方法比较');await batch.locator('#papers .paper').filter({hasText:'方法比较'}).waitFor();await batch.locator('#select-visible').click();assert.match(await batch.locator('#enqueue').textContent(),/1/);await batch.locator('#search').fill('证据');assert.match(await batch.locator('#enqueue').textContent(),/0/);await batch.locator('#search').fill('');await batch.locator('#translation-filter').selectOption('translated');assert.equal(await batch.locator('#papers input[data-paper]').count(),0);await batch.locator('#translation-filter').selectOption('all');await batch.locator('#papers .paper input').first().waitFor();assert.equal(fixture.paid.length,0);assert.equal(fixture.blocked.length,0);await shot('batch-translation.png',batch);return {searchClearsSelection:true,globalDefaultOff:true,collectionFlagsDefaultOff:true,queuePaidRequests:0};
   }finally{await batch.close();}
  });
  report.sourceBytesPreserved=fixture.sourcePreserved();report.realPaidCalls=fixture.paid.length;report.forbiddenRoutes=fixture.blocked.length;report.promptCalls=fixture.promptCalls.length;report.pass=report.cases.every(c=>c.pass)&&report.externalNetwork.length===0&&report.realPaidCalls===0&&report.promptCalls===0&&report.forbiddenRoutes===0;
 }catch(e){report.fatal=String(e.message).replace(/https?:\/\/\S+/g,'[demo-origin]').slice(0,500);}
 finally{
  let browserClosed=!browser;try{if(page&&!page.isClosed())await page.evaluate(()=>window.demoDispose?.()).catch(()=>{});await browser?.close();browserClosed=true;}catch{}
  report.cleanup=fixture?await fixture.close():{setupFailed:true};report.resourcesClosed=browserClosed&&Object.values(report.cleanup).every(Boolean);report.inputsStable=JSON.stringify(report.inputs)===JSON.stringify(inputs());report.pass=report.pass&&report.resourcesClosed&&report.inputsStable;report.finishedAt=new Date().toISOString();clearTimeout(deadline);
 }
 console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;return report;
}
module.exports={run};if(require.main===module)run().catch(e=>{console.error(JSON.stringify({fatal:'Public demo failed',errorClass:e.name}));process.exitCode=1;});
