import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDemoPdf} from '../examples/generate-demo.mjs';
import {createPaperRuntime} from '../dist/library-runtime.js';
import {createZoteroBridge} from '../dist/zotero.js';
import {connect,portOf,itemKey} from '../dist/zotero-local.js';

test('Zotero accepts loopback only, and checks the API and server identity',async()=>{
  assert.equal(portOf('http://localhost:23119/api/'),23119);
  assert.equal(portOf('24179'),24179);
  for(const address of ['0','99999','80','https://localhost:1234','http://remote.invalid:23119','http://localhost:23119/user','file:///pdf','127.0.0.1:1199/../']){
    assert.throws(()=>portOf(address));
  }
  for(const key of ['../x','1234','ABCDEFGH?','../../../../','abc defg'])assert.throws(()=>itemKey(key));
  await assert.rejects(connect(23119,null,async()=>({status:403})),/高级/);
  await assert.rejects(connect(23119,'other',async()=>({status:200,headers:{'x-zotero-version':'10','zotero-api-version':'3','zotero-server-id':'test'}})),/变化/);
});
async function setup(t){
 const home=await mkdtemp(join(tmpdir(),'dpr-zotero-')),dir=join(home,'library'),file=join(home,'PDF.pdf');
 await mkdir(join(dir,'Local'),{recursive:true});
 await writeFile(file,createDemoPdf());
 await writeFile(join(dir,'Local','Sample.pdf'),createDemoPdf({title:'Work copy'}));
 const runtime=createPaperRuntime(dir,{});
 await runtime.ready;
 const f={dir,file,runtime,id:runtime.catalog.listPapers()[0].paperId,posts:[],target:1,server:'test',title:'A source',url:pathToFileURL(file).href};
 const key='ABCDE234',attachment='ABCDE235',stored='ABCDE236';
 const base='/api/users/0/items',info={key,version:1,data:{itemType:'journalArticle',title:f.title,abstractNote:'Abstract',date:'2021'}};
 const att={key:attachment,data:{parentItem:key,itemType:'attachment',contentType:'application/pdf',filename:'PDF.pdf'}};
 const exported={key:stored,data:{title:'Sample',itemType:'attachment',contentType:'application/pdf',filename:'Sample.pdf'}};
 const transport=async(port,path,data,meta)=>{
   assert.equal(port,25251);
   const send=(v,status=200)=>({status,text:typeof v==='string'?v:JSON.stringify(v),headers:{'x-zotero-version':'10','zotero-api-version':'3','zotero-server-id':f.server}});
   if(path==='/api/')return send('ok');
   if(path==='/connector/getSelectedCollection')return send({libraryID:1,libraryName:'Test',id:f.target,name:'Test collection',editable:true,libraryEditable:true,filesEditable:true});
   if(path.startsWith(base+'/top?'))return send([]);
   if(path.startsWith(base+'?itemType='))return send(f.exported?[exported]:[]);
   if(path===base+'/'+key)return send({...info,data:{...info.data,title:f.title}});
   if(path===base+'/'+key+'/children')return send([att]);
   if(path===base+'/'+attachment)return send(att);
   if(path===base+'/'+attachment+'/file/view/url')return send(f.url);
   if(path===base+'/'+stored)return send(exported);
   if(path===base+'/'+stored+'/file/view/url')return send(exported.data.url);
   if(path==='/connector/saveStandaloneAttachment'){
     f.posts.push(path);if(f.timeout)throw Error('interrupted');
     assert.deepEqual(data,await readFile(join(dir,'Local','Sample.pdf')));
     f.exported=true;exported.data.url=meta.url;return send({canRecognize:true},201);
   }
   throw Error('Unexpected path '+path);
 };
 const z=createZoteroBridge({owner:()=>({dir,runtime}),transport,launch:async(key,reader)=>({key,reader})});
 t.after(async()=>{await z.stop();await runtime.stop();await rm(home,{recursive:true,force:true});});
 f.run=(op,data={})=>z.run({op,...data});
 await f.run('settings',{address:25251,server:f.server,auto:true});
 return {...f,key,f};
}
test('Import is explicit. It copies a verified PDF, deduplicates by attachment and hash, and protects local edits.',async t=>{
 const {run,runtime,key,file,f}=await setup(t);
 const draft=await run('planImport',{key});
 assert.equal(runtime.catalog.listPapers().length,1);
 await assert.rejects(run('import',{plan:draft.plan}),/核对/);
 const plan=(await run('planImport',{key})).plan;
 const {id}=await run('import',{plan,confirm:true});
 const ref=runtime.catalog.resolvePaper({paperId:id});
 assert.notEqual(ref.pdfPath,file);assert.deepEqual(await readFile(file),await readFile(ref.pdfPath));
 await assert.rejects(run('import',{plan,confirm:true}),/预览/);
 await assert.rejects(run('planImport',{key}),/已有关联/);
 const meta=(await runtime.service.getDetails({paperId:id})).metadata;
 assert.equal(meta.summary.text,'Abstract');
 await runtime.service.updateDetails({paperId:id,revision:meta.revision,summaryText:'Edited'});
 f.title='New title';await run('auto');
 assert.equal((await run('cache',{paperId:id})).record.title,'New title');
 await assert.rejects(run('applyMetadata',{paperId:id,confirm:true}),/已经编辑/);
 await run('unlink',{paperId:id,confirm:true});
 const same=await run('planImport',{key});
 assert.equal(same.existing,true);
 assert.equal((await run('import',{plan:same.plan,confirm:true})).id,id);
 const old=await readFile(ref.pdfPath);await writeFile(file,createDemoPdf({title:'Revised'}));
 assert.match((await run('sync',{paperId:id})).result[0].problem,/修改/);
 assert.deepEqual(await readFile(ref.pdfPath),old);
 assert.deepEqual(f.posts,[]);
});
test('Source changes and unsupported URLs stop an import. A different PDF cannot be linked silently.',async t=>{
 const {key,file,id,run,f}=await setup(t);
 await assert.rejects(run('planImport',{key,paperId:id}),/内容不同/);
 const {plan}=await run('planImport',{key});await writeFile(file,createDemoPdf({title:'Changed'}));
 await assert.rejects(run('import',{plan,confirm:true}),/内容已变/);
 f.url='https://example.invalid/foo.pdf';await assert.rejects(run('planImport',{key}),/本机/);
});
test('Standalone import uses Zotero Connector exactly once, verifies the selected target and checks the resulting bytes',async t=>{
 const {run,id,f}=await setup(t);
 const make=()=>run('planExport',{paperId:id,mode:'standalone'});
 const first=await make();assert.ok(first.standalone&&first.withPdf);
 f.target++;await assert.rejects(run('export',{plan:first.plan,confirm:true}),/切换/);
 assert.equal(f.posts.length,0);
 const {plan}=await make();const result=await run('export',{plan,confirm:true});
 assert.equal(result.problem,undefined);assert.deepEqual(f.posts,['/connector/saveStandaloneAttachment']);
 await assert.rejects(make(),/关联/);
 const open=await run('open',{paperId:id,reader:true});assert.equal(open.key,'ABCDE236');
});
test('Uncertain Connector writes are persisted for review and never retried by the auto sync',async t=>{
 const {run,id,f}=await setup(t);
 const make=()=>run('planExport',{paperId:id,mode:'standalone'});
 const {plan}=await make();f.timeout=true;await assert.rejects(run('export',{plan,confirm:true}),/导出/);
 await run('auto');await assert.rejects(make(),/导出/);
 assert.equal((await run('local')).papers[0].link.pending,true);
 assert.equal(f.posts.length,1);
});
