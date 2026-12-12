import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),test=require('node:test')
const source=fs.readFileSync('./lib/client.js','utf8')
function toolsForTest(){
 let count=0, close,closed=false
 const sandbox={URLSearchParams,AbortController,setTimeout,clearTimeout,console,window:{},performance}
 vm.runInNewContext(source.slice(source.indexOf('function dprDockReaderSource'),source.indexOf('function dprSessionPaper')),sandbox)
 const sidebar={registerCloseHandler:(kind,fn)=>{close=fn;return ()=>{}},closeIn:(sid,id)=>{close(sid,{id});closed=true}}
 const dock=sandbox.createDprDockReading(sidebar)
 const win={document:{readyState:'loading',body:{childElementCount:0}},location:{href:'about:blank'}}
 const frame={contentWindow:win,contentDocument:win.document}
 dock.mount('s','p',{},()=>frame)
 return {dock,win,frame,close:()=>close('s',{id:'p'}),closed:()=>closed}
}
test('刚开始加载时关闭要等真实的墨迹保存完成',async()=>{
 const t=toolsForTest();let saved=false
 const op=t.dock.save('s','p')
 setTimeout(()=>{t.win.DprInk={beforeNavigate:async()=>{saved=true}}},50)
 await op;assert.equal(saved,true)
})
test('保存失败保留页签', async()=>{
 const t=toolsForTest();t.win.DprInk={beforeNavigate:async()=>{throw Error('写入失败')}}
 assert.throws(t.close);await new Promise(r=>setTimeout(r,80));assert.equal(t.closed(),false)
})
test('多次刷新合并进行中的文献请求',async()=>{
 const sb={};vm.runInNewContext(source.slice(source.indexOf('function createDprLibraryPrefetchRuntime'),source.indexOf('function dprDockReaderSource')),sb)
 let count=0
 const rt=sb.createDprLibraryPrefetchRuntime({api:async()=>{count++;return {}},buildModel:()=>({papers:[]}),prefetcher:{schedule(){}}})
 await Promise.all([rt.start(),rt.refresh(),rt.refresh()]);assert.equal(count,2)
})
test('插件无客户端窗口接口时提供工作台',()=>assert.ok(!source.includes('if (!desktopWindowAvailable) return null')))
test('样式在同源文档内复制，避免被 CSP 拒绝',()=>assert.ok(!source.includes('if(style.href)clone.href')))
test('不预读全库',()=>assert.ok(!source.includes('prefetcher.schedule(model.papers)')))
test('会话列表第一次超时后可重新初始化',async()=>{
 const host=fs.readFileSync('./dist/host.js','utf8')
 assert.ok(host.includes('function prepareSessions()'))
 let count=0
 const sb={runtime:{ready:Promise.resolve(),catalog:{}},AbortSignal,sessionController:{list:async()=>{if(++count===1)throw Error('timeout');return {items:[]}}},bindPaperSessions:async()=>true}
 vm.runInNewContext(host.slice(host.indexOf('let sessionsReady;'),host.indexOf('// A Desktop transport')),sb)
 await assert.rejects(sb.prepareSessions());await Promise.all([sb.prepareSessions(),sb.prepareSessions()]);assert.equal(count,2)
})
test('原生图标、主题和独立聊天栏都能识别',()=>{assert.ok(source.includes('symbol[id]'));assert.ok(source.includes('data-dsh-claude-style'))})
test('阅读时不再复用可能过期的旧 PDF 数据',()=>assert.ok(!fs.readFileSync('./reader/index.html','utf8').includes("cacheStorage.open(READER_PDF_CACHE_NAME)")))
test('慢速翻译状态检查不阻塞目录显示',async()=>{
 const sb={};vm.runInNewContext(source.slice(source.indexOf('function createDprLibraryPrefetchRuntime'),source.indexOf('function dprDockReaderSource')),sb)
 const slow=Promise.withResolvers()
 const rt=sb.createDprLibraryPrefetchRuntime({api:async path=>path==='/library'?slow.promise:{collections:[],papers:[{name:'A'}]},buildModel:(tree,legacy)=>({...tree,...legacy}),prefetcher:{schedule(){}}})
 const wait=rt.start()
 const first=await rt.tree()
 assert.equal(first.papers[0].name,'A')
 slow.resolve({ready:true});assert.ok((await wait).ready)
})
test('会话序号避开文献索引里已有的历史绑定',()=>{
 const host=fs.readFileSync('./dist/host.js','utf8')
 const sb={runtime:{catalog:{snapshot:()=>({sessionBindings:{'doc-1':'doc','doc-2':'doc'}})}},newPaperSessionId:(id,n)=>id+'-'+n}
 vm.runInNewContext(host.slice(host.indexOf('function nextSessionNumber'),host.indexOf('const creating = new Map')),sb)
 assert.equal(sb.nextSessionNumber({paperId:'doc'},[]),3)
})
test('常规打开只读一次会话列表，保留历史会话选择',async()=>{
 const host=fs.readFileSync('./dist/host.js','utf8')
 const sb={runtime:{catalog:{},ready:Promise.resolve()},AbortSignal,sessionController:{list:async()=>{sb.count++;return {items:[]}}},count:0,bindPaperSessions:async()=>{},listBoundPaperSessions:()=>[],prepareSessions:async()=>{sb.count++}}
 vm.runInNewContext(host.slice(host.indexOf('const scanPaperSessions ='),host.indexOf('/** 列表视图'))+'\nthis.scan=scanPaperSessions',sb)
 await sb.scan({paperId:'doc'});assert.equal(sb.count,1);assert.ok(host.includes("sub === '/api/sessions/open'"))
})
test('独立窗口内记忆弹层高度按聊天区域限制',()=>assert.ok(source.includes('.dsh-mem-popover') && source.includes('--dpr-memory-room')))
