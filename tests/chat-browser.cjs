'use strict'
const {chromium}=require('playwright'),{start}=require('./demo-fixture.cjs')
const {existsSync}=require('node:fs'),assert=require('node:assert/strict')
;(async()=>{
 const f=await start({chat:true})
 let browser
 try{
   const endpoint=f.origin+'/paper-reader/api/',errors=[]
   const create=async()=> (await fetch(endpoint+'sessions/open',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({paperId:f.paperId,newConversation:true})})).json()
   const {sessionId,contextMode}=await create()
   assert.equal(contextMode,'paper')
   const url=f.origin+'/paper-reader/batch?'+new URLSearchParams({settings:'context',chatSession:sessionId,paperId:f.paperId})
   const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync)
   browser=await chromium.launch({headless:true,executablePath})
   const page=await browser.newPage({viewport:{width:1140,height:730}})
   page.setDefaultTimeout(5000)
   page.on('pageerror',e=>errors.push(e.message))
   const get=path=>page.locator(path)
   const pick=label=>page.getByRole('button',{name:label,exact:true}).click()
   const assertChecked=async mode=>{await get('[data-context-choice='+mode+'][aria-pressed=true]').waitFor()}
   const write=[]
   let memory={mode:'work',sessionId,recall:null,recallResolved:true,extractResolved:true,excluded:false}
   await page.route('**/dsh-memory/rpc/*',route=>{
      const method=route.request().url().split('/').at(-1),body=route.request().postDataJSON()
      assert.equal(body.sessionId,sessionId)
      if(method==='session-mode-set'){
         write.push(body)
         memory={...memory,recall:body.recall,recallResolved:body.recall!==false}
      }
      return route.fulfill({json:{ok:true,value:method==='session-stats'?{sessionId,supported:true,distill:{pendingSlice:2,threshold:12,producedRecords:1}}:memory}})
   })
   await page.goto(url);await assertChecked('paper')
   const guide=async()=>{
      const entry=get('#prime-guide')
      assert.equal(await entry.isVisible(),false)
      await pick('下载与安装')
      assert.equal(await entry.isVisible(),true)
      assert.match(await entry.innerText(),/0.3.*不兼容|不支持 DSH 0.3/)
      assert.equal(await entry.locator('a').count(),2)
      for(const a of await entry.locator('a').all()){
        assert.ok(['https://github.com/drscrewdriver/dsh-prime-memory/blob/main/INSTALL.md','https://www.npmjs.com/package/dsh-prime-memory'].includes(await a.getAttribute('href')))
        assert.match(await a.getAttribute('rel'),/noreferrer/)
      }
      await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.copied=t}}}))
      await pick('复制包名')
      assert.equal(await page.evaluate(()=>window.copied),'dsh-prime-memory')
      await pick('收起安装说明')
   }
   await guide()
   await get('.ctx-memory').filter({hasText:'已提炼 1 条'}).waitFor()
   await pick('将记忆插件设为只写');await get('#decline').click()
   assert.equal(write.length,0)
   await pick('将记忆插件设为只写');await get('#agree').click()
   await get('.ctx-memory').filter({hasText:'插件未启用召回'}).waitFor()
   assert.deepEqual(write,[{sessionId,mode:'work',recall:false}])
   await pick('恢复插件全局召回设置');await get('#agree').click()
   await get('.ctx-memory').filter({hasText:'插件允许召回'}).waitFor()
   assert.equal(write[1].recall,null)
   await get('[data-context-choice=custom]').click()
   await get('.ctx-memory input').check()
   await get('[data-ctx-key=read] input').check()
   await get('#context-panel textarea').fill('阅读提示')
   await pick('应用到本会话')
   await get('.ctx-save').filter({hasText:'已保存'}).waitFor()
   memory.excluded=true
   await page.reload()
   await assertChecked('custom')
   assert.equal(await get('#context-panel textarea').inputValue(),'阅读提示')
   assert.ok(await get('.ctx-memory input').isChecked())
   await get('.ctx-memory').filter({hasText:'已被记忆插件排除'}).waitFor()
   assert.equal(await get('.ctx-memory > .ctx-actions button').count(),1)
   await pick('新会话默认')
   await assertChecked('paper')
   await guide()
   assert.equal(write.length,2)
   await get('[data-context-choice=quote]').click()
   await pick('保存新会话默认设置')
   await get('.ctx-save').filter({hasText:'已保存'}).waitFor()
   const second=await create()
   assert.equal(second.contextMode,'quote')
   assert.notEqual(second.sessionId,sessionId)
   assert.equal((await create()).sessionId,second.sessionId)
   await pick('当前会话')
   await assertChecked('custom')
   await pick('下载与安装')
   for(const width of [360,595,830,1150]){
     await page.setViewportSize({width,height:730})
     assert.ok(await get('#context-panel').evaluate(p=>p.scrollWidth<=p.clientWidth+1),'overflow '+width)
   }
   assert.equal((await fetch(endpoint+'chat-context',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,403)
   assert.equal((await fetch(endpoint+'chat-context?sessionId='+sessionId+'&paperId=fake')).status,409)
   await page.unroute('**/dsh-memory/rpc/*')
   await page.route('**/dsh-memory/rpc/*',route=>route.fulfill({status:404,body:'not installed'}))
   await page.reload()
   await get('.ctx-memory').filter({hasText:'未连接兼容的 Prime Memory'}).waitFor()
   await guide()
   await assertChecked('custom')
   assert.deepEqual(errors,[]);assert.equal(f.paid.length,0)
   console.log('CHAT_CONTEXT_OK real policy persistence and host. Simulated memory RPC and session scope.')
 }finally{await browser?.close();await f.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1})
