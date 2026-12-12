'use strict';
// Real reader, PDF.js and OS pointer events in an isolated browser context.
// DPR_SELECTION_SAMPLE may point to a local two-column paper. It is supplied
// only as an in-memory browser response, never added to the catalog or logs.
const {chromium}=require('playwright');
const {existsSync}=require('node:fs');
const {readFile}=require('node:fs/promises');
const assert=require('node:assert/strict');
const {start}=require('./demo-fixture.cjs');

function columns() {
  const objects=[];
  const add=body=>objects.push(body);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('<< /Type /Pages /Kids [5 0 R 7 0 R] /Count 2 >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for(let i=1;i<=2;i++) {
    const lines=['BT /F 10 Tf 0 1 -1 0 14 120 Tm (Side note) Tj ET'];
    for(let n=0;n<29;n++) {
      for(const side of ['Left','Right']) {
        const x=side==='Left'?48:314;
        lines.push('BT /F 11 Tf '+x+' '+(574-19*n-(i===2&&side==='Right'?9:0))+' Td ('+side+' page '+i+' sample '+n+' demonstrates alignment.) Tj ET');
      }
    }
    const stream=lines.join('\n');
    const id=add('<< /Length '+Buffer.byteLength(stream)+' >>\nstream\n'+stream+'\nendstream');
    add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 612] /Resources << /Font << /F 3 0 R >> >> /Contents '+id+' 0 R >>');
  }
  let pdf='%PDF-1.7\n';
  const offsets=objects.map((obj,i)=>{const n=Buffer.byteLength(pdf);pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';return n;});
  const at=Buffer.byteLength(pdf);
  pdf+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+at+'\n%%EOF\n';
  return Buffer.from(pdf,'ascii');
}
async function run(){
  const fixture=await start();
  let browser, bytes=columns();
  const errors=[],ask=[],translations=[],marks=[];
  try {
    const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p));
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    const page=await browser.newPage({viewport:{width:1060,height:800},serviceWorkers:'block'});
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.name));
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.fixtureCopy=text;}}});
    });
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==fixture.origin && !['blob:','data:'].includes(url.protocol)){errors.push('external URL');return route.abort();}
      if(url.pathname.endsWith('/api/pdf'))return route.fulfill({status:200,contentType:'application/pdf',body:bytes});
      if(url.pathname.endsWith('/api/ask')){ask.push(req.postDataJSON());return route.fulfill({json:{ok:true,n:1,sessionId:'dpr-demo'}});}
      if(url.pathname.endsWith('/api/translate-selection')){translations.push(req.postDataJSON());return route.fulfill({json:{translation:'本机示例',formulaTotal:0}});}
      if(url.pathname.endsWith('/api/annotations')){
        if(req.method()==='POST')marks.push(req.postDataJSON().item);
        return route.fulfill({json:{version:'demo-'+marks.length,items:marks}});
      }
      if(url.pathname==='/paper-reader/'){
        const res=await route.fetch();
        return route.fulfill({response:res,body:(await res.text()).replace('name="dpr-annotations" content="optional"','name="dpr-annotations" content="ready"')});
      }
      return route.continue();
    });
    async function open(n) {
      await page.goto(fixture.origin+'/paper-reader/?dock=1&paperId='+fixture.paperId+'&page='+n);
      await page.waitForFunction(i=>document.querySelector('#pdf-pages .page[data-page="'+i+'"]')?._dprPainted,n);
      await page.waitForFunction(i=>{
        const el=document.querySelector('#pdf-pages .page[data-page="'+i+'"]'),pane=document.querySelector('#pdf-pane');
        const delta=el.getBoundingClientRect().top-pane.getBoundingClientRect().top;
        return delta>=-2&&delta<=20;
      },n);
      await page.waitForTimeout(150);
    }
    async function drag(a,b,ask=true) {
      await page.mouse.move(a.x,a.y);
      await page.mouse.down();
      await page.mouse.move(b.x,b.y,{steps:10});
      await page.mouse.up();
      if(ask)await page.locator('#ask-pop').waitFor();
    }
    const point=async (side,i,end=false,n=1)=>{
      const line=page.locator('#pdf-pages .page[data-page="'+n+'"] .textLayer span').filter({hasText:side+' page '+n+' sample '+i+' '}).first();
      const box=await line.boundingBox();
      assert.ok(box);
      return {x:end?box.x+box.width+3:box.x-1,y:box.y+box.height*.5};
    };
    const hit=()=>page.evaluate(()=>{
      const s=DprSelection.current(),pop=document.querySelector('#ask-pop').getBoundingClientRect();
      if(!s)return null;
      return {length:s.text.length,lines:s.rects.length,first:+s.startPage.dataset.page,last:+s.endPage.dataset.page,
        overlays:document.querySelectorAll('.dpr-precise-range').length,
        leftOnly:s.text.includes('Left')&&!s.text.includes('Right'),rightOnly:s.text.includes('Right')&&!s.text.includes('Left'),
        popupOk:pop.left>=0&&pop.top>=0&&pop.right<=innerWidth&&pop.bottom<=innerHeight,
        correctFocus:document.activeElement!==document.querySelector('#ask-input')};
    });
    await open(1);
    await drag(await point('Left',1),await point('Left',4,true));
    const left=await hit();
    assert.ok(left?.leftOnly&&left.lines===4&&left.overlays===4&&left.correctFocus&&left.popupOk);
    assert.ok(await page.evaluate(()=>{
      const data=new DataTransfer();
      document.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,cancelable:true}));
      return data.getData('text/plain')===DprSelection.current().text;
    }));
    const text=await page.evaluate(()=>DprSelection.current().text);
    await page.click('#ask-copy');
    assert.equal(await page.evaluate(()=>window.fixtureCopy),text);
    await page.fill('#ask-input','Explain this');
    await page.locator('#ask-input').dispatchEvent('keydown',{key:'Enter',isComposing:true});
    assert.equal(ask.length,0);
    await page.locator('#ask-input').press('Enter');
    await page.locator('#ask-pop').waitFor({state:'hidden'});
    assert.equal(ask[0].paperId,fixture.paperId);
    assert.equal(ask[0].selectedText,text);assert.equal(ask[0].page,1);
    await drag(await point('Right',5,true),await point('Right',2));
    const reverse=await hit();
    assert.ok(reverse?.rightOnly&&reverse.lines===4&&reverse.popupOk);
    await page.click('#ask-translate');
    await page.locator('#tr-body').filter({hasText:'本机示例'}).waitFor();
    assert.ok(translations[0].chunks.some(c=>c.text?.includes('Right')));
    assert.ok(translations[0].chunks.every(c=>!c.text?.includes('Left')));
    await page.keyboard.press('Escape');
    const leftPoint=await point('Left',0);
    await page.mouse.dblclick(leftPoint.x+12,leftPoint.y);
    await page.locator('#ask-pop').waitFor();
    assert.equal(await page.evaluate(()=>getSelection().toString().trim()),'Left');
    await page.keyboard.press('Escape');
    assert.ok(!(await page.isVisible('#ask-pop')));
    await page.evaluate(()=>{const pane=document.querySelector('#pdf-pane');pane.scrollTop=700;});
    await page.waitForFunction(()=>document.querySelector('#pdf-pages .page[data-page="2"]')?._dprPainted);
    await drag(await point('Right',27),await point('Left',1,true,2));
    const cross=await hit();assert.ok(cross?.first===1&&cross.last===2&&cross.lines===4);
    await page.keyboard.press('Escape');
    await drag(await point('Right',0,false,2),await point('Right',2,true,2));
    const staggered=await hit();assert.ok(staggered?.rightOnly&&staggered.lines===3);
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{const pane=document.querySelector('#pdf-pane');pane.scrollTop=0;});
    await page.waitForTimeout(150);
    await page.selectOption('#annotation-tool',{value:'highlight'},{force:true}).catch(()=>page.evaluate(()=>{
      const field=document.querySelector('#annotation-tool');field.value='highlight';field.dispatchEvent(new Event('change'));
    }));
    await drag(await point('Left',2),await point('Left',4,true),false);
    await page.waitForFunction(()=>!window.DprNativeAnnotationBusy());
    assert.equal(marks.length,1);
    assert.equal(marks[0].rects.length,3);
    assert.ok(marks[0].rects.every(r=>r[2]<310));
    assert.equal(await page.isVisible('#ask-pop'),false);
    console.log('Selection: interleaved columns, watermark, reverse, copy, IME, scoped send, translation, double click, cross-page and annotation passed');
    if(process.env.DPR_SELECTION_SAMPLE) {
      bytes=await readFile(process.env.DPR_SELECTION_SAMPLE);
      await open(4);
      const layer=page.locator('#pdf-pages [data-page="4"] .textLayer');
      async function rows(side) {
        return layer.evaluate((tl,side)=>{
          const box=tl.getBoundingClientRect();
          return [...tl.querySelectorAll('span')].map(node=>node.getBoundingClientRect())
            .filter(r=>r.width>box.width*.32&&r.height<box.height*.03&&r.y>box.y+box.height*.08&&r.bottom<innerHeight-15 &&
              (side==='left'?r.left<box.left+box.width*.25:r.left>box.left+box.width*.5))
            .map(r=>({start:{x:r.x-1,y:r.y+r.height/2},end:{x:r.right+2,y:r.y+r.height/2}}));
        },side);
      }
      const l=await rows('left'),r=await rows('right');
      assert.ok(l.length>=5&&r.length>=5);
      assert.ok(Math.max(...l.map(a=>a.end.x))<r[0].start.x-16);
      for(const [first,last,side] of [[l[0].start,l[3].end,'left'],[r[3].end,r[0].start,'right']]) {
        await drag(first,last);
        const selection=await hit();
        assert.equal(selection.lines,4);
        assert.equal(await page.evaluate(({side,threshold})=>DprSelection.current().rects.every(r=>side==='left'?r.right<threshold:r.left>threshold),
          {side,threshold:(l[0].end.x+r[0].start.x)/2}),true);
        await page.keyboard.press('Escape');
      }
      // Choose the exact first word boundary from PDF advances, not the
      // browser's substituted font. Never return or print the original text.
      await page.mouse.move(l[0].start.x+1,l[0].start.y);
      const word=await layer.evaluate(async tl=>{
        const box=tl.getBoundingClientRect();
        const row=[...tl.querySelectorAll('span')].find(s=>{
          const r=s.getBoundingClientRect();
          return r.width>box.width*.32&&r.x<box.x+box.width*.25&&r.y>box.y+box.height*.08;
        });
        const page=await tl.closest('.page')._dprDocument.getPage(4),list=await page.getOperatorList();
        const simple=t=>t.normalize('NFKC').replace(/\s/g,'');
        const id=list.fnArray.findIndex((op,i)=>op===pdfjsLib.OPS.showText&&simple(list.argsArray[i][0].map(g=>g.unicode||'').join(''))===simple(row.textContent));
        if(id<0)return null;
        const glyphs=list.argsArray[id][0],r=row.getBoundingClientRect();
        const word=row.textContent.trim().split(/\s+/)[0];
        let x=0,end=0,chars=0;
        for(const g of glyphs){
          if(typeof g==='number')x-=g;
          else {x+=g.width;chars+=g.unicode.length;if(chars===word.length)end=x;}
        }
        window.selectionFixtureWord=word;
        return {x:r.left+end*r.width/x,y:r.top+r.height*.5};
      });
      assert.ok(word);
      await drag(l[0].start,word);
      assert.ok(await page.evaluate(()=>DprSelection.current().text===window.selectionFixtureWord));
      await page.keyboard.press('Escape');
      await page.click('#zoom-in');await page.click('#zoom-in');await page.click('#zoom-in');
      await page.waitForFunction(()=>document.querySelector('#pdf-pages [data-page="4"]').style.zoom==='1');
      await page.evaluate(()=>{const pane=document.querySelector('#pdf-pane');pane.scrollLeft=pane.scrollWidth-pane.clientWidth;});
      await page.waitForTimeout(250);
      assert.ok(await page.locator('#pdf-pane').evaluate(p=>p.scrollLeft>50));
      const right=await rows('right');
      assert.ok(right.length>3);
      await drag(right[2].end,right[0].start);
      assert.equal((await hit()).lines,3);
      console.log('Optional local sample: page 4 column separation, forward/reverse selection, zoom and horizontal scroll passed');
    }
    assert.deepEqual(errors,[]);
    assert.equal(fixture.paid.length,0);assert.equal(fixture.promptCalls.length,0);
  } finally {await browser?.close();await fixture.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
