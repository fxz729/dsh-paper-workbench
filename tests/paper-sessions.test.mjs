import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks,createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const {registerRoutes}=await import('../dist/host.js');
const {createPaperRuntime}=await import('../dist/library-runtime.js');
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'dpr-rightbar-ask-'));await mkdir(join(root,'Library'));await writeFile(join(root,'Library','Paper.pdf'),'%PDF-1.4\n'+'local fixture '.repeat(30));
 await writeFile(join(root,'Library','Second.pdf'),'%PDF-1.4\n'+'local fixture 2 '.repeat(40));
 const runtime=createPaperRuntime(root,{}, {createEnrichmentService:()=>({initialize:async()=>{},stop:async()=>{},admitNew:async()=>{},getAutomation:async()=>({epoch:0,autoSummary:false,autoName:false}),jobs:async()=>[]})});await runtime.ready;
 const paper=runtime.catalog.listPapers()[0],rows=[{sessionId:'ordinary-chat',running:false},{sessionId:'other-chat',running:false},{sessionId:'dpr-v2-'+paper.paperId+'-1',running:false}],prompts=[],creates=[];
 let handler,dispose;
 registerRoutes({webServer:{register:r=>{handler=r.handler;return()=>{};}},connection:{requestRejection:()=>undefined},sessionController:{list:async()=>({items:rows}),create:async s=>{creates.push(s);rows.push({...s,blank:true,running:false});return s;},prompt:async input=>{prompts.push(input);}},workspaceController:{create:async()=>({workspace:{workspaceId:'fixture'}})},workspaceRegistry:{archivedSessionIds:[],archiveSession:async()=>{}},effect:fn=>{dispose=fn();}},{dataDir:root,translate:{}},{runtime});
 const server=http.createServer((req,res)=>handler(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 t.after(async()=>{await dispose();await runtime.stop();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});});
 const request=async(path,body,headers={})=>{const r=await fetch(origin+'/paper-reader'+path,{method:body?'POST':'GET',headers:{origin,...(body?{'content-type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,headers:r.headers,value:r.headers.get('content-type')?.includes('application/json')?await r.json():await r.text()};};
 const capability=async()=>{const r=await request('/?dock=1&paperId='+paper.paperId+'&workspaceSessionId=ordinary-chat');assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');const token=r.value.match(/<meta name="dpr-ui-csrf" content="([0-9a-f-]{36})">/)?.[1];assert.ok(token,'dock reader must receive its private page capability');return token;};
 return{runtime,root,paper,rows,prompts,creates,request,capability};
}
test('same topic, two papers, two different histories with locally captured prompts',async t=>{
 const f=await fixture(t),[a,b]=f.runtime.catalog.listPapers()
 const ask=(paper,sessionId,n=1)=>f.request('/api/ask',{paperId:paper.paperId,sessionId,n,question:'本地检查',selectedText:'selected',page:2})
 const [sa,sb]=await Promise.all([a,b].map(p=>f.request('/api/sessions/open',{paperId:p.paperId})))
 assert.equal(sa.status,200);assert.equal(sb.status,200)
 assert.notEqual(sa.value.sessionId,sb.value.sessionId)
 assert.equal((await ask(b,sa.value.sessionId)).status,409)
 assert.equal((await ask(a,sb.value.sessionId)).status,409)
 assert.equal((await ask(a,sa.value.sessionId,2)).status,409)
 assert.equal(f.prompts.length,0)
 assert.equal((await ask(a,sa.value.sessionId)).status,200)
 assert.equal((await ask(b,sb.value.sessionId)).status,200)
 assert.deepEqual(f.prompts.map(x=>x.sessionId),[sa.value.sessionId,sb.value.sessionId])
 assert.ok(f.prompts[0].content[0].text.includes(a.paperId))
 assert.ok(f.prompts[1].content[0].text.includes(b.paperId))
 assert.ok(!f.prompts[1].content[0].text.includes(a.paperId))
 const listed=await f.request('/api/sessions?paperId='+a.paperId)
 assert.deepEqual(listed.value.sessions.map(s=>s.sessionId),[sa.value.sessionId])
 const renamed=await f.request('/api/library/rename-paper',{paperId:a.paperId,topic:a.topic,name:a.name,newName:'renamed'})
 assert.equal(renamed.status,200)
 const after=await f.request('/api/sessions/open',{paperId:a.paperId})
 assert.equal(after.value.sessionId,sa.value.sessionId)
})
test('archived selected session must not silently redirect or send',async t=>{
 const f=await fixture(t),sessionId=f.rows[2].sessionId
 f.rows[2].archived=true
 assert.equal((await f.request('/api/ask',{paperId:f.paper.paperId,sessionId,n:1,question:'noop'})).status,409)
 assert.equal(f.prompts.length,0)
})
test('concurrent double-open shares a new blank, no duplicate creation',async t=>{
 const f=await fixture(t)
 const b=f.runtime.catalog.listPapers()[1]
 const output=await Promise.all(Array.from({length:7},()=>f.request('/api/sessions/open',{paperId:b.paperId})))
 assert.equal(new Set(output.map(s=>s.value.sessionId)).size,1)
 assert.ok(output.every(s=>s.status===200))
 assert.equal(f.creates.length,1)
})
test('restores different drafts instead of archiving on history read',async t=>{
 const f=await fixture(t)
 f.rows[2].blank=true
 f.rows.push({sessionId:'dpr-v2-'+f.paper.paperId+'-2',blank:true,running:false})
 const result=await f.request('/api/sessions/open',{paperId:f.paper.paperId})
 assert.equal(result.value.sessions.length,2)
 assert.equal(result.value.n,2)
 assert.equal(f.creates.length,0)
})
test('storage summary uses indexed papers rather than hidden working copies',async t=>{
 const f=await fixture(t)
 await mkdir(join(f.root,'.pdf2zh-tmp'));await writeFile(join(f.root,'.pdf2zh-tmp','Working.pdf'),'temp')
 const response=await f.request('/api/data-directory')
 assert.equal(response.status,200)
 assert.equal(response.value.counts.literature,2)
 assert.equal(response.value.counts.collections,1)
 assert.equal(response.value.directory.status,'ok')
})
import {classifySourceSamples} from '../dist/paper-health.js'
test('sampled text identifies Chinese papers even when cover and references are English',()=>{
 const en='The evidence in this article is based on research with a new method and the lessons of the past. '.repeat(30)
 const zh='文献检索的使用方法包括索引和比较等多种方式。'.repeat(12)
 assert.equal(classifySourceSamples([en,zh,zh,en]),'chinese')
 assert.equal(classifySourceSamples([zh]),'chinese')
 assert.equal(classifySourceSamples([en,en]),'english')
 assert.equal(classifySourceSamples(['','','']),'unknown')
 assert.equal(classifySourceSamples(['方法','2.12%']),'unknown')
 assert.notEqual(classifySourceSamples(['近年の研究では次のことが分かっている。'.repeat(100)]),'chinese')
})
test('reader never chooses a main workspace for paper selection and rejects mismatched identity',async()=>{
 const {readFile}=await import('node:fs/promises')
 const vm=await import('node:vm')
 const s=await readFile(new URL('../reader/index.html',import.meta.url),'utf8')
 const ref={paperId:'11111111-1111-4111-8111-111111111111'},frameElement={dataset:{}}
 const c={window:{frameElement},readerDock:true,workspaceSessionId:'ordinary-workspace',localStorage:{getItem:()=>null},document:{querySelector:()=>null}}
 vm.runInNewContext(s.slice(s.indexOf('function readerAskContext'),s.indexOf('function rememberReader')),c)
 assert.equal(Object.keys(c.readerAskContext(ref).body).length,0)
 frameElement.dataset.dprSession='pending';assert.throws(()=>c.readerAskContext(ref))
 frameElement.dataset.dprSession=JSON.stringify({paperId:'other',sessionId:'dpr-other',n:1});assert.throws(()=>c.readerAskContext(ref))
 frameElement.dataset.dprSession=JSON.stringify({...ref,sessionId:'dpr-v2-'+ref.paperId+'-2',n:2})
 const target=c.readerAskContext(ref).body
 assert.equal(target.n,2);assert.equal(target.sessionId,'dpr-v2-'+ref.paperId+'-2')
 assert.equal(target.workspaceSessionId,undefined)
})
