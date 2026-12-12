'use strict';
// A real reader, annotation route and disk store with disposable PDFs. The
// second pass starts a separate backend process and an empty browser profile.
const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {createServer}=require('node:http');
const {existsSync}=require('node:fs');
const {mkdtemp,mkdir,readFile,writeFile,readdir,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {resolve,dirname,basename,join}=require('node:path');
const {createHash}=require('node:crypto');
const digest=async file=>createHash('sha256').update(await readFile(file)).digest('hex');
const isFixture=dir=>dirname(dir)===resolve(tmpdir())&&/^dpr-annotation-e2e-[a-zA-Z0-9]+$/.test(basename(dir));
const setupPaths=scope=>({library:join(scope,'library'),home:join(scope,'profile'),
  first:join(scope,'library','论文','A.pdf'),second:join(scope,'library','论文','B.pdf')});

async function serve(){
  const scope=process.env.DPR_TEST_ANNOTATIONS;
  assert.ok(process.send&&scope&&isFixture(scope));
  const {library,home}=setupPaths(scope);
  process.env.DSH_HOME=home;process.env.DSH_PAPER_READER_DATA=library;
  const {registerRoutes}=await import('../src/host.js');
  const {createPaperRuntime}=await import('../src/library-runtime.js');
  const config={dataDir:library,dshHome:home,mineru:{mode:'off'}};
  const runtime=createPaperRuntime(library,config,{request:async()=>{throw Error('No model calls in the annotation test');}});
  await runtime.ready;
  const ids=Object.fromEntries(runtime.catalog.listPapers().map(paper=>[paper.name,paper.paperId]));
  let handler,dispose;
  registerRoutes({
    webServer:{register(route){handler=route.handler;return()=>{};}},
    connection:{requestRejection:()=>undefined},
    workspaceController:{},workspaceRegistry:{archivedSessionIds:[]},
    sessionController:{list:async()=>({items:[]})},
    effect(fn){dispose=fn();},
  },config,{runtime});
  const server=createServer((req,res)=>{
    const route=new URL(req.url,'http://127.0.0.1').pathname;
    if(req.method!=='GET'&&!/^\/paper-reader\/api\/(readers\/\w+|annotations)$/.test(route)){
      res.writeHead(403,{'content-type':'application/json'});res.end('{"error":"test guard"}');return;
    }
    handler(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let closing;
  const stop=()=>closing||=(async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    await dispose();await runtime.stop();
    if(process.connected)process.disconnect();
  })();
  process.once('message',()=>void stop());
  process.once('disconnect',()=>void stop());
  process.send({origin:'http://127.0.0.1:'+server.address().port,ids});
}
async function boot(scope){
  const child=fork(__filename,['--annotation-fixture'],{windowsHide:true,env:{...process.env,DPR_TEST_ANNOTATIONS:scope}});
  const exited=new Promise(resolve=>child.once('exit',resolve));
  const ready=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(Error('annotation fixture start timeout'));},15000);
    child.once('message',value=>{clearTimeout(timer);resolve(value);});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    exited.then(code=>{clearTimeout(timer);reject(Error('fixture exited '+code));});
  });
  return {...ready,async close(){
    if(child.connected)child.send('stop');
    const timer=setTimeout(()=>child.kill(),8000);
    try{assert.equal(await exited,0);}finally{clearTimeout(timer);}
  }};
}
const pane='#pdf-pane',paper='#pdf-pages .page[data-page="1"]';
const toggle='#dpr-annotation-strip button[aria-controls="dpr-pdf-toolbar"]';
const note='重开后应保留这条便笺',text='边注内容';
const errors=[];
async function openReader(browser,backend){
  const context=await browser.newContext({viewport:{width:1060,height:820},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==backend.origin&&!['blob:','data:'].includes(url.protocol)){errors.push('external request');return route.abort();}
    return route.continue();
  });
  await context.routeWebSocket('**/*',socket=>{errors.push('external websocket');socket.close();});
  const p=await context.newPage();
  p.setDefaultTimeout(10000);
  p.on('pageerror',error=>errors.push(error.message));
  const $=s=>p.locator(s),click=s=>$(s).click();
  const state=()=>p.evaluate(()=>[document.getElementById('interaction-mode').value,document.getElementById('annotation-tool').value]);
  const annotations=()=>p.evaluate(async()=>api('/annotations?paperId='+current.paperId+'&variant=orig'));
  const wait=async()=>{
    await $('#dpr-annotation-strip[data-unified]').waitFor();
    await p.waitForFunction(()=>document.querySelector('#pdf-pages .page')?._dprPainted);
  };
  const open=async id=>{await p.goto(backend.origin+'/paper-reader/?dock=1&paperId='+id);await wait();};
  const expand=async value=>{
    if(await $('#dpr-pdf-toolbar').isVisible()!==value)await click(toggle);
    await $('#dpr-pdf-toolbar').waitFor({state:value?'visible':'hidden'});
  };
  const tool=async key=>{
    const button='[data-pdf-tool="'+key+'"]';
    if(await $(button).getAttribute('aria-pressed')!=='true')await click(button);
    await $(button+'[aria-pressed=true]').waitFor();
    assert.deepEqual(await state(),['select',key]);
  };
  const save=async action=>{
    const [response]=await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/paper-reader/api/annotations'&&r.request().method()==='POST'),action()]);
    assert.equal(response.status(),200,'a real library write must finish successfully');
    const value=await response.json();
    assert.equal(value.storage,'library');assert.ok(value.version);
    await p.waitForFunction(()=>!window.DprNativeAnnotationBusy());
    assert.equal(await $('#ask-pop').isVisible(),false,'annotation gestures must not trigger a model question');
    return value.items;
  };
  const drag=async (points,page=1)=>{
    const box=await $('#pdf-pages .page[data-page="'+page+'"]').boundingBox();
    const [[x,y],...tail]=points;
    await p.mouse.move(box.x+x,box.y+y);await p.mouse.down();
    try{for(const [px,py] of tail)await p.mouse.move(box.x+px,box.y+py,{steps:7});}
    finally{await p.mouse.up();}
  };
  const mark=async (type,points,page=1)=>{
    await tool(type);
    const rows=await save(()=>drag(points,page));
    const entry=rows.find(item=>item.type===type&&item.page===page);
    assert.ok(entry,'missing '+type+' annotation');
    return entry;
  };
  await open(backend.ids.A);
  return {context,p,$,click,state,wait,expand,open,tool,save,drag,mark,annotations};
}

async function exercise(first) {
  const {p,$,state,click,wait,expand,tool,save,mark,drag,annotations}=first;
  assert.deepEqual(await state(),['select','none']);
  assert.equal(await $(toggle).getAttribute('aria-expanded'),'false');
  assert.equal(await $('#dock-reader-native').isVisible(),false);
  await click('[data-reader-mode=move]');
  assert.deepEqual(await state(),['move','none']);
  assert.ok(await $(pane).evaluate(node=>node.classList.contains('dpr-grab')));
  await drag([[100,250],[100,120]]);
  assert.ok(await $(pane).evaluate(node=>node.scrollTop>60));
  await click('[data-reader-mode=select]');assert.deepEqual(await state(),['select','none']);
  await p.mouse.move(300,350);await p.mouse.wheel(0,-600);await p.waitForFunction(()=>document.getElementById('pdf-pane').scrollTop<1);
  await expand(true);
  assert.equal(await $('[data-pdf-tool]').count(),11);
  await p.reload();await wait();await $('#dpr-pdf-toolbar').waitFor();
  await click('[data-pdf-swatch="#4879bf"]');
  assert.equal(await $('#annotation-color').inputValue(),'#4879bf');
  await $('#annotation-width').fill('3');
  await $('#annotation-width').press('Tab');
  const rectangle=await mark('rectangle',[[130,103],[256,172]]);
  assert.equal(rectangle.color,'#4879bf');assert.equal(rectangle.width,3);
  assert.equal((await save(()=>click('#annotation-undo'))).length,0);
  assert.equal((await save(()=>click('#annotation-redo'))).length,1);
  const rectangleShape=$(paper+' .dpr-saved-layer [data-annotation-id="'+rectangle.id+'"]');
  await rectangleShape.waitFor({state:'attached'});
  const geometry=async()=>{
    const a=await rectangleShape.boundingBox(),box=await $(paper).boundingBox();
    assert.ok(a.width>0&&a.height>0);
    return [(a.x-box.x)/box.width,(a.y-box.y)/box.height,a.width/box.width,a.height/box.height];
  };
  const initial=await geometry(),beforeWidth=(await $(paper).boundingBox()).width;
  await click('#zoom-in');
  await p.waitForFunction(w=>{
    const page=document.querySelector('#pdf-pages .page');
    return page?.style.zoom==='1'&&page.getBoundingClientRect().width>w+50;
  },beforeWidth);
  await rectangleShape.waitFor({state:'attached'});
  const enlarged=await geometry();
  assert.ok(initial.every((n,i)=>Math.abs(n-enlarged[i])<.004),'annotation anchors moved when zooming');
  await click('#zoom-fit');
  await p.waitForFunction(w=>{
    const page=document.querySelector('#pdf-pages .page');
    return page?.style.zoom==='1'&&Math.abs(page.getBoundingClientRect().width-w)<3;
  },beforeWidth);
  await p.mouse.move(220,315);await p.mouse.wheel(0,-900);
  await p.waitForFunction(()=>document.getElementById('pdf-pane').scrollTop<1);
  await tool('select-mark');
  const shape=await rectangleShape.boundingBox();
  await p.mouse.click(shape.x+shape.width/2,shape.y+2);
  await $('#annotation-panel').waitFor();
  await $('#annotation-note').fill('修订后的矩形');
  const edited=await save(()=>click('#annotation-save'));
  assert.ok(edited.some(row=>row.id===rectangle.id&&row.note==='修订后的矩形'));
  await $('#annotation-list button').filter({hasText:'修订后的矩形'}).click();
  assert.ok(!(await save(()=>click('#annotation-delete'))).some(row=>row.id===rectangle.id));
  await click('#annotation-close');
  assert.equal((await save(()=>click('#annotation-undo'))).length,1);
  await tool('note');await drag([[454,220],[480,240]]);
  await $('#annotation-note').fill(note);
  await click('[data-pdf-tool=arrow]');
  assert.equal(await $('#annotation-note').inputValue(),note);
  assert.equal(await $('#annotation-panel').isVisible(),true);
  assert.ok((await save(()=>click('#annotation-save'))).some(item=>item.note===note));
  await click('#annotation-close');
  await tool('freetext');await drag([[112,300],[346,364]]);
  await $('#annotation-note').fill(text);
  assert.ok((await save(()=>click('#annotation-save'))).some(item=>item.note===text));
  await click('#annotation-close');
  const stroke=await mark('ink',[[120,410],[157,430],[193,399],[247,420],[315,391]]);
  assert.ok(stroke.points.length>10,'freehand path retains intermediate points');
  const marker=await mark('marker',[[334,417],[438,420],[542,410]]);
  assert.ok(marker.points.length>6);
  for(const [kind,coords] of [
    ['ellipse',[[590,102],[715,179]]],
    ['line',[[300,110],[445,165]]],
    ['arrow',[[544,290],[659,247]]],
  ])await mark(kind,coords);
  for(const [type,phrase] of [['highlight','A small library'],['underline','Keep each source']]){
    await tool(type);
    const line=$(paper+' .textLayer span').filter({hasText:phrase}).first();
    await line.scrollIntoViewIfNeeded();
    const rect=await line.boundingBox();
    const rows=await save(async()=>{
      await p.mouse.move(rect.x+1,rect.y+rect.height/2);await p.mouse.down();
      await p.mouse.move(rect.x+rect.width*.6,rect.y+rect.height/2,{steps:12});
      await p.waitForFunction(()=>window.DprSelection?.current()?.rects.length===1);
      await p.mouse.up();
    });
    assert.equal(rows.find(item=>item.type===type)?.rects.length,1);
  }
  await click('[data-reader-mode=select]');
  const saved=await annotations();
  assert.equal(saved.items.length,10);assert.equal(saved.storage,'library');
  assert.equal(await $(paper+' .dpr-saved-layer [data-annotation-id]').count(),saved.items.length);
  await $('#page-input').fill('2');await $('#page-input').press('Enter');
  await p.waitForFunction(()=>{
    const next=document.querySelector('#pdf-pages .page[data-page="2"]');
    return next?._dprPainted&&Math.abs(next.getBoundingClientRect().top-document.querySelector('#pdf-pane').getBoundingClientRect().top)<20;
  });
  await mark('ink',[[360,215],[417,198],[503,264]],2);
  return (await annotations()).items;
}

async function verifyReopened(reader,saved){
  const {p,$,annotations,click,expand,wait,state}=reader;
  const data=await annotations();
  assert.equal(data.storage,'library');
  assert.deepEqual(data.items,saved);
  assert.equal(data.items.length,11);
  const layer=$(paper+' .dpr-saved-layer');
  await layer.locator('[data-annotation-id]').first().waitFor({state:'attached'});
  for(const type of ['highlight','underline','note','freetext','ink','marker','rectangle','ellipse','line','arrow']){
    assert.equal(await layer.locator('[data-annotation-type="'+type+'"]').count(),1,type+' must reappear');
  }
  await expand(true);
  await click('#annotation-open');
  await $('#annotation-list button').filter({hasText:note}).waitFor();
  await $('#annotation-list button').filter({hasText:text}).waitFor();
  const filter=$('#annotation-panel input[type=search]');
  await filter.fill('重开后');
  assert.equal(await $('#annotation-list button:visible').count(),1);
  assert.ok(await $('#annotation-list button').filter({hasText:note}).isVisible());
  await filter.clear();
  assert.equal(await $('#annotation-list button:visible').count(),saved.length);
  await click('#annotation-close');
  await click('[data-reader-mode=move]');assert.deepEqual(await state(),['move','none']);
  await p.keyboard.press('Escape');assert.deepEqual(await state(),['select','none']);
  await p.setViewportSize({width:360,height:720});
  await click('#dpr-pdf-palette');await click('[data-pdf-swatch="#338168"]');
  assert.equal(await $('#annotation-color').inputValue(),'#338168');
  await p.keyboard.press('Escape');assert.equal(await $('#dpr-pdf-style').isVisible(),false);
  for(const width of [300,320,360,390,410,530,550,640,720,800,801,860,920,1000,1120,1320]){
    await p.setViewportSize({width,height:720});
    for(const expanded of [true,false]){
      await expand(expanded);
      for(const size of [13,16]){
        const problems=await p.evaluate(font=>{
          document.documentElement.style.setProperty('--reader-font',font+'px');
          const root=document.getElementById('dpr-annotation-strip');
          const elements=[...root.querySelectorAll('button,select,input,summary')].filter(el=>el.getBoundingClientRect().width);
          const errors=[];
          if(root.scrollWidth>root.clientWidth+1)errors.push('overflow');
          if(root.offsetHeight>130)errors.push('height '+root.offsetHeight);
          for(const el of elements){
            const r=el.getBoundingClientRect(),under=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            if(r.left<0||r.right>innerWidth+1||!el.contains(under))errors.push(el.id||el.getAttribute('aria-label')||el.textContent);
          }
          return errors;
        },size);
        assert.deepEqual(problems,[],width+'px / '+size+'px: '+problems);
      }
    }
  }
  await p.reload();await wait();
  assert.equal(await $(toggle).getAttribute('aria-expanded'),'false');
}

async function run(){
  const {chromium}=require('playwright');
  const scope=await mkdtemp(join(tmpdir(),'dpr-annotation-e2e-'));
  const {library,home,first,second}=setupPaths(scope);
  let browser,backend;
  try{
    await mkdir(home,{recursive:true});await mkdir(dirname(first),{recursive:true});
    const {createDemoPdf}=await import('../examples/generate-demo.mjs');
    await writeFile(first,createDemoPdf());await writeFile(second,createDemoPdf({title:'Another demo paper'}));
    const original=await digest(first),other=await digest(second);
    const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p));
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    backend=await boot(scope);
    const paperId=backend.ids.A;
    const reader=await openReader(browser,backend);
    const saved=await exercise(reader);
    await reader.context.close();
    await backend.close();backend=null;
    const store=join(library,'.dpr-annotations');
    const persisted=(await readdir(store,{recursive:true})).filter(name=>name.endsWith('.json'));
    assert.ok(persisted.length,'the local annotation store must be populated');
    assert.equal(await digest(first),original);
    backend=await boot(scope);
    assert.equal(backend.ids.A,paperId);
    const fresh=await openReader(browser,backend);
    await verifyReopened(fresh,saved);
    await fresh.open(backend.ids.B);
    assert.equal((await fresh.annotations()).items.length,0,'annotations must not leak between documents');
    assert.equal(await fresh.$('.dpr-saved-layer [data-annotation-id]').count(),0);
    await fresh.open(paperId);
    assert.deepEqual((await fresh.annotations()).items,saved);
    await fresh.context.close();
    assert.equal(await digest(first),original);assert.equal(await digest(second),other);
    assert.deepEqual(errors,[]);
    console.log('TOOLBAR_BROWSER_OK: 11 controls, 10 annotation types, edit/delete, undo/redo, hand pan, zoom alignment, both pages, backend and browser restart, 64 layouts, two unchanged PDFs');
  }finally{
    await browser?.close();await backend?.close();
    assert.ok(isFixture(scope));await rm(scope,{recursive:true,force:true,maxRetries:2});
  }
}
(process.argv.includes('--annotation-fixture')?serve():run()).catch(e=>{console.error(e);process.exitCode=1;});
