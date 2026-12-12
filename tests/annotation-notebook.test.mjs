import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, cp, link, symlink, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { notebookAnnotations } from '../src/annotation-notebook.js';
import { createDemoPdf } from '../examples/generate-demo.mjs';

const mark=(patch={})=>({id:'dpr-'+randomUUID(),type:'highlight',page:1,color:'#fFcc00',
  width:2,opacity:.35,note:'批注',rects:[[12,25,170,52]],points:[],...patch});
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'dpr-notebook-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const data=join(root,'Library'),topic=join(data,'Study','Batch');
  await mkdir(topic,{recursive:true});
  const pdf=createDemoPdf(),ref={paperId:randomUUID(),pdfPath:join(topic,'Paper.pdf'),variant:'orig'};
  await writeFile(ref.pdfPath,pdf);
  const dir=join(data,'.dpr-annotations');
  const call=(body={action:'read'},scope=ref)=>notebookAnnotations(scope,data,body);
  const save=(version,item=mark(),scope=ref)=>call({action:'upsert',version,item},scope);
  const file=async()=>join(dir,(await readdir(dir)).find(p=>p.endsWith('.json')));
  return {root,data,topic,pdf,dir,ref,call,save,file};
}
function good(value){
  assert.equal(value.error,undefined,JSON.stringify(value));
  assert.equal(value.storage,'library');
  assert.match(value.version,/^[a-f0-9]{64}$/);
  return value;
}
function bad(value,code='invalid'){
  assert.equal(value.code,code,JSON.stringify(value));
  assert.ok(!value.error.includes(tmpdir()));
}
test('notebook: all ten PDF coordinate types work without a Python process or a PDF write',async t=>{
  const f=await fixture(t),before=await stat(f.ref.pdfPath);
  let view=good(await f.call());assert.deepEqual(view.items,[]);assert.equal(existsSync(f.dir),false);
  bad(await f.call({...f.ref,action:'upsert',version:view.version,item:mark()})); // Never accept pdfPath from the request.
  for(const type of ['highlight','underline','rectangle','ellipse','line','arrow','ink','marker','note','freetext']){
    const item=mark({type,page:3,points:['line','arrow','ink','marker'].includes(type)?[[12,25],[53,27],[170,52]]:[]});
    const saved=good(await f.call({name:'Paper',topic:'Study/Batch',paperId:f.ref.paperId,variant:'orig',action:'upsert',version:view.version,item}));
    assert.equal(saved.items.at(-1).color,'#ffcc00');
    assert.notEqual(view.version,saved.version);view=saved;
  }
  assert.equal(view.items.length,10);
  const first=view.items[0],update=good(await f.save(view.version,{...first,note:'编辑后文字与公式 $x$'}));
  assert.equal(update.items.length,10);assert.equal(update.items[0].note,'编辑后文字与公式 $x$');
  const erased=good(await f.call({action:'delete',version:update.version,id:first.id}));
  assert.equal(erased.items.length,9);assert.deepEqual(await f.call(),erased);
  assert.deepEqual(await readFile(f.ref.pdfPath),f.pdf);
  assert.equal((await stat(f.ref.pdfPath)).mtimeMs,before.mtimeMs);
  assert.deepEqual(await readdir(f.topic),['Paper.pdf']);
  assert.equal((await readdir(f.dir)).length,1);
  assert.ok(!(await readFile(await f.file(),'utf8')).includes(f.root));
});
test('notebook: stable through rename, offline migration and same-sized replacement, versions and papers stay isolated',async t=>{
  const f=await fixture(t),first=good(await f.call());
  const original=good(await f.save(first.version));
  const alias={...f.ref,paperId:randomUUID()};
  assert.deepEqual(good(await f.call(undefined,alias)).items,[]);
  for(const variant of ['zh','dual','zh-ja','dual-de']){
    const target={...f.ref,variant,pdfPath:join(f.topic,variant+'.pdf')};
    await writeFile(target.pdfPath,f.pdf);
    const start=good(await f.call(undefined,target));
    assert.notEqual(start.version,first.version);
    bad(await f.save(original.version,mark(),target),'conflict');
    good(await f.save(start.version,mark({note:variant}),target));
  }
  const path=join(f.topic,'Renamed.pdf');
  await rename(f.ref.pdfPath,path);f.ref.pdfPath=path;
  assert.deepEqual(await f.call(),original);
  const moved=join(f.root,'Migrated');await cp(f.data,moved,{recursive:true});
  const relocated={...f.ref,pdfPath:join(moved,'Study','Batch','Renamed.pdf')};
  assert.deepEqual(await notebookAnnotations(relocated,moved,{action:'read'}),original);
  const changed=createDemoPdf({edition:'Field notes 02'});
  assert.equal(changed.length,f.pdf.length);
  await writeFile(path,changed);
  const clean=good(await f.call());assert.deepEqual(clean.items,[]);
  bad(await f.save(original.version),'conflict');
  good(await f.save(clean.version,mark({note:'新原文'})));
  await writeFile(path,f.pdf);assert.deepEqual(await f.call(),original);
});
test('notebook: simultaneous updates, stale deletes and an occupied lock preserve the committed version',async t=>{
  const f=await fixture(t),initial=good(await f.call());
  const race=await Promise.all([f.save(initial.version),f.save(initial.version)]);
  assert.equal(race.filter(v=>v.code==='conflict').length,1,JSON.stringify(race));
  const saved=good(race.find(v=>v.version));
  bad(await f.call({action:'delete',version:initial.version,id:saved.items[0].id}),'conflict');
  const lock=(await f.file())+'.lock';
  await writeFile(lock,'another writer');
  bad(await f.save(saved.version),'conflict');
  assert.equal(await readFile(lock,'utf8'),'another writer');
  assert.deepEqual(await f.call(),saved);
});
test('notebook: malformed shapes, mismatched routes, non-PDF and invalid page numbers are not saved',async t=>{
  const f=await fixture(t),initial=good(await f.call());
  for(const patch of [{page:4},{page:0},{page:1.5},{type:'link'},{id:'../other'},{note:'a'.repeat(10001)},
    {color:'red'},{width:0},{opacity:Infinity},{rects:[]},{rects:[[1,2,1,2]]},{points:[[3,NaN]]},
    {type:'ink',points:[[2,3]]},{points:Array(10001).fill([1,1])},{foreign:1}]){
    bad(await f.save(initial.version,mark(patch)));
  }
  bad(await f.call({action:'upsert',item:mark()}));
  bad(await f.call({action:'read',paperId:randomUUID()}));
  bad(await f.call({action:'read',variant:'zh'}));
  bad(await f.call({action:'unknown'}));
  bad(await f.call({}, {...f.ref,variant:'../../file'}));
  bad(await f.call({}, {...f.ref,paperId:'../other'}));
  const outside=join(f.root,'outside.pdf');await writeFile(outside,f.pdf);
  bad(await f.call({}, {...f.ref,pdfPath:outside}));
  assert.deepEqual(await f.call(),initial);
  await writeFile(f.ref.pdfPath,'invalid pdf');
  bad(await f.call());
  await writeFile(f.ref.pdfPath,'%PDF-1.7\ntruncated');
  const invalidPdf=good(await f.call());
  bad(await f.save(invalidPdf.version));
  assert.deepEqual(await readdir(f.dir),[]);
});
test('notebook: action detaches untrusted arrays before IO, and deletion cannot revalidate old blank revision',async t=>{
  const f=await fixture(t),before=good(await f.call()),item=mark();
  const pending=f.save(before.version,item);
  item.note='changed during write';item.rects[0][1]=9999;
  const saved=good(await pending);
  assert.equal(saved.items[0].note,'批注');assert.equal(saved.items[0].rects[0][1],25);
  const empty=good(await f.call({action:'delete',id:item.id,version:saved.version}));
  assert.deepEqual(empty.items,[]);
  assert.notEqual(empty.version,before.version);
  bad(await f.save(before.version),'conflict');
});
test('notebook: malformed JSON and altered payloads cannot be silently replaced',async t=>{
  const f=await fixture(t),before=good(await f.call()),saved=good(await f.save(before.version));
  const file=await f.file(),record=JSON.parse(await readFile(file,'utf8'));
  for(const raw of ['{',JSON.stringify({...record,items:[]}),JSON.stringify({...record,paperId:randomUUID()})]){
    await writeFile(file,raw);
    bad(await f.call());bad(await f.save(saved.version));
    assert.equal(await readFile(file,'utf8'),raw);
  }
});
test('notebook: directory redirection and hardlinked documents are rejected',async t=>{
  const f=await fixture(t),outside=join(f.root,'Elsewhere');await mkdir(outside);
  await symlink(outside,f.dir,process.platform==='win32'?'junction':'dir');
  bad(await f.call());
  assert.deepEqual(await readdir(outside),[]);
  const another=join(f.topic,'Other.pdf');await link(f.ref.pdfPath,another);
  bad(await f.call({}, {...f.ref,pdfPath:another}));
});
