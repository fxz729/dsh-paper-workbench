'use strict'
// Exercise the real workbench page with an in-memory substitute for every
// native action. No process, picker, installation, file, or shortcut is touched.
const assert=require('node:assert/strict')
const {existsSync}=require('node:fs')
const {join}=require('node:path')
const {chromium}=require('playwright')
const {start}=require('./demo-fixture.cjs')

const api='/paper-reader/api/window-setup'
const base='D:\\Applications',activeExe='D:\\Apps\\DSH Paper Window\\DeepSeek Harness.exe'
const first='E:\\演示路径\\工作台 A',second='F:\\文献资料\\工作台 B'
const desktop='D:\\Apps\\DeepSeek Harness'
const executable=dir=>dir+'\\DSH Paper Window\\DeepSeek Harness.exe'
function simulator({active=false,source='original',failOnce=false,unsupported=false}={}){
  const calls=[],polls=[],picks=[],sources=[]
  let parent=base,selection=1,original=desktop,shortcut=true,manual=false
  let state=active?'active':'available',round=0
  const report=()=>({
    state:source,selectionId:String(selection),source:manual?'manual':'auto',desktop:source==='missing'?'':original,
    message:({original:'当前为原版',installed:'已就地启用',missing:'未找到可用原版'})[source],
    ...(source==='installed'?{backupPath:original+'\\app.asar.bak',restoreCmd:original+'\\restore.cmd'}:{})
  })
  const snapshot=()=>({
    state,parent,custom:parent!==base,active,selectionId:String(selection),
    currentPath:active?activeExe:desktop+'\\DeepSeek Harness.exe',
    ...(active?{path:activeExe}:{}),
    ...(state==='ready'?{path:executable(parent),shortcut,version:'0.3.0-rc.1'}:{}),
    ...(state==='failed'?{message:'模拟校验失败，请重新尝试'}:{})
  })
  function respond(req){
    if(req.method()==='GET'){
      if(unsupported){polls.push('unsupported');return {state:'unsupported',active:false}}
      if(state==='running'&&++round>=2){
        state=failOnce?'failed':'ready'
        failOnce=false
      }
      polls.push(state)
      return snapshot()
    }
    assert.equal(req.method(),'POST')
    assert.ok(req.headers()['x-dpr-ui-csrf'],'missing request capability')
    const body=req.postDataJSON(),op=body.op
    calls.push(body)
    // A path belongs to the chooser on the host, never to the renderer.
    assert.ok(!Object.hasOwn(body,'parent')&&!Object.hasOwn(body,'path')&&!Object.hasOwn(body,'desktop'))
    switch(op){
      case 'inspect':return report()
      case 'auto':
        original=desktop;manual=false;source='original';selection++;state=active?'active':'available';return report()
      case 'source-choose':{
        assert.ok(sources.length,'unexpected native source picker')
        const next=sources.shift()
        if(!next)return {cancelled:true}
        original=next;selection++;source='original';manual=true;state=active?'active':'available';return report()
      }
      case 'choose':
      case 'reset':{
        assert.notEqual(state,'running')
        if(op==='choose')assert.ok(picks.length,'unexpected destination picker')
        const next=op==='choose'?picks.shift():base
        if(!next)return snapshot()
        parent=next;selection++;state=active?'active':'available'
        return snapshot()
      }
      case 'create':
        assert.equal(source,'original')
        assert.notEqual(state,'running')
        assert.equal(typeof body.shortcut,'boolean')
        assert.equal(body.confirmed,true)
        assert.equal(body.selectionId,String(selection))
        shortcut=body.shortcut;state='running';round=0
        return snapshot()
      case 'install':
      case 'restore':
        assert.equal(body.confirmed,true)
        assert.equal(body.selectionId,String(selection))
        assert.equal(source,op==='install'?'original':'installed')
        return {opened:true}
      case 'current-folder':
        assert.ok(active);return snapshot()
      case 'folder':
        assert.equal(state,'ready');return snapshot()
      default:throw Error('unexpected native action '+op)
    }
  }
  return {calls,polls,picks,sources,respond,actions:op=>calls.filter(row=>row.op===op),
    setSource(value){source=value;selection++},get parent(){return parent}}
}

async function run(){
  const fixture=await start(),errors=[],checks=[]
  let browser
  try{
    const executablePath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,process.env.PLAYWRIGHT_EXECUTABLE_PATH,
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p))
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})})
    async function scenario(name,opts,exercise){
      const sim=simulator(opts)
      const page=await browser.newPage({viewport:{width:1160,height:800},serviceWorkers:'block',reducedMotion:'reduce'})
      page.setDefaultTimeout(8500)
      page.on('pageerror',error=>errors.push(error.message))
      await page.addInitScript(()=>{
        // Never touch the real system clipboard.
        window.testCopies=[]
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.testCopies.push(value)}}})
      })
      await page.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url())
        if(url.origin!==fixture.origin){
          if(['blob:','data:'].includes(url.protocol))return route.continue()
          errors.push('unexpected external request');return route.abort()
        }
        if(url.pathname===api){
          try{return await route.fulfill({json:sim.respond(req),headers:{'cache-control':'no-store'}})}
          catch(error){errors.push(error.message);return route.fulfill({status:400,json:{error:'invalid simulator request'}})}
        }
        if(!['GET','HEAD'].includes(req.method())){errors.push('unexpected write '+url.pathname);return route.abort()}
        return route.continue()
      })
      const field=id=>page.locator('#w-'+id)
      const click=id=>field(id).click()
      const waitPath=(id,expected)=>page.waitForFunction(({id,expected})=>{
        const el=document.getElementById('w-'+id)
        return el&&(el.value??el.textContent).trim()===expected
      },{id,expected})
      const enabled=id=>page.locator('#w-'+id+':enabled').waitFor()
      async function confirm(id,accept){
        const count=sim.actions(id).length
        await click(id)
        await page.locator('#consent[open]').waitFor()
        assert.equal(sim.actions(id).length,count,'native action issued before confirmation')
        const prompt=await page.locator('#consent-copy').textContent()
        assert.ok(prompt.includes(await field('source').inputValue()))
        if(id==='create')assert.ok(prompt.includes(sim.parent))
        await page.locator(accept?'#agree':'#decline').click()
        await page.locator('#consent[open]').waitFor({state:'hidden'})
        if(!accept){await enabled(id);assert.equal(sim.actions(id).length,count,'decline issued native action')}
      }
      async function advanced(){
        const group=field('advanced')
        await group.waitFor()
        if(await group.evaluate(el=>el.tagName==='DETAILS'&&!el.open))await group.locator('summary').click()
      }
      async function fit(){
        for(const width of [360,720,1160]){
          await page.setViewportSize({width,height:715})
          const overflow=await field('setup').evaluate(el=>el.scrollWidth-el.clientWidth)
          assert.ok(overflow<3,name+' window panel overflows at '+width+'px by '+overflow+'px')
        }
      }
      try{
        await page.goto(fixture.origin+'/paper-reader/batch?settings=window&windowReady='+(opts.active?'1':'0'))
        await page.locator('[data-dpr-settings-tab=window][aria-pressed=true]').waitFor()
        await field('title').waitFor()
        if(!opts.unsupported)await waitPath('root',base)
        await exercise({page,sim,click,field,confirm,enabled,waitPath,advanced,fit})
        if(!opts.unsupported)assert.ok(sim.actions('inspect').length>=1,'source must be checked on mount')
        assert.deepEqual(errors,[])
        checks.push(name)
      }catch(error){
        console.error(name,{calls:sim.calls,polls:sim.polls,errors,status:await field('setup').innerText({timeout:800}).catch(()=>'')})
        throw error
      }finally{await page.close()}
    }
    await scenario('active companion: cancel, create elsewhere and choose another location',{active:true},async({page,sim,click,field,confirm,enabled,waitPath,fit})=>{
      await field('current').waitFor();await waitPath('current',activeExe)
      await waitPath('source',desktop+'\\DeepSeek Harness.exe');await enabled('create')
      assert.match(await field('title').textContent(),/已启用/)
      if(process.env.DPR_SHOTS){
        for(const [name,width] of [['setup-preview',1160],['setup-narrow',360]]){
          await page.setViewportSize({width,height:800})
          await page.mouse.move(1,1)
          await page.evaluate(async()=>{
            await document.fonts.ready
            document.querySelector('[data-dpr-settings-tab=window]').scrollIntoView({block:'nearest',inline:'center'})
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
          })
          await page.screenshot({path:join(process.env.DPR_SHOTS,name+'.png'),animations:'disabled'})
        }
        await page.setViewportSize({width:1160,height:800})
      }
      await click('current-copy');await click('current-folder');await enabled('choose')
      assert.equal(sim.actions('current-folder').length,1)
      sim.picks.push(null,first,second)
      await click('choose');await enabled('choose');await waitPath('root',base)
      await click('choose');await waitPath('root',first);await waitPath('current',activeExe)
      await field('link').uncheck()
      await confirm('create',false)
      await confirm('create',true)
      await waitPath('path',executable(first));await waitPath('current',activeExe)
      await click('copy');await click('folder');await enabled('choose')
      assert.equal(sim.actions('folder').length,1)
      assert.deepEqual(await page.evaluate(()=>window.testCopies),[activeExe,executable(first)])
      assert.equal(sim.actions('create')[0].shortcut,false)
      await click('choose');await waitPath('root',second)
      assert.equal(await field('path').isVisible(),false)
      assert.equal(await field('path').inputValue(),'')
      await field('link').check();await confirm('create',true)
      await waitPath('path',executable(second));await waitPath('current',activeExe)
      assert.deepEqual(sim.actions('create').map(x=>x.shortcut),[false,true])
      assert.equal(sim.polls.filter(x=>x==='ready').length,2)
      assert.equal(sim.actions('install').length+sim.actions('restore').length,0)
      await fit()
    })
    await scenario('destination retained when cancelling the source picker',{active:true},async({sim,click,field,confirm,enabled,waitPath})=>{
      sim.picks.push(first);sim.sources.push(null)
      await click('choose');await waitPath('root',first)
      await click('source-choose');await enabled('create')
      await waitPath('source',desktop+'\\DeepSeek Harness.exe')
      assert.equal(await field('root').inputValue(),first)
      await confirm('create',true);await waitPath('path',executable(first))
      assert.equal(sim.actions('create')[0].selectionId,'2')
    })
    await scenario('stock desktop: reset, poll failure, retry',{failOnce:true},async({sim,click,field,confirm,enabled,waitPath})=>{
      await enabled('create')
      if(await field('current').isVisible())await waitPath('current',desktop+'\\DeepSeek Harness.exe')
      sim.picks.push(first)
      await click('choose');await waitPath('root',first)
      await click('reset');await waitPath('root',base)
      await confirm('create',true)
      await field('status').filter({hasText:'模拟校验失败'}).waitFor()
      await enabled('create');await confirm('create',true)
      await waitPath('path',executable(base))
      assert.deepEqual(sim.actions('create').map(x=>x.shortcut),[true,true])
      assert.ok(sim.polls.includes('failed')&&sim.polls.includes('running')&&sim.polls.includes('ready'))
    })
    await scenario('missing original: picker cancellation and manual selection',{active:true,source:'missing'},async({sim,click,field,confirm,enabled,waitPath})=>{
      await field('setup').filter({hasText:'未找到可用原版'}).waitFor()
      assert.ok(!await field('create').isVisible()||await field('create').isDisabled())
      sim.sources.push(null,'D:\\Alternative\\DeepSeek Harness')
      await click('source-choose');await enabled('source-choose')
      assert.ok(!await field('create').isVisible()||await field('create').isDisabled())
      await click('source-choose');await enabled('create')
      await waitPath('source','D:\\Alternative\\DeepSeek Harness\\DeepSeek Harness.exe')
      await confirm('create',true);await waitPath('path',executable(base))
      assert.equal(sim.actions('create')[0].selectionId,'2')
      await click('auto');await waitPath('source',desktop+'\\DeepSeek Harness.exe')
      await enabled('create')
      assert.equal(await field('path').isVisible(),false)
    })
    await scenario('unsupported host does not offer maintenance',{unsupported:true},async({field,sim})=>{
      await field('title').filter({hasText:'专注'}).waitFor()
      for(const id of ['current','choose','source-choose','advanced','create','install','restore','path'])assert.ok(!await field(id).isVisible(),id)
      assert.deepEqual(sim.calls,[])
    })
    await scenario('maintenance: require separate explicit confirmation for install and restore',{},async({sim,click,field,confirm,advanced,enabled})=>{
      await advanced();await enabled('install')
      assert.ok(!await field('restore').isVisible())
      await confirm('install',false);await confirm('install',true)
      await enabled('inspect');sim.setSource('installed')
      await click('inspect');await enabled('restore')
      assert.ok(!await field('install').isVisible())
      await confirm('restore',false);await confirm('restore',true)
      await enabled('inspect')
      assert.equal(sim.actions('install').length,1);assert.equal(sim.actions('restore').length,1)
    })
    assert.deepEqual(errors,[])
    assert.equal(fixture.audit.filter(row=>row.path===api).length,0,'native endpoint must remain mocked')
    assert.deepEqual(fixture.blocked,[]);assert.deepEqual(fixture.paid,[]);assert.deepEqual(fixture.promptCalls,[])
    console.log('WINDOW_BROWSER_OK',JSON.stringify({checks,nativeActions:0,externalNetwork:0}))
  }finally{await browser?.close();await fixture.close()}
}
run().catch(error=>{console.error(error);process.exitCode=1})
