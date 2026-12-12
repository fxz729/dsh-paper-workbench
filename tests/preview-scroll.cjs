'use strict';
// Real PDF.js in an isolated page. The demo shell uses temporary self-authored
// documents. No session, model or external URL is used to render the preview.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{start}=require('./demo-fixture.cjs');
function manyPages(total){
 const objects=[],add=value=>{objects.push(value);return objects.length;},kids=[];
 add('<< /Type /Catalog /Pages 2 0 R >>');add('');add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
 for(let n=1;n<=total;n++){
   const h=n%5===0?450:820;
   const stream='BT /F1 22 Tf 40 '+(h-48)+' Td (Preview sample, page '+n+') Tj ET\n%'+('sample'.repeat(800))+'\n';
   const content=add('<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream');
   kids.push(add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 '+h+'] /Resources << /Font << /F1 3 0 R >> >> /Contents '+content+' 0 R >>'));
 }
 objects[1]='<< /Type /Pages /Count '+total+' /Kids ['+kids.map(id=>id+' 0 R').join(' ')+'] >>';
 let pdf='%PDF-1.7\n';
 const offsets=[];
 for(const [i,object] of objects.entries()){
   offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
 }
 const start=pdf.length;
 pdf+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.map(at=>String(at).padStart(10,'0')+' 00000 n \n').join('')+
   'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
 return Buffer.from(pdf,'ascii');
}
async function run(){
 const f=await start(),errors=[],ranges=[];
 let browser;
 try{
   const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&fs.existsSync(p));
   browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
   const page=await browser.newPage({viewport:{width:1100,height:780},serviceWorkers:'block'});
   page.setDefaultTimeout(10000);
   page.on('pageerror',e=>errors.push(e.message));
   const long=manyPages(128);
   await page.route('**/*',route=>{
     const req=route.request(),u=new URL(req.url());
     if(u.origin!==f.origin&&!['blob:','data:'].includes(u.protocol)){errors.push('unexpected external URL');return route.abort();}
     if(!u.pathname.endsWith('/api/pdf')||u.searchParams.get('paperId')!==f.paperId)return route.continue();
     const range=req.headers().range,headers={'content-type':'application/pdf','accept-ranges':'bytes'};
     if(!range)return route.fulfill({headers,body:long});
     const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(range);
     const start=Number(a),end=Math.min(Number(b),long.length-1);
     ranges.push([start,end]);
     return route.fulfill({status:206,headers:{...headers,'content-range':'bytes '+start+'-'+end+'/'+long.length},body:long.subarray(start,end+1)});
   });
   const shots=process.env.DPR_SHOTS;
   const shot=async name=>{if(shots)await page.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});};
   await page.goto(f.origin+'/paper-reader/batch');
   await page.locator('#translation-filter:enabled').waitFor();
   await page.locator('#translation-filter').selectOption('all');
   const open=page.locator('.paper-preview').filter({hasText:'阅读工作流'}).first();
   const field=page.locator('#look-input'),area=page.locator('#look-page');
   const sync=async n=>{
     await page.waitForFunction(expected=>document.getElementById('look-input').value===String(expected),n);
     await page.locator('.look-sheet[data-page="'+n+'"] canvas').waitFor();
     assert.ok(await area.locator('.look-sheet').count()<=8);
   };
   const jump=async n=>{await field.fill(String(n));await field.press('Enter');};
   const started=performance.now();
   await open.click();await sync(1);
   const firstPageMs=Math.round(performance.now()-started);
   assert.equal(await page.locator('#look-info').textContent(),'/ 128');
   assert.ok((await area.evaluate(el=>el.scrollHeight))>50000);
   await area.hover();await page.mouse.wheel(0,1020);await sync(2);
   await jump(65);await sync(65);
   await page.locator('#look-next').click();await sync(66);
   await page.locator('#look-prev').click();await sync(65);
   await shot('continuous-preview');
   await page.keyboard.press('PageDown');await sync(66);
   await page.keyboard.press('PageUp');await sync(65);
   await page.setViewportSize({width:390,height:660});
   await page.waitForFunction(()=>document.querySelector('.look-sheet')?.clientWidth<390);
   await sync(65);
   assert.equal(await area.evaluate(el=>el.scrollWidth-el.clientWidth),0);
   await jump(999999);await sync(128);
   await area.press('Home');await sync(1);
   await area.press('End');await sync(128);
   await jump('invalid');await sync(128);
   await jump(24);await jump(99);await jump(7);await sync(7);
   await page.keyboard.press('Escape');
   await page.locator('#quick-look').waitFor({state:'hidden'});
   await page.waitForFunction(()=>!document.querySelector('#look-page canvas'));
   await open.click();await sync(1);
   await page.locator('#look-close').click();
   await page.locator('.paper-preview').filter({hasText:'证据检查清单'}).first().click();
   await sync(1);assert.equal(await page.locator('#look-info').textContent(),'/ 3');
   await page.locator('#look-close').click();
   assert.ok(ranges.length>0,'large PDF preview uses range requests');
   assert.deepEqual(errors,[]);assert.deepEqual(f.blocked,[]);assert.deepEqual(f.paid,[]);
   console.log('PREVIEW_SCROLL_OK',JSON.stringify({pages:128,firstPageMs,rangeRequests:ranges.length,errors,paidCalls:0}));
 }catch(error){console.error({errors,ranges});throw error;}
 finally{await browser?.close();await f.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
