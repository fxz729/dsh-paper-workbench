'use strict';
// Run with: node --loader ./tests/sdk-contract-fixture-loader.mjs tests/zotero-browser.cjs
// Real browser + host + temporary library. The loopback peer is a synthetic
// Zotero API fixture. No system Zotero process, personal library or real grant.
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {writeFile,readFile}=require('node:fs/promises');
const {existsSync}=require('node:fs');
const {dirname,join}=require('node:path');
const {tmpdir}=require('node:os');
const {chromium}=require('playwright');
const {start}=require('./demo-fixture.cjs');

async function run(){
 const fixture=await start();
 const {paperId,runtime}=fixture;
 const server='fixture-1234',key='ABCDEFGH',secret='t'.repeat(32);
 const errors=[],requests=[];
 const remote={key,version:1,data:{itemType:'journalArticle',title:'Initial title',date:'2021'}};
 const peer=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const payload=chunks.length?JSON.parse(Buffer.concat(chunks)):null;
  const send=(status,data={})=>{
   res.writeHead(status,{'X-Zotero-Version':'10.0.10','Zotero-API-Version':'3','Zotero-Server-ID':server});
   res.end(status===204?'':JSON.stringify(data));
  };
  const path=req.url,item='/api/users/0/items/'+key;
  if(path==='/api/'&&req.method==='GET')return send(200);
  if(path==='/connector/getSelectedCollection')return send(200,{libraryID:1,libraryName:'Fixture',editable:true,filesEditable:true});
  if(path.startsWith('/api/users/0/collections?')||path.startsWith('/api/users/0/items/top?'))return send(200,[]);
  if(path===item&&req.method==='GET')return send(200,remote);
  requests.push({path,method:req.method,payload});
  if(req.headers['zotero-server-id']!==server)return send(412);
  if(path==='/api/local/authorize'&&req.method==='POST')return send(200,{key:secret,remember:false});
  if(path===item&&req.method==='PATCH'){
   if(req.headers['zotero-api-key']!==secret)return send(401);
   if(req.headers['if-unmodified-since-version']!==String(remote.version))return send(412);
   Object.assign(remote.data,payload);remote.version++;return send(204);
  }
  return send(404);
 });
 let browser;
 try{
  await new Promise(resolve=>peer.listen(0,'127.0.0.1',resolve));
  const {entity,metadata}=await runtime.service.getDetails({paperId});
  const dir=dirname(dirname(dirname(entity.pdfPath)));
  assert.ok(dir.startsWith(join(tmpdir(),'dsh-public-workbench-')));
  const index=join(dir,'.dpr-zotero.json');
  await writeFile(index,JSON.stringify({format:1,port:peer.address().port,server,auto:false,
    links:{[paperId]:{server,key,record:{title:'Initial title',tags:[]}}}}),{flag:'wx'});
  const saved=await runtime.service.updateDetails({paperId,revision:metadata.revision,bibliography:{originalTitle:'Initial title',year:'2021'}});
  const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p));
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const page=await browser.newPage({viewport:{width:1160,height:720},serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin!==fixture.origin){errors.push('external');return route.abort();}
    return route.continue();
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(fixture.origin+'/paper-reader/batch?settings=zotero');
  const frame=page.frameLocator('#zotero-frame'),find=selector=>frame.locator(selector);
  const done=()=>find('#progress').waitFor({state:'hidden'});
  const click=async selector=>{await find(selector).click();await done();};
  await find('#connection').filter({hasText:'已连接'}).waitFor();
  assert.equal(await find('h1').isVisible(),false);
  assert.equal(await find('#back').isVisible(),false);
  assert.ok(await page.locator('.settings-nav').isVisible());
  await click('[data-page=sync]');await click('#syncAll');
  assert.deepEqual(requests,[]);
  await runtime.service.updateDetails({paperId,revision:saved.metadata.revision,
    bibliography:{originalTitle:'Initial title',year:'2024'}});
  remote.data.title='Remote title';remote.version++;
  await click('[data-page=settings]');
  await find('#policy').selectOption('merge');await find('#autoSync').check();
  await click('[data-page=sync]');
  await find('#actions button').filter({hasText:'继续编辑'}).click();
  await done();assert.equal(await find('#policy').inputValue(),'merge');
  await find('#interval').selectOption('15');await click('#save');
  assert.equal(await find('#saved').innerText(),'已保存');
  await click('[data-page=sync]');await find('#links input').check();await click('#syncAll');
  assert.deepEqual(requests,[]);
  assert.deepEqual(await find('.diffField select').evaluateAll(els=>els.map(e=>e.value)),['pull','push']);
  assert.equal(await find('#actions button').isDisabled(),true);
  await find('#content input[type=checkbox]').check();
  await click('#actions button');
  assert.match(await find('#modalStatus').innerText(),/完成 1 篇/);
  assert.equal(requests.length,2);assert.equal(requests[0].path,'/api/local/authorize');
  assert.equal(requests[1].method,'PATCH');assert.deepEqual(requests[1].payload,{date:'2024'});
  assert.equal(remote.data.date,'2024');
  assert.equal((await runtime.service.getDetails({paperId})).metadata.bibliography.originalTitle,remote.data.title);
  assert.ok(!(await readFile(index,'utf8')).includes(secret));
  await click('#close');
  await page.setViewportSize({width:420,height:620});
  await click('[data-page=settings]');
  assert.equal(await find('#interval').inputValue(),'15');
  assert.ok(await find('body').evaluate(body=>body.scrollWidth<=body.clientWidth+1));
  await page.goto(fixture.origin+'/paper-reader/batch?settings=zotero&paperId='+paperId);
  await find('#links .entry').waitFor();
  assert.equal(await find('#syncSearch').inputValue(),entity.name);
  const other=runtime.catalog.listPapers().find(r=>r.paperId!==paperId);
  await page.goto(fixture.origin+'/paper-reader/batch?settings=zotero&paperId='+other.paperId);
  await find('#locals input:checked').waitFor();
  assert.equal(await find('#localSearch').inputValue(),other.name);
  await page.goto(fixture.origin+'/paper-reader/batch?settings=zotero&collectionId='+entity.collectionId);
  await find('#target').waitFor();await done();
  assert.equal(await find('#target').inputValue(),entity.collectionId);
  assert.equal(requests.length,2);
  assert.deepEqual(errors,[]);assert.deepEqual(fixture.paid,[]);
  console.log('ZOTERO_BROWSER_OK: embedded settings and guarded bidirectional merge with synthetic HTTP peer');
 }finally{
  await browser?.close();
  await new Promise(resolve=>peer.close(resolve));
  await fixture.close();
 }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
