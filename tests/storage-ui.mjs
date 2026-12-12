// Run explicitly with node --test tests/storage-ui.mjs. Uses a disposable local
// library, the real batch/settings page and host routes, and a fake folder dialog.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { registerRoutes } from '../src/host.js';

test('the data panel shows blocked requests, follows a live transfer across reloads and reopens the verified copy', async () => {
    const root=await mkdtemp(join(tmpdir(),'dpr-ui-storage-'));
    const source=join(root,'Library'),target=join(root,'书架'),occupied=join(root,'occupied');
    let dispose, handler, server, browser;
    const hold=Promise.withResolvers(), errors=[];
    try {
        await mkdir(join(source,'Collection'),{recursive:true});
        await mkdir(occupied);
        await writeFile(join(occupied,'keep.txt'),'keep');
        await writeFile(join(source,'Collection','Demo.pdf'),'%PDF-1.4\n'+'demo'.repeat(12000));
        registerRoutes({
            connection:{requestRejection:()=>undefined},
            sessionController:{list:async()=>({items:[]})},
            workspaceRegistry:{archivedSessionIds:[]},
            webServer:{register(r){handler=r.handler;return ()=>{};}},
            effect(fn){dispose=fn();},
        },{dataDir:source,dshHome:join(root,'profile')},{
            chooseDataDirectory:async()=>target,
            pauseActivities:async()=>{if(hold.started)await hold.promise;},
        });
        server=createServer((req,res)=>handler(req,res));
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        const origin='http://127.0.0.1:'+server.address().port;
        const exe=process.env.PLAYWRIGHT_EXECUTABLE_PATH||['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
        browser=await chromium.launch({headless:true,...(exe?{executablePath:exe}:{})});
        const page=await browser.newPage({viewport:{width:1160,height:720}});
        page.setDefaultTimeout(6000);
        page.on('pageerror',error=>errors.push(error.message));
        await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
        await page.goto(origin+'/paper-reader/batch?settings=data');
        await page.waitForFunction(()=>!document.querySelector('#storage-target').disabled);
        assert.equal(await page.inputValue('#dpr-data-path'),source);
        assert.equal(await page.isDisabled('#storage-start'),true);
        await page.fill('#storage-target',source);
        assert.equal(await page.isDisabled('#storage-start'),true);
        await page.fill('#storage-target',occupied);
        await page.click('#storage-start');
        await page.locator('#storage-result[data-tone=error]').waitFor();
        assert.match(await page.innerText('#storage-result'),/已有内容/);
        assert.equal(await readFile(join(occupied,'keep.txt'),'utf8'),'keep');
        await page.click('#storage-choose');
        await page.waitForFunction(()=>!document.querySelector('#storage-start').disabled);
        assert.equal(await page.inputValue('#storage-target'),target);
        for (const width of [360,540,768,1160]) {
            await page.setViewportSize({width,height:720});
            const bounds=await page.locator('[data-dpr-settings-section=data]').evaluate(el=>[el.clientWidth,el.scrollWidth]);
            assert.ok(bounds[0]>=bounds[1]-1,'data section overflow at '+width+'px: '+bounds);
            if(process.env.DPR_STORAGE_SHOTS)await page.screenshot({path:join(process.env.DPR_STORAGE_SHOTS,'storage-'+width+'.png')});
        }
        hold.started=true;
        await page.click('#storage-start');
        await page.locator('#storage-progress').waitFor();
        assert.equal(await page.isDisabled('#storage-start'),true);
        await page.reload();
        await page.locator('#storage-progress').waitFor();
        assert.equal(await page.inputValue('#storage-target'),target);
        hold.resolve();
        await page.waitForFunction(path=>document.querySelector('#dpr-data-path').value===path,target);
        await page.waitForFunction(()=>!document.querySelector('#storage-target').disabled);
        assert.match(await page.innerText('#storage-result'),/校验已完成/);
        assert.ok((await page.innerText('#storage-backup')).includes(source));
        await page.reload();
        await page.waitForFunction(()=>!document.querySelector('#storage-target').disabled);
        assert.equal(await page.inputValue('#dpr-data-path'),target);
        assert.ok((await page.innerText('#storage-backup')).includes(source));
        assert.deepEqual(await readFile(join(target,'Collection','Demo.pdf')),await readFile(join(source,'Collection','Demo.pdf')));
        assert.deepEqual(errors,[]);
    } finally {
        hold.resolve();
        await browser?.close();
        await dispose?.();
        if(server)await new Promise(resolve=>server.close(resolve));
        await rm(root,{recursive:true,force:true});
    }
});
