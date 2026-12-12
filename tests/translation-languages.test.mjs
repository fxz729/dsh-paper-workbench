import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createDemoPdf } from '../examples/generate-demo.mjs';
import { editionPaths, languagePair, targets, babelCode } from '../dist/translation-languages.js';
import { TranslationQueue } from '../dist/translation-queue.js';
import { translationHealth, editionHealth, classifySourceSamples, sourceFingerprint } from '../dist/paper-health.js';
import { pdfVariantPath, publishEdition } from '../dist/translate.js';
import { matchArtifactName } from '../dist/library-manage.js';
import { isPaperPDF } from '../dist/library.js';
import { pageRef } from '../src/ink/ink-model.mjs';
import { registerRoutes } from '../dist/host.js';
import { createPaperRuntime } from '../dist/library-runtime.js';

async function setup(t) {
    const root=await mkdtemp(join(tmpdir(),'dpr-languages-'));
    const dataDir=join(root,'library'),home=join(root,'config'),topic='Research',name='Paper';
    const dir=join(dataDir,topic),pdfPath=join(dir,name+'.pdf'),ref={topic,name,pdfPath};
    await mkdir(dir,{recursive:true});await mkdir(home);
    const pdf=createDemoPdf();
    await writeFile(pdfPath,pdf);
    const cleanup=async()=>{await rm(root,{recursive:true,force:true});};
    return {root,dataDir,home,dir,pdf,ref,cleanup};
}
async function serverFixture(t) {
    const f=await setup(t);
    const config={dataDir:f.dataDir,dshHome:f.home,mineru:{mode:'off'},translate:{baseUrl:'http://127.0.0.1:1',model:'fixture',apiKey:'synthetic-test'}};
    const runtime=createPaperRuntime(f.dataDir,config,{request:async()=>{throw Error('Unexpected remote request');}});
    await runtime.ready;
    let handler,dispose;
    registerRoutes({webServer:{register:r=>{handler=r.handler;return()=>{};}},connection:{requestRejection:()=>undefined},
        sessionController:{list:async()=>({items:[]})},workspaceRegistry:{archivedSessionIds:[]},effect:fn=>{dispose=fn();}},
        config,{runtime,translateConfigHome:f.home});
    const server=createServer((req,res)=>handler(req,res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    t.after(async()=>{await dispose();await runtime.stop();server.closeAllConnections();await new Promise(r=>server.close(r));await f.cleanup();});
    const request=(path,body,headers)=>fetch(origin+'/paper-reader/api/'+path,{method:body?'POST':'GET',headers:{origin,'content-type':'application/json',...headers},body:body?JSON.stringify(body):undefined});
    const json=async (...args)=>{const res=await request(...args);const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;};
    const paperId=runtime.catalog.listPapers()[0].paperId;
    return {...f,origin,paperId,request,json,runtime};
}

test('every target has distinct mono/dual/ink paths, backward-compatible Chinese and strict inputs',()=>{
    const ref={pdfPath:join('data','Paper.pdf')},paths=new Set();
    for(const targetLang of targets) {
        const [mono,dual]=editionPaths(ref,targetLang);
        const suffix=targetLang==='zh'?'':'-'+targetLang;
        assert.equal(pdfVariantPath(ref,'zh'+suffix),mono);
        assert.equal(pdfVariantPath(ref,'dual'+suffix),dual);
        assert.equal(pageRef({...ref,targetLang},null,'zh').variant,'zh'+suffix);
        for(const file of [mono,dual]){
            assert.equal(isPaperPDF(basename(file)),false);
            for(const extra of ['','.dpr-ink.json','.dpr-original.bak','.dpr-original.bak.json']){
                assert.ok(matchArtifactName('Paper',basename(file)+extra));
                assert.equal(matchArtifactName('Pape',basename(file)+extra),false);
            }
            paths.add(file);
        }
    }
    assert.equal(paths.size,targets.length*2);
    assert.equal(babelCode('zh'),'zh-CN');
    assert.equal(pdfVariantPath(ref,'zh'),join('data','Paper-zh.pdf'));
    assert.equal(pdfVariantPath(ref,'dual'),join('data','Paper-dual.pdf'));
    assert.throws(()=>languagePair({sourceLang:'fr',targetLang:'fr'}));
    assert.throws(()=>languagePair({targetLang:'auto'}));
    assert.throws(()=>languagePair({sourceLang:'auto'},false));
    assert.throws(()=>pdfVariantPath(ref,'zh-../../../secret'));
    assert.throws(()=>editionPaths(ref,'constructor'));
});
test('language samples stay conservative and distinguish Japanese, Korean and European text',()=>{
    for(const [name,text] of Object.entries({
        japanese:'近年の研究では、データを用いた方法の有効性について調査を行った。',
        korean:'이 논문에서는 새로운 방법을 사용하여 연구 결과를 검증하고 있습니다.',
        german:'In der Studie werden die Ergebnisse der Untersuchung für eine Analyse mit den Daten und dem Modell verglichen. ',
        french:'Nous présentons dans cette étude une nouvelle méthode pour les données et des résultats qui sont obtenus avec une analyse. ',
        spanish:'En esta investigación se presentan los resultados y las conclusiones que son necesarias para nuestro estudio sobre una población. ',
    })) assert.equal(classifySourceSamples([text.repeat(8)]),name);
    assert.equal(classifySourceSamples(['1234 ??']),'unknown');
});

test('paused multilingual queue survives reopening, deduplicates by paper and target, and never stores arbitrary fields',async t=>{
    const f=await setup(t),file=join(f.root,'queue.json');
    const execute=async()=>assert.fail('Paused queue must not execute');
    let q=new TranslationQueue(file,execute);
    t.after(async()=>{await q.stop();await f.cleanup();});
    q.pause();
    const ref={topic:'Topic',name:'Paper',sourceLang:'en',secret:'synthetic-private-value'};
    assert.equal(q.enqueue([ref,{...ref,targetLang:'fr'},{...ref,targetLang:'fr'}]).added.length,2);
    assert.throws(()=>q.enqueue([{...ref,targetLang:'abc'}]));
    await q.stop();
    assert.ok(!(await readFile(file,'utf8')).includes(ref.secret));
    q=new TranslationQueue(file,execute);
    assert.equal(q.snapshot().paused,true);
    assert.deepEqual(q.snapshot().items.map(i=>i.targetLang),['zh','fr']);
});

test('failed retranslation keeps the old edition, valid pair archives old ink, changed original marks each edition stale',async t=>{
    const f=await setup(t);t.after(f.cleanup);
    const ref={...f.ref,targetLang:'ja'};
    const originalPaths=editionPaths(f.ref),ja=editionPaths(ref);
    for(const file of [...originalPaths,...ja])await writeFile(file,f.pdf);
    await writeFile(ja[0]+'.dpr-ink.json','original ink');
    const health=await editionHealth(f.ref);
    assert.deepEqual(health.targets,['zh','ja']);
    assert.equal(health.sourceLang,'en');
    const scratch=join(f.root,'temp');await mkdir(scratch);
    const mono=join(scratch,'Paper.no_watermark.ja.mono.pdf'),dual=join(scratch,'Paper.no_watermark.ja.dual.pdf');
    await writeFile(mono,createDemoPdf({edition:'replacement'}));
    await writeFile(dual,'not a PDF');
    await assert.rejects(publishEdition(ref,f.dataDir,scratch,{force:true}));
    assert.deepEqual(await readFile(ja[0]),f.pdf);
    const fresh=createDemoPdf({edition:'replacement dual'});
    await writeFile(dual,fresh);
    await assert.rejects(publishEdition(ref,f.dataDir,scratch));
    await assert.rejects(publishEdition({...ref,outputRevision:'0'.repeat(32)},f.dataDir,scratch,{force:true}));
    await publishEdition(ref,f.dataDir,scratch,{force:true});
    assert.deepEqual(await readFile(ja[1]),fresh);
    assert.deepEqual(await readFile(originalPaths[1]),f.pdf);
    const history=join(f.dataDir,'.dpr-translation-history');
    const [rev]=await readdir(history);
    assert.equal(await readFile(join(history,rev,basename(ja[0])+'.dpr-ink.json'),'utf8'),'original ink');
    const cached=await editionHealth(f.ref,true);
    assert.deepEqual(cached.targets,['zh','ja']);
    assert.equal(cached.sourceLang,'en');
    await writeFile(f.ref.pdfPath,createDemoPdf({title:'Changed source'}));
    const changed=await editionHealth(f.ref);
    assert.deepEqual(changed.targetStates,{zh:'stale',ja:'stale'});
    assert.deepEqual(changed.targets,[]);
});

test('real host serves safe PDF ranges, language-specific lookup and ink, explicit retranslation and exclusion controls',async t=>{
    const f=await serverFixture(t),paperId=f.paperId;
    await f.json('translation-queue',{action:'pause'});
    const pdf='pdf?paperId='+paperId;
    for(const [range,offset,end] of [['bytes=0-31',0,32],['bytes=-50',f.pdf.length-50,f.pdf.length],['bytes=100-',100,f.pdf.length]]){
        const res=await f.request(pdf,null,{Range:range});
        assert.equal(res.status,206);
        assert.equal(res.headers.get('content-range'),'bytes '+offset+'-'+(end-1)+'/'+f.pdf.length);
        assert.deepEqual(Buffer.from(await res.arrayBuffer()),f.pdf.subarray(offset,end));
    }
    for(const range of ['bytes=999999-','bytes=3-2','bytes=0-1,10-12','bytes=-0']){
        assert.equal((await f.request(pdf,null,{Range:range})).status,416);
    }
    assert.equal((await f.request(pdf+'&variant=zh-xx')).status,400);
    assert.equal((await f.request('automation',{action:'languages',sourceLang:'en',targetLang:'ja'})).status,403);
    const settings=await f.json('automation',{action:'languages',sourceLang:'auto',targetLang:'ja',confirmCosts:true});
    assert.equal(settings.sourceLang,'auto');assert.equal(settings.targetLang,'ja');
    const exclusion={action:'ignore',paperIds:[paperId]};
    assert.deepEqual((await f.json('automation',exclusion)).ignoredPaperIds,[paperId]);
    assert.deepEqual((await f.json('automation',{...exclusion,action:'restore'})).ignoredPaperIds,[]);
    const originalSignature=await sourceFingerprint(f.ref);
    const japanese=createDemoPdf({edition:'Japanese test'});
    for (const path of editionPaths(f.ref,'ja')) await writeFile(path,japanese);
    const translated=await f.json('zh?paperId='+paperId+'&targetLang=ja');
    assert.deepEqual(translated.targets,['ja']);assert.equal(translated.zh,true);
    assert.deepEqual(Buffer.from(await (await f.request(pdf+'&variant=zh-ja')).arrayBuffer()),japanese);
    assert.equal((await f.request('ink?paperId='+paperId+'&variant=zh-ja')).status,200);
    const enqueue={action:'enqueue',papers:[{paperId}],sourceLang:'auto',targetLang:'ja'};
    const first=await f.json('translation-queue',enqueue);
    assert.equal(first.skipped[0]?.reason,'translated');
    const second=await f.json('translation-queue',{...enqueue,force:true});
    assert.equal(second.enqueued.length,1);
    assert.equal(second.items[0].force,true);assert.equal(second.items[0].sourceLang,'en');
    assert.equal(second.items[0].sourceSignature,originalSignature);
    assert.equal(second.items[0].outputRevision,(await translationHealth(f.ref,{targetLang:'ja'})).reviewRevision);
    const third=await f.json('translation-queue',{...enqueue,targetLang:'fr'});
    assert.deepEqual(third.items.map(i=>i.targetLang),['ja','fr']);
    const one=await f.json('zh/generate',{paperId,sourceLang:'auto',targetLang:'de'});
    assert.equal(one.started,true);
    const status=await f.json('zh?paperId='+paperId+'&targetLang=de&job='+one.id);
    assert.equal(status.queued,true);
    assert.equal((await f.json('zh?paperId='+paperId+'&targetLang=ko')).busy,false);
    assert.equal((await f.request('translation-queue',{...enqueue,targetLang:'../invalid'})).status,400);
    assert.equal((await f.request('translation-queue',{...enqueue,targetLang:'fr',sourceLang:'fr'})).status,400);
    assert.equal(await sourceFingerprint(f.ref),originalSignature);
});

test('renaming a multilingual paper carries the exact translation files, health record and per-language ink',async t=>{
    const f=await serverFixture(t);
    const {paperId}=f;
    for(const code of ['zh','fr','ja']){
        for(const file of editionPaths(f.ref,code)){
            await writeFile(file,createDemoPdf({edition:code}));
            await writeFile(file+'.dpr-ink.json','ink-'+code);
        }
    }
    const before=await editionHealth(f.ref);
    assert.deepEqual(before.targets,['zh','ja','fr']);
    const plan=await f.runtime.service.planRename({paperId,name:'Next',expectedLocationRevision:1});
    await f.runtime.service.applyRename({planId:plan.planId,operationId:randomUUID()});
    const next=f.runtime.catalog.resolvePaper({paperId});
    assert.deepEqual((await editionHealth(next)).targets,before.targets);
    for(const code of before.targets){
        for(const file of editionPaths(next,code)) assert.equal(await readFile(file+'.dpr-ink.json','utf8'),'ink-'+code);
    }
    assert.equal(f.runtime.catalog.listPapers().length,1);
});
