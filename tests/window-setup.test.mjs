import {test} from 'node:test'
import assert from 'node:assert/strict'
import {windowSetup} from '../src/window-setup.js'
import {realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'

const original={state:'original',desktop:'D:\\Original',archiveHash:'123',message:'OK'}
test('unsupported hosts cannot create or change an installation',async()=>{
 let invoked=false
 const setup=windowSetup({state:'unsupported',invoke(){invoked=true}})
 assert.equal(setup.snapshot().state,'unsupported')
 for(const op of ['choose','create','source-choose','install','restore'])
   await assert.rejects(setup.command({op,confirmed:true}))
 assert.equal(invoked,false)
})
for(const state of ['available','active']){
 test(state+' supports confirmed setup from the original, keeping the running client untouched',async()=>{
  let finish
  const jobs=[]
  const setup=windowSetup({state,discover:async()=>original,choose:async()=>tmpdir(),
    invoke:(...args)=>{jobs.push(args);return new Promise(resolve=>finish=resolve)}})
  const before=setup.snapshot()
  const probe=await setup.command({op:'inspect'})
  assert.equal(probe.desktop,original.desktop)
  const chosen=await setup.command({op:'choose'})
  assert.equal(chosen.parent,realpathSync(tmpdir()))
  const request={op:'create',confirmed:true,shortcut:false,selectionId:chosen.selectionId}
  await assert.rejects(setup.command({...request,confirmed:false}))
  await assert.rejects(setup.command({...request,source:'untrusted'}))
  await assert.rejects(setup.command({...request,selectionId:probe.selectionId}))
  await setup.command(request)
  assert.equal(setup.snapshot().state,'running')
  await assert.rejects(setup.command({op:'choose'}))
  assert.deepEqual(jobs,[['create',chosen.parent,original.desktop]])
  finish({state:'ready',path:'new.exe'})
  await new Promise(r=>setImmediate(r))
  assert.equal(setup.snapshot().path,'new.exe')
  assert.equal(setup.snapshot().currentPath,before.currentPath)
  assert.equal((await setup.command({op:'reset'})).state,state)
  assert.equal(jobs.length,1)
 })
}
test('a missing original can be selected by native picker, cancel retains it',async()=>{
 let value='',seen=[],picked=0
 const setup=windowSetup({state:'active',discover:async dir=>{
   seen.push(dir)
   return dir?original:{state:'missing'}
 },chooseClient:async()=>++picked===1?original.desktop:value})
 assert.equal((await setup.command({op:'inspect'})).state,'missing')
 await assert.rejects(setup.command({op:'source-choose',directory:'user path'}))
 const selected=await setup.command({op:'source-choose'})
 assert.equal(selected.state,'original')
 assert.equal((await setup.command({op:'source-choose'})).cancelled,true)
 assert.equal((await setup.command({op:'inspect'})).desktop,original.desktop)
 assert.deepEqual(seen,['',original.desktop,original.desktop])
})
test('repair launch requires the reviewed installation and the correct mode',async()=>{
 let info=original
 const calls=[]
 const setup=windowSetup({state:'active',discover:async()=>info,open:async(...args)=>calls.push(args)})
 const {selectionId}=await setup.command({op:'inspect'})
 await assert.rejects(setup.command({op:'install',selectionId}))
 await assert.rejects(setup.command({op:'restore',confirmed:true,selectionId}))
 assert.equal(calls.length,0)
 await setup.command({op:'install',confirmed:true,selectionId})
 assert.deepEqual(calls,[['install',original.desktop]])
 info={...original,desktop:'D:\\Changed'}
 await assert.rejects(setup.command({op:'install',confirmed:true,selectionId}))
 assert.equal(calls.length,1)
})
test('failed helper is retryable and no private exception is exposed',async()=>{
 const setup=windowSetup({state:'available',discover:async()=>original,invoke:async()=>{throw Error('private details')}})
 const {selectionId}=await setup.command({op:'inspect'})
 await setup.command({op:'create',confirmed:true,selectionId})
 await new Promise(r=>setImmediate(r))
 assert.equal(setup.snapshot().state,'failed')
 assert.ok(!JSON.stringify(setup.snapshot()).includes('private'))
 assert.equal((await setup.command({op:'create',confirmed:true,selectionId})).state,'running')
})

test('a matching later host only offers a side copy and rechecks its identity',async()=>{
 let info={...original,state:'compatible'},calls=0
 const setup=windowSetup({state:'available',discover:async()=>info,
   invoke:async()=>{calls++;return {state:'ready'}},open:async()=>assert.fail('no original changes')})
 const {selectionId}=await setup.command({op:'inspect'})
 const opts={confirmed:true,selectionId}
 await assert.rejects(setup.command({op:'install',...opts}))
 await assert.rejects(setup.command({op:'restore',...opts}))
 info={...info,archiveHash:'456'}
 await assert.rejects(setup.command({op:'create',...opts}))
 assert.equal(calls,0)
 const result=await setup.command({op:'inspect'})
 await setup.command({op:'create',confirmed:true,selectionId:result.selectionId})
 assert.equal(calls,1)
})
