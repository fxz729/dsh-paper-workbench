import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir, symlink } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { migrateDataDirectory } from '../src/library-data-settings.js';
import { dataLocation } from '../src/library-location.js';
import { createJournal } from '../src/library-journal.js';
import { resolveDataDir } from '../src/library.js';
import { getPaperRuntime } from '../src/library-runtime.js';
import { registerRoutes } from '../src/host.js';
import { registerTools } from '../src/tools.js';

async function files(t) {
    const folder = await mkdtemp(join(tmpdir(), 'dpr-move-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const source = join(folder, '读者资料'), target = join(folder, '新位置', 'Data'), home = join(folder, 'home');
    await mkdir(join(source, 'A'), { recursive: true });
    await mkdir(join(source, '.trash'), { recursive: true });
    await mkdir(join(source, 'Empty'), { recursive: true });
    await writeFile(join(source, 'A', 'P.pdf'), '%PDF-1.4\n' + 'test'.repeat(655360));
    await writeFile(join(source, 'A', 'P-zh.pdf'), '%PDF-1.4\n译文');
    await writeFile(join(source, 'A', 'P.study.json'), '{"step": 3}');
    await writeFile(join(source, '.trash', 'P.txt'), 'recovery');
    await writeFile(join(source, '.dpr-zotero.json'), '{"example":true}');
    return { folder, source, target, home };
}

test('migration streams files, validates checksums, preserves hidden files, empty directories and source', async t => {
    const { source, target } = await files(t);
    const updates = [];
    const result = await migrateDataDirectory(source, target, { onProgress: p => updates.push(p) });
    assert.deepEqual([...new Set(updates.map(p => p.phase))], ['copying','verifying','switching']);
    for (const phase of ['copying','verifying']) {
        const steps = updates.filter(p => p.phase === phase);
        assert.ok(steps.length > result.files);
        assert.equal(steps.at(-1).completedBytes, steps.at(-1).totalBytes);
    }
    assert.equal(result.backup, source);
    assert.equal(result.files, 5);
    assert.deepEqual(await readdir(join(target, 'Empty')), []);
    for (const f of ['A/P.pdf','A/P-zh.pdf','A/P.study.json','.trash/P.txt','.dpr-zotero.json'])
        assert.deepEqual(await readFile(join(source,f)), await readFile(join(target,f)));
    assert.deepEqual(await readdir(source), await readdir(target));
});

test('refuses same, nested, nonempty, relative and redirected destinations without writing inside the source', async t => {
    const { source, target, folder } = await files(t);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'keep.txt'), 'keep');
    for (const [dest,code] of [[source,'DATA_DIR_SAME'],[join(source,'child'),'DATA_DIR_NESTED'],[folder,'DATA_DIR_NESTED'],
        [target,'DATA_DIR_TARGET_NOT_EMPTY'],['relative','DATA_DIR_INVALID']])
        await assert.rejects(migrateDataDirectory(source,dest), {code});
    assert.equal(await readFile(join(target, 'keep.txt'),'utf8'), 'keep');
    assert.equal(existsSync(join(source, 'child')), false);
    const junction = join(folder, 'link');
    await symlink(source, junction, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(migrateDataDirectory(source,join(junction,'child')), {code:'DATA_DIR_SYMLINK'});
    assert.equal(existsSync(join(source, 'child')), false);
});

test('source changes or a concurrent destination write abort cutover without losing either edit', async t => {
    const { source, target } = await files(t);
    for (const location of [source,target]) {
        let modified = false, switched = false;
        await assert.rejects(migrateDataDirectory(source,target,{
            onProgress({phase}) {
                if (!modified && phase === 'verifying') {
                    writeFileSync(join(location,'external.txt'), 'untouched');
                    modified = true;
                }
            },
            commit: () => { switched = true; },
        }), {code:location === source ? 'DATA_DIR_CHANGED' : 'DATA_DIR_TARGET_NOT_EMPTY'});
        assert.equal(switched, false);
        assert.equal(await readFile(join(location,'external.txt'),'utf8'), 'untouched');
    }
});
test('aborted migration never publishes the copy and can be retried', async t => {
    const { source, target } = await files(t);
    const controller = new AbortController();
    await assert.rejects(migrateDataDirectory(source, target, {
        signal: controller.signal,
        onProgress: p => { if (p.completedBytes > 0) controller.abort(); },
    }), {name:'AbortError'});
    assert.deepEqual(await readdir(target), []);
    assert.equal((await migrateDataDirectory(source,target)).files, 5);
});

async function fixture(t, adapters = {}) {
    const data = await files(t);
    const {source, target, home} = data;
    const config = {dataDir:source,dshHome:home,translate:{}};
    let handler, dispose;
    const tools = new Map(), rows = [];
    const ctx = {
        on() {},
        tools: {register(tool) {tools.set(tool.name, tool);},guard() {}},
        effect(fn) {dispose=fn();},
        webServer:{register(route){handler=route.handler;return ()=>{};}},
        connection:{requestRejection:()=>undefined},
        sessionController:{list:async()=>({items:rows})},
        workspaceRegistry:{archivedSessionIds:[]},workspaceController:{},
    };
    registerTools(ctx,config);
    const runtime = getPaperRuntime(source,config);
    await runtime.ready;
    const paper = runtime.catalog.listPapers()[0], sessionId='dpr-v2-'+paper.paperId+'-1';
    rows.push({sessionId, running:false});
    await runtime.catalog.transact(runtime.catalog.snapshot().revision, draft=>{draft.sessionBindings[sessionId]=paper.paperId;});
    await runtime.service.createCollection({name:'Recorded',note:'saved',operationId:'before-migration'});
    if(adapters.pausedQueue)await writeFile(join(source,'.dpr-translation-queue.json'),JSON.stringify({
        version:1,paused:true,items:[{name:paper.name,topic:'A',paperId:paper.paperId,collectionId:paper.collectionId,sourceLang:'en',targetLang:'ja',status:'queued',id:'queued-for-later'}],
    }));
    registerRoutes(ctx,config,{...adapters,uiCsrf:'csrf',chooseDataDirectory:async()=>target});
    const server=createServer((req,res)=>handler(req,res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(async()=>{await dispose(); await new Promise(resolve=>server.close(resolve));});
    const origin = 'http://127.0.0.1:'+server.address().port;
    async function call(path, body, extra = {}) {
        const headers = {origin,'content-type':'application/json','x-dpr-ui-csrf':'csrf',...extra};
        const res=await fetch(origin+'/paper-reader/api'+path,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
        return {status:res.status,value:await res.json()};
    }
    const start=(input={},headers)=>call('/data-directory/migrate',{path:target,source,confirmMigration:true,...input},headers);
    async function finish() {
        for (let i=0;i<400;i++) {
            const {value}=await call('/data-directory/progress');
            if (['done','failed'].includes(value.phase)) return value;
            await delay(20);
        }
        assert.fail('progress never completed');
    }
    const invoke=(name,args={})=>tools.get(name).execute(args,{name,arguments:args,token:Symbol(),signal:new AbortController().signal});
    const restart=async()=>{
        await dispose();
        const next={...config};
        registerTools(ctx,next);
        registerRoutes(ctx,next,{uiCsrf:'csrf'});
    };
    const reader=async()=>(await fetch(origin+'/paper-reader/?paperId='+paper.paperId)).text();
    return {...data,call,start,finish,runtime,rows,invoke,paper,sessionId,restart,reader};
}
test('authenticated HTTP cutover rebinds physical journal, active model tools, workspaces, automation and persisted session IDs',async t=>{
    const f=await fixture(t);
    const original = await createJournal(f.source).snapshot();
    const picked=await f.call('/data-directory/choose',{});
    assert.equal(picked.value.path,f.target);
    assert.equal((await f.start()).status,202);
    const progress=await f.finish();
    assert.equal(progress.phase,'done',progress.message);
    assert.equal((await f.call('/data-directory')).value.directory.path,f.target);
    assert.equal((await f.call('/data-directory')).value.counts.sessions,1);
    assert.equal(resolveDataDir(f.source,f.home),f.target);
    const current = await createJournal(f.target).snapshot();
    assert.notEqual(original.rootIdentity,current.rootIdentity);
    assert.deepEqual(current.operations,original.operations);
    const list=await f.invoke('list_papers');
    assert.equal(list.dataDir,f.target);
    assert.equal(list.paperEntries[0].paperId,f.paper.paperId);
    const action=await f.invoke('library_manage',{action:'create_collection',name:'After',operationId:'after-migration'});
    assert.equal(action.result.entity.name,'After');
    assert.equal(existsSync(join(f.source,'After')),false);
    assert.equal(existsSync(join(f.target,'After')),true);
    const workspaces=(await f.call('/library/workspaces')).value.paths;
    assert.ok(workspaces.includes(join(f.source,'A')));
    assert.ok(workspaces.includes(join(f.target,'A')));
    assert.equal((await f.call('/automation')).status,200);
    assert.equal((await f.call('/translation-queue')).status,200);
    const nextTarget = join(f.folder,'Third');
    assert.equal((await f.start({path:nextTarget,source:f.target})).status,202);
    const result=await f.finish();
    assert.equal(result.phase,'done',result.message);
    assert.equal(resolveDataDir(f.source,f.home),nextTarget);
    assert.equal((await f.invoke('list_papers')).dataDir,nextTarget);
    assert.deepEqual(dataLocation(f.source,f.home).previous,[f.target,f.source]);
});
test('denies untrusted, stale and unconfirmed migrations; active readers and running sessions prevent the copy',async t=>{
    const f=await fixture(t);
    assert.equal((await f.start({}, {'x-dpr-ui-csrf':''})).status,403);
    assert.equal((await f.start({}, {origin:'https://example.org'})).status,403);
    assert.equal((await f.start({confirmMigration:false})).status,400);
    assert.equal((await f.start({source:f.home})).status,409);
    const reader=f.runtime.gate.register({paperId:f.paper.paperId});
    await f.start();
    assert.match((await f.finish()).message,/阅读页/);
    f.runtime.gate.unregister(reader);
    f.rows[0].running=true;
    await f.start();
    assert.match((await f.finish()).message,/对话/);
    assert.equal(existsSync(f.target),false);
});
test('while a migration is active, overlapping HTTP and model mutations are refused; runtime failure retains original bindings',async t=>{
    const hold=Promise.withResolvers();
    const f=await fixture(t,{pauseActivities:()=>hold.promise,reloadRuntime:async()=>{throw Error('fixture');}});
    try {
        assert.equal((await f.start()).status,202);
        assert.equal((await f.start()).status,409);
        assert.equal((await f.call('/library/manage',{action:'list'})).status,409);
        await assert.rejects(f.invoke('list_papers'),/迁移/);
    } finally {hold.resolve();}
    assert.equal((await f.finish()).phase,'failed');
    assert.equal((await f.invoke('list_papers')).dataDir,f.source);
    assert.equal((await f.call('/data-directory')).value.directory.path,f.source);
    assert.equal(resolveDataDir(f.source,f.home),f.source);
    assert.equal((await f.call('/automation')).status,200);
});
test('a missing or replaced drive does not create an empty library or silently revert to a stale backup',async t=>{
    const f=await fixture(t);
    await f.start();
    const result = await f.finish();
    assert.equal(result.phase,'done',result.message);
    await rename(f.target,join(f.folder,'unavailable'));
    assert.throws(()=>resolveDataDir(f.source,f.home),/停止写入/);
    assert.equal(existsSync(f.target),false);
    await mkdir(f.target);
    assert.throws(()=>resolveDataDir(f.source,f.home),/停止写入/);
});


test('a cross-folder migration handles distinct volumes and rejects edits made while starting the target', async t=>{
    const {source, target}=await files(t);
    const artifacts=fileURLToPath(new URL('../artifacts/',import.meta.url));
    await mkdir(artifacts,{recursive:true});
    const owned=await mkdtemp(join(artifacts,'test-migration-'));
    t.after(()=>rm(owned,{recursive:true,force:true}));
    const path=join(owned,'copy');
    const result=await migrateDataDirectory(source,path);
    assert.equal(result.path.toLowerCase(),path.toLowerCase());
    assert.deepEqual(await readFile(join(path,'A','P.pdf')),await readFile(join(source,'A','P.pdf')));
    let switched=false;
    await assert.rejects(migrateDataDirectory(source,target,{
        prepare:async()=>writeFile(join(target,'A','P.pdf'),'changed'),
        commit:async()=>{switched=true;},
    }),{code:'DATA_DIR_CHANGED'});
    assert.equal(switched,false);
    assert.deepEqual(await readFile(join(path,'A','P.pdf')),await readFile(join(source,'A','P.pdf')));
});
test('paused multilingual tasks remain paused with identifiers intact after migration',async t=>{
    const f=await fixture(t,{pausedQueue:true});
    const queue=await f.call('/translation-queue');
    assert.equal(queue.value.paused,true);
    assert.equal(queue.value.items[0].targetLang,'ja');
    await f.start();
    const result=await f.finish();
    assert.equal(result.phase,'done',result.message);
    assert.deepEqual((await f.call('/translation-queue')).value,queue.value);
});

test('restarted services use migrated data with an unchanged PDF engine and original, isolated profile',async t=>{
    const f=await fixture(t);
    const bin=join(f.folder,'.venv-pdf2zh',process.platform==='win32'?'Scripts':'bin');
    await mkdir(bin,{recursive:true});
    await writeFile(join(bin,process.platform==='win32'?'python.exe':'python'),'existence check only');
    await f.start();
    const result=await f.finish();
    assert.equal(result.phase,'done',result.message);
    await f.restart();
    assert.equal((await f.call('/data-directory')).value.directory.path,f.target);
    assert.equal((await f.call('/data-directory')).value.backup,f.source);
    assert.match(await f.reader(),/name="dpr-annotations" content="ready"/);
    const list=await f.invoke('list_papers');
    assert.equal(list.dataDir,f.target);
    assert.equal(list.paperEntries[0].paperId,f.paper.paperId);
    assert.equal(resolveDataDir(f.source,join(f.folder,'other-profile')),f.source);
});
