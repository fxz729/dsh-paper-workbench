import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {createPaperRuntime} from '../dist/library-runtime.js'
import {createLibraryObserver} from '../dist/library-observer.js'
import {writeTranslateConfig} from '../dist/translate-config.js'
import {readPaperMetadata} from '../dist/paper-metadata.js'
import {proposePaperName,enrichmentPreferences} from '../dist/paper-enrichment.js'
import {createDemoPdf} from '../examples/generate-demo.mjs'

const book={firstAuthor:'Chen',year:'2025',originalTitle:'Open data',hasMoreAuthors:false}
test('filename templates keep order, safe separators and explicit omission',()=>{
 assert.equal(proposePaperName(book,{preferences:{fields:['year','firstAuthor'],separator:'_'}}).name,'2025_Chen')
 assert.throws(()=>enrichmentPreferences({fields:[]}))
 assert.throws(()=>enrichmentPreferences({fields:['year','year']}))
 assert.throws(()=>enrichmentPreferences({separator:'/'}))
 assert.throws(()=>enrichmentPreferences({extras:['__proto__']}))
})
test('a library uses its own endpoint for new imports and explicit gap filling, including a protected manual summary',async t=>{
 const root=await mkdtemp(join(tmpdir(),'paper-options-'))
 const requests=[]
 const server=createServer(async(req,res)=>{
   let raw='';for await(const chunk of req)raw+=chunk
   const payload=JSON.parse(raw);requests.push(payload)
   res.setHeader('content-type','application/json')
   res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({summary:'Verified fixture summary',bibliography:book})}}]}))
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 const endpoint={baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'scoped-fixture',apiKey:'fake-test-only'}
 await writeTranslateConfig(endpoint,root)
 await mkdir(join(root,'Study'));await writeFile(join(root,'Study','First.pdf'),createDemoPdf({edition:'first'}))
 const runtime=createPaperRuntime(root,{translate:{...endpoint,model:'wrong-profile'}},{
   createLibraryObserver:options=>createLibraryObserver({...options,stableMs:0})
 })
 t.after(async()=>{await runtime.stop();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true})})
 await runtime.ready
 assert.equal((await runtime.endpointInfo()).model,'scoped-fixture')
 const options={revision:null,autoSummary:true,autoName:true,confirmCosts:true,preferences:{rename:false,format:'critique',length:'long',extras:['keywords','evidence'],fields:['year','originalTitle']}}
 await runtime.enrichment.setAutomation(options,runtime.createUiAuthorization('set-automation',options))
 const first=runtime.catalog.listPapers()[0].paperId
 await runtime.service.updateDetails({paperId:first,revision:null,summaryText:'Protected manual note'},'manual')
 const fill={paperId:first,operationId:randomUUID(),features:['summary','name'],confirmCosts:true}
 await assert.rejects(runtime.enrichment.fillMissing(fill,{}))
 const proof=runtime.createUiAuthorization('fill',fill)
 const j=await runtime.enrichment.fillMissing(fill,proof)
 assert.equal((await runtime.enrichment.fillMissing(fill,proof)).jobId,j.jobId)
 assert.equal(requests.length,1)
 assert.deepEqual(JSON.parse(requests[0].messages[1].content).features,['name'])
 const m=await readPaperMetadata(root,first)
 assert.equal(m.summary.text,'Protected manual note')
 assert.equal(m.bibliography.originalTitle,book.originalTitle)
 await writeFile(join(root,'Study','Second.pdf'),createDemoPdf({edition:'second'}))
 await runtime.discovery.scan();await runtime.discovery.scan()
 assert.equal(requests.length,2)
 assert.equal(requests[1].model,'scoped-fixture')
 assert.match(requests[1].messages[0].content,/800字.*核心证据.*关键词.*样本/)
 const second=runtime.catalog.listPapers().find(p=>p.name==='Second')
 const after=await readPaperMetadata(root,second.paperId)
 assert.equal(after.summary.text,'Verified fixture summary')
 assert.equal(after.bibliography.firstAuthor,'Chen')
 const next={...fill,paperId:second.paperId,operationId:randomUUID()}
 assert.equal((await runtime.enrichment.fillMissing(next,runtime.createUiAuthorization('fill',next))).status,'skipped')
 assert.equal(requests.length,2)
})
