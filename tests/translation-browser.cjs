'use strict';
// Isolated workflow check. The "translations" are distinct self-authored PDFs
// with edition markers, not output of a remote language model.
const {chromium}=require('playwright');
const {existsSync}=require('node:fs');
const {writeFile}=require('node:fs/promises');
const assert=require('node:assert/strict');
const {start}=require('./demo-fixture.cjs');

async function run(){
    const fixture=await start();
    let browser;
    const errors=[],requests=[];
    try {
        const {editionPaths}=await import('../src/translation-languages.js');
        const {createDemoPdf}=await import('../examples/generate-demo.mjs');
        const paper=fixture.runtime.catalog.resolvePaper({paperId:fixture.paperId});
        for(const targetLang of ['ja','zh']){
            for(const [i,file] of editionPaths(paper,targetLang).entries()) {
                await writeFile(file,createDemoPdf({edition:targetLang+'-'+(i?'dual':'mono')}));
            }
        }
        const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
            'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p));
        browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
        const page=await browser.newPage({viewport:{width:1100,height:820},serviceWorkers:'block'});
        page.setDefaultTimeout(9000);
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route=>{
            const u=new URL(route.request().url());
            if(u.origin!==fixture.origin && !['blob:','data:'].includes(u.protocol)){errors.push('external URL');return route.abort();}
            if(u.pathname==='/paper-reader/api/pdf')requests.push(u.searchParams.get('variant')||'orig');
            return route.continue();
        });
        const menu=page.locator('#dock-reader-more>summary'),toggle=page.locator('#zh-toggle'),target=page.locator('#reader-target');
        const ready=()=>page.locator('#page-total').filter({hasText:'/ 3'}).waitFor();
        const waitVariant=async name=>page.waitForFunction(expected=>window.DprReaderInkBridge?.variant()===expected && document.querySelector('#pdf-pages .page')?._dprPainted,name);
        await page.goto(fixture.origin+'/paper-reader/?dock=1&paperId='+paper.paperId);
        await ready();await waitVariant(null);
        await menu.click();
        assert.equal(await target.inputValue(),'zh');
        await target.selectOption('ja');
        await page.waitForFunction(()=>document.querySelector('#reader-target').value==='ja'&&!document.querySelector('#reader-target').disabled);
        await toggle.click();
        await waitVariant('zh-ja');
        await page.waitForFunction(()=>document.querySelector('#pdf-pages .textLayer')?.textContent.includes('ja-mono'));
        assert.ok(requests.includes('zh-ja'));
        await page.locator('#dual-toggle').click();
        await waitVariant('dual-ja');
        await page.waitForFunction(()=>document.querySelector('#pdf-pages .textLayer')?.textContent.includes('ja-dual'));
        assert.ok(requests.includes('dual-ja'));
        await page.locator('#split-toggle').click();
        await page.waitForFunction(()=>document.querySelector('#pdf-pages-zh .textLayer')?.textContent.includes('ja-mono'));
        assert.equal(await page.locator('#pane-label-zh').textContent(),'日文');
        await target.selectOption('zh');
        await page.waitForFunction(()=>document.querySelector('#pdf-pages-zh .textLayer')?.textContent.includes('zh-mono'));
        // Wait for all visible split pages and the language preference commit.
        await page.locator('#reader-target:enabled').waitFor();
        await page.reload();await ready();
        await page.waitForFunction(()=>document.querySelector('#pdf-pages-zh .textLayer')?.textContent.includes('zh-mono'));
        await menu.click();
        await target.selectOption('de');
        await page.locator('#zh-toggle[aria-label="生成译本"]').waitFor();
        assert.equal(await page.locator('#split-wrap').evaluate(node=>node.classList.contains('on')),false);
        await page.setViewportSize({width:410,height:660});
        assert.ok(await target.evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
        await page.setViewportSize({width:1180,height:780});
        await page.goto(fixture.origin+'/paper-reader/batch');
        await page.locator('#translation-filter:enabled').waitFor();
        await page.locator('#target').selectOption('ja');
        await page.locator('#translation-filter').selectOption('translated');
        const paperRow=page.locator('.paper').filter({hasText:paper.name}).first();
        await paperRow.locator('.paper-preview').click();
        await page.locator('canvas[aria-label="原文第 1 页"]').waitFor();
        await page.locator('#look-next').click();
        await page.locator('canvas[aria-label="原文第 2 页"]').waitFor();
        await page.locator('#look-close').click();
        await paperRow.locator('input[type="checkbox"]').check();
        assert.ok(await page.locator('#enqueue').isEnabled());
        await page.locator('#target').selectOption('de');
        await page.locator('#translation-filter').selectOption('pending');
        await paperRow.locator('.ignore').click();
        await paperRow.waitFor({state:'detached'});
        await page.reload();
        await page.locator('#translation-filter:enabled').waitFor();
        await page.locator('#translation-filter').selectOption('ignored');
        await paperRow.locator('.ignore').click();
        await paperRow.waitFor({state:'detached'});
        assert.deepEqual(errors,[]);
        assert.deepEqual(fixture.blocked,[]);
        assert.deepEqual(fixture.paid,[]);
        assert.deepEqual(fixture.promptCalls,[]);
        console.log('TRANSLATION_UI_PASS', JSON.stringify({requests,errors,paidCalls:0}));
    } catch(error) {
        console.error({errors,requests});
        throw error;
    } finally {await browser?.close();await fixture.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
