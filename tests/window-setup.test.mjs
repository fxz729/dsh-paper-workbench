import {test} from 'node:test'
import assert from 'node:assert/strict'
import {windowSetup} from '../src/window-setup.js'

test('no desktop or an active companion cannot build a copy',async()=>{
 let called=false
 for(const state of ['unsupported','active']){
   const setup=windowSetup({state,invoke(){called=true}})
   assert.equal(setup.snapshot().state,state)
   assert.throws(()=>setup.start({confirmed:true}))
 }
 assert.equal(called,false)
})
test('only a confirmed request can start, no paths accepted, polling is side-effect free',async()=>{
 let finish
 const jobs=[]
 const setup=windowSetup({state:'available',invoke:mode=>{jobs.push(mode);return new Promise(resolve=>finish=resolve)}})
 assert.throws(()=>setup.start({}))
 assert.throws(()=>setup.start({confirmed:true,source:'x'}))
 setup.start({confirmed:true,shortcut:false})
 setup.start({confirmed:true,shortcut:true})
 assert.equal(setup.snapshot().state,'running')
 assert.deepEqual(jobs,['create'])
 finish({state:'ready',path:'sample'})
 await new Promise(r=>setImmediate(r))
 assert.equal(setup.snapshot().path,'sample')
 setup.start({confirmed:true,shortcut:false})
 assert.equal(jobs.length,1)
})
test('failed helper reports an actionable, retryable result',async()=>{
 const setup=windowSetup({state:'available',invoke:async()=>{throw Error('unexpected private details')}})
 setup.start({confirmed:true})
 await new Promise(r=>setImmediate(r))
 assert.equal(setup.snapshot().state,'failed')
 assert.ok(!JSON.stringify(setup.snapshot()).includes('private'))
 setup.start({confirmed:true})
 assert.equal(setup.snapshot().state,'running')
})
