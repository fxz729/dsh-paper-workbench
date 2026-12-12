'use strict';
// A disposable profile and a localhost OpenAI-shaped test service. No real
// credentials, desktop application, remote server or file outside the fixture.
const {chromium}=require('playwright');
const {createServer}=require('node:http');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {existsSync}=require('node:fs');
const {mkdtemp,mkdir,writeFile,readFile,rm}=require('node:fs/promises');
const assert=require('node:assert/strict');
async function run(){
 const root=await mkdtemp(join(tmpdir(),'dpr-services-ui-')),dataDir=join(root,'library'),home=join(root,'home');
 process.env.DSH_HOME=home;
 for(const key of ['OPENAI_API_KEY','MINERU_API_KEY','DSH_MINERU_LOCAL_URL','DSH_PAPER_READER_DATA','DSH_EMBED_API_KEY','TYPESAFE_API_KEY'])delete process.env[key];
 let runtime,handler,dispose,browser,server;
 const errors=[],tests=[],secret='fixture-old-endpoint-secret',second='fixture-second-secret';
 try{
   await mkdir(dataDir,{recursive:true});await mkdir(home,{recursive:true});
   const {createPaperRuntime}=await import('../src/library-runtime.js'),{registerRoutes}=await import('../src/host.js');
   const {translateConfigPath}=await import('../src/translate-config.js');
   const send=(res,data)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data));};
   server=createServer(async(req,res)=>{
     if(req.url==='/v1/chat/completions'||req.url==='/v2/chat/completions'){
       let body='';for await(const chunk of req)body+=chunk;
       const payload=JSON.parse(body);
       if(payload.max_tokens!==1||payload.messages[0]?.content!=='ping')errors.push('unexpected model request');
       tests.push({path:req.url,model:payload.model,keyOk:req.headers.authorization==='Bearer '+(req.url.startsWith('/v1/')?secret:second)});
       send(res,{choices:[{message:{content:'ok'}}]});return;
     }
     if(req.url==='/health'){send(res,{status:'healthy',version:'local-test'});return;}
     if(!handler||!req.url.startsWith('/paper-reader')){res.writeHead(404);res.end();return;}
     handler(req,res);
   });
   await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
   const origin='http://127.0.0.1:'+server.address().port;
   const file=translateConfigPath(home);
   await mkdir(join(home,'.dsh-paper-reader'),{recursive:true});
   await writeFile(file,JSON.stringify({baseUrl:origin+'/v1',model:'local-example',apiKey:secret}));
   const config={dataDir,dshHome:home,mineru:{mode:'off'}};
   runtime=createPaperRuntime(dataDir,config,{request:async()=>{throw Error('remote request forbidden');}});await runtime.ready;
   registerRoutes({webServer:{register:r=>{handler=r.handler;return()=>{};}},connection:{requestRejection:()=>undefined},
     sessionController:{list:async()=>({items:[]})},workspaceRegistry:{archivedSessionIds:[]},effect:fn=>{dispose=fn();}},config,{runtime,translateConfigHome:home});
   const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p));
   browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
   const page=await browser.newPage({viewport:{width:1070,height:760},serviceWorkers:'block'});page.setDefaultTimeout(7000);
   page.on('pageerror',e=>errors.push(e.message));
   await page.route('**/*',route=>{
     const u=new URL(route.request().url());
     if(u.origin===origin||['blob:','data:'].includes(u.protocol))return route.continue();
     errors.push('unexpected remote request');return route.abort();
   });
   const shot=async name=>{if(process.env.DPR_SHOTS)await page.screenshot({path:join(process.env.DPR_SHOTS,name+'.png'),animations:'disabled'});};
   const click=selector=>page.locator(selector).click(),fill=(selector,text)=>page.locator(selector).fill(text);
   const dialog=page.locator('#endpoint-dialog'),cards=page.locator('#provider-list .provider-card');
   const saved=()=>dialog.waitFor({state:'hidden'});
   const preferred=async name=>page.locator('.provider-card[aria-current=true]').filter({hasText:name}).waitFor();
   await page.goto(origin+'/paper-reader/batch?settings=parser');
   assert.equal(await page.locator('.settings-nav [data-dpr-settings-tab=parser]').count(),0);
   await page.locator('#parse-info').filter({hasText:'内置'}).waitFor();
   await page.locator('#parser-mode').selectOption('local');
   await fill('#parse-url',origin);
   await click('#service-translation');await preferred('local-example');
   await click('#service-parser');assert.equal(await page.locator('#parse-url').inputValue(),origin);
   await click('#parse-test');
   await page.locator('#parse-info').filter({hasText:'服务可以连接'}).waitFor();
   await click('#parse-save');await page.locator('#parse-info').filter({hasText:'本地 MinerU'}).waitFor();
   await page.goto(origin+'/paper-reader/batch?settings=translation');
   await preferred('local-example');
   assert.equal(await cards.count(),1);assert.equal(await dialog.isVisible(),false);
   assert.equal(await page.locator('#translation-panel input').count(),0);
   assert.equal((await page.locator('body').innerText()).includes(secret),false);
   await click('[data-action=edit]');
   assert.equal(await page.locator('#provider-key').inputValue(),'');
   await fill('#provider-base-url',origin+'/v2');await click('#provider-save');
   await page.locator('#cfg-status').filter({hasText:'请输入'}).or(page.locator('#cfg-status').filter({hasText:'输入 API Key'})).waitFor();
   assert.equal(tests.length,0);
   await fill('#provider-base-url',origin+'/v1');await fill('#provider-name','本地服务');
   await click('#cfg-save');await saved();
   assert.equal(tests.length,1);assert.equal(tests[0].keyOk,true);
   await preferred('本地服务');
   await click('#provider-add');
   await fill('#provider-name','备用服务');await fill('#provider-base-url',origin+'/v2');
   await fill('#provider-model','standby');await fill('#provider-key',second);await fill('#provider-concurrency','3');
   await click('#provider-save');await saved();
   assert.equal(tests.length,1);
   assert.equal(await cards.count(),2);
   await preferred('本地服务');await shot('services-list');
   const standby=cards.filter({hasText:'备用服务'});
   await standby.locator('[data-action=up]').click();await preferred('备用服务');
   await standby.locator('[data-action=test]').click();
   await page.locator('#service-status').filter({hasText:'测试通过'}).waitFor();
   assert.equal(tests.length,2);assert.equal(tests[1].model,'standby');assert.ok(tests[1].keyOk);
   await standby.locator('[data-action=disable]').click();await preferred('本地服务');
   await standby.locator('[data-action=enable]').click();await preferred('备用服务');
   await standby.locator('[data-action=edit]').click();await fill('#provider-model','standby-next');await click('#provider-save');await saved();
   const current=JSON.parse(await readFile(file,'utf8'));
   assert.equal(current.providers.find(p=>p.model==='standby-next').apiKey,second);
   assert.equal(current.providers.find(p=>p.model==='local-example').apiKey,secret);
   await page.setViewportSize({width:360,height:700});
   await standby.locator('[data-action=edit]').click();
   assert.equal(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth),0);
   await fill('#provider-key','discarded-draft');await page.keyboard.press('Escape');
   assert.ok(await dialog.isVisible());
   await click('#provider-cancel');
   assert.equal(await page.locator('#provider-key').inputValue(),'');
   assert.equal(await page.locator('#translation-panel').evaluate(el=>el.scrollWidth-el.clientWidth),0);
   await standby.locator('[data-action=delete]').click();await click('#decline');assert.equal(await cards.count(),2);
   await standby.locator('[data-action=delete]').click();await click('#agree');await preferred('本地服务');
   assert.equal(await cards.count(),1);
   await click('#dpr-settings-back');await click('#cfg-open');await preferred('本地服务');
   assert.equal(await dialog.isVisible(),false);
   assert.deepEqual(errors,[]);
   console.log('SERVICE_SETTINGS_OK',JSON.stringify({legacyMigration:true,localTestRequests:tests.length,remoteCalls:0,errors}));
 }catch(error){console.error({errors});throw error;}
 finally{
   await browser?.close();await dispose?.();await runtime?.stop();
   if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
   await rm(root,{recursive:true,force:true});
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
