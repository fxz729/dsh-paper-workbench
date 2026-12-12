import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {createDemoPdf} from '../examples/generate-demo.mjs';
import {createPaperRuntime} from '../dist/library-runtime.js';
import {createZoteroBridge} from '../dist/zotero.js';
import {connect,portOf,itemKey,ZoteroError} from '../dist/zotero-local.js';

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
 f.info=info;f.starts=0;f.permissions=0;f.patches=[];f.keyText='k'.repeat(32);
 const transport=async(port,path,data,meta,write)=>{
   assert.equal(port,f.defaultPort||25251);
   if(f.offline)throw Object.assign(new ZoteroError('offline'),{refused:true});
   const send=(v,status=200)=>({status,text:typeof v==='string'?v:JSON.stringify(v),headers:{'x-zotero-version':'10','zotero-api-version':'3','zotero-server-id':f.server}});
   if(path==='/api/')return send('ok');
   if(path==='/api/local/authorize'){
     assert.equal(write.server,f.server);assert.equal(write.key,undefined);
     assert.equal(data.appName,'DSH Paper Workbench');
     f.permissions++;
     await f.onAuthorize?.();
     return f.denied?send({denied:true},403):send({key:f.keyText,remember:f.remember||false});
   }
   if(path===base+'/'+key&&write){
     assert.equal(write.server,f.server);
     assert.equal(write.key,f.keyText);
     if(f.stale||write.version!==info.version)return send({},412);
     if(f.revoked)return send({},401);
     f.patches.push(data);
     if(data.title)f.title=data.title;
     Object.assign(info.data,data);
     info.version++;
     return send('',204);
   }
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
 const z=createZoteroBridge({owner:()=>({dir,runtime}),transport,launch:async(key,reader)=>({key,reader}),
   start:async()=>{f.starts++;f.offline=false;},wait:async()=>{}});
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

async function connectedPaper(t,policy='merge'){
 const {run,f,key,runtime}=await setup(t);
 const {plan}=await run('planImport',{key});
 const {id}=await run('import',{plan,confirm:true});
 const settings=sync=>run('settings',{address:25251,server:f.server,auto:true,sync:{policy,fields:['title','year','author','abstract'],...sync}});
 await settings({});
 const read=async()=>(await runtime.service.getDetails({paperId:id})).metadata;
 const edit=async updates=>{
   const {revision,bibliography}=await read();
   await runtime.service.updateDetails({paperId:id,revision,...updates,
     ...(updates.bibliography?{bibliography:{...bibliography,...updates.bibliography}}:{})});
 };
 const review=async()=>(await run('sync',{paperId:id,review:true})).result[0].review;
 const merge=(plan,choices,confirmWrite=false)=>run('merge',{plan,choices,confirm:true,confirmWrite});
 return {run,f,id,settings,read,edit,review,merge};
}

test('A three-way merge keeps both edits, does not expose the local grant and uses single-use authorization',async t=>{
 const {f,read,edit,review,merge,run}=await connectedPaper(t);
 f.title='Zotero revision';
 await edit({summaryText:'My notes'});
 const first=await review();
 assert.deepEqual(first.fields.map(r=>[r.key,r.choice]),[['title','pull'],['abstract','push']]);
 assert.equal(f.permissions,0);
 const choices={title:'pull',abstract:'push'};
 await assert.rejects(merge(first.plan,choices),/确认/);
 assert.equal(f.permissions,0);
 const plan=(await review()).plan,result=await merge(plan,choices,true);
 assert.deepEqual(f.patches,[{abstractNote:'My notes'}]);assert.equal(result.differences,0);
 assert.equal((await read()).bibliography.originalTitle,f.title);
 await assert.rejects(merge(plan,choices,true),/预览/);
 assert.equal(await review(),undefined);
 await edit({bibliography:{year:'2022'}});
 await merge((await review()).plan,{year:'push'},true);
 assert.equal(f.permissions,2);assert.deepEqual(f.patches.at(-1),{date:'2022'});
 assert.ok(!JSON.stringify(await run('local')).includes(f.keyText));
 assert.ok(!(await readFile(join(f.dir,'.dpr-zotero.json'),'utf8')).includes(f.keyText));
});

test('Conflict previews preserve the last common ancestor, precise dates and structured author names',async t=>{
 const {f,edit,read,review,merge,run,settings}=await connectedPaper(t);
 await edit({bibliography:{originalTitle:'Work title',year:'2024',firstAuthor:'A. User'}});
 f.title='Zotero title';f.info.data.date='2023-05-01';
 f.info.data.creators=[{firstName:'Ann',lastName:'Writer',creatorType:'author'},{name:'Other',creatorType:'author'}];
 await run('auto');
 const draft=await review(),byKey=Object.fromEntries(draft.fields.map(r=>[r.key,r]));
 assert.equal(byKey.title.choice,'skip');assert.match(byKey.title.reason,/两端/);
 assert.equal(byKey.author.push,false);assert.equal(byKey.year.push,false);
 await assert.rejects(merge(draft.plan,{year:'push'},true),/方向/);
 await settings({fields:['title'],policy:'zotero'});
 const limited=await review();assert.deepEqual(limited.fields.map(r=>[r.key,r.push,r.choice]),[['title',false,'pull']]);
 await merge(limited.plan,{title:'pull'});
 const record=(await read()).bibliography;
 assert.equal(record.originalTitle,f.title);assert.equal(record.firstAuthor,'A. User');assert.equal(record.year,'2024');
 assert.equal(f.permissions,0);
});

test('Changed revisions, forged fields, expired grants and changed folders never cause silent writes',async t=>{
 const {f,id,edit,review,merge,settings,run}=await connectedPaper(t,'workbench');
 await edit({summaryText:'Edited'});
 await assert.rejects(merge((await review()).plan,{tags:'push'},true),/字段/);
 const before=await review();f.info.version++;
 await assert.rejects(merge(before.plan,{abstract:'push'},true),/变化/);
 const local=await review();await edit({summaryText:'Changed'});
 await assert.rejects(merge(local.plan,{abstract:'push'},true),/修改/);
 assert.equal(f.permissions,0);
 f.denied=true;await assert.rejects(merge((await review()).plan,{abstract:'push'},true),/未授权/);
 f.denied=false;f.stale=true;await assert.rejects(merge((await review()).plan,{abstract:'push'},true),/变化/);
 f.stale=false;f.onAuthorize=()=>edit({summaryText:'New during authorization'});
 await assert.rejects(merge((await review()).plan,{abstract:'push'},true),/修改/);
 f.onAuthorize=null;
 const plan=(await review()).plan;
 const collectionId=f.runtime.catalog.listCollections().find(c=>c.name==='Local').collectionId;
 await settings({collectionId});
 await assert.rejects(merge(plan,{abstract:'push'},true),/预览/);
 assert.equal((await run('local')).papers.find(p=>p.id===id).inScope,false);
 await assert.rejects(review(),/范围/);
 assert.deepEqual(f.patches,[]);
 await assert.rejects(settings({policy:'other'}),/方向/);
 await assert.rejects(settings({fields:['tag']}),/字段/);
});

test('Background fill only touches empty in-scope metadata, and timers cannot launch Zotero or write it',async t=>{
 const {f,settings,run,read,edit}=await connectedPaper(t);
 await settings({fill:true,autoStart:true,interval:15});
 await edit({summaryText:'Do not touch'});
 f.info.data.creators=[{name:'A. Author',creatorType:'author'}];
 f.info.data.abstractNote='External';
 await run('auto');
 assert.equal((await read()).bibliography.firstAuthor,'A. Author');
 assert.equal((await read()).summary.text,'Do not touch');
 assert.equal((await run('auto')).result,undefined);
 assert.equal(f.permissions,0);
 await settings({fill:true,autoStart:true});f.offline=true;
 await assert.rejects(run('auto'),/offline/);assert.equal(f.starts,0);
 await assert.rejects(run('probe',{address:25251}),/自定义端口/);assert.equal(f.starts,0);
 f.defaultPort=(await run('local')).detected.port;
 const opened=await run('start',{address:''});assert.equal(opened.server,f.server);assert.equal(f.starts,1);
});

test('Remembered grants stay in memory and a revocation never triggers an unattended retry',async t=>{
 const {f,settings,run,edit,review,merge}=await connectedPaper(t);
 f.remember=true;
 await edit({summaryText:'One'});await merge((await review()).plan,{abstract:'push'},true);
 await edit({summaryText:'Two'});await merge((await review()).plan,{abstract:'push'},true);
 assert.equal(f.permissions,1);
 await edit({summaryText:'Three'});f.revoked=true;
 await assert.rejects(merge((await review()).plan,{abstract:'push'},true),/过期/);
 assert.equal(f.permissions,1);
 await run('auto');assert.equal(f.permissions,1);assert.equal(f.patches.length,2);
 f.revoked=false;await merge((await review()).plan,{abstract:'push'},true);
 assert.equal(f.permissions,2);
 f.info.data.abstractNote='X'.repeat(65537);
 await settings({policy:'zotero',fields:['abstract']});
 const draft=await review();
 assert.equal(draft.fields[0].pull,false);
 await assert.rejects(merge(draft.plan,{abstract:'pull'}),/方向/);
});

test('Background sync preserves intentionally cleared fields, including cleared summaries',async t=>{
 const {settings,run,edit,read}=await connectedPaper(t);
 await settings({fill:true});
 await edit({summaryText:'',bibliography:{originalTitle:''}});
 await run('auto');
 const local=await read();
 assert.equal(local.summary.text,'');
 assert.equal(local.bibliography.originalTitle,'');
});

test('HTTP authorization uses only the local endpoint with version and server preconditions',async t=>{
 const server=createServer(),log=[],serverId='fixture-server',token='t'.repeat(32);
 server.on('request',async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  log.push({path:req.url,method:req.method,headers:req.headers,payload:chunks.length?JSON.parse(Buffer.concat(chunks)):null});
  res.writeHead(req.method==='PATCH'?204:200,{'X-Zotero-Version':'10.0.10','Zotero-API-Version':'3','Zotero-Server-ID':serverId});
  res.end(req.url==='/api/local/authorize'?JSON.stringify({key:token,remember:false}):'');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const z=await connect(server.address().port,serverId);
 const auth=await z.authorize();await z.patch('ABCDE234',42,{title:'Edited'},auth.key);
 assert.deepEqual(log.map(r=>[r.method,r.path]),[['GET','/api/'],['POST','/api/local/authorize'],['PATCH','/api/users/0/items/ABCDE234']]);
 assert.equal(log[1].headers['zotero-server-id'],serverId);assert.equal(log[1].headers['zotero-api-key'],undefined);
 assert.equal(log[2].headers['zotero-server-id'],serverId);assert.equal(log[2].headers['zotero-api-key'],token);
 assert.equal(log[2].headers['if-unmodified-since-version'],'42');
 assert.deepEqual(log[2].payload,{title:'Edited'});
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
