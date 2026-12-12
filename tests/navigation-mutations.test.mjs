import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
const source=fs.readFileSync(new URL('../reader/vendor/annotation-guard.js',import.meta.url),'utf8')
test('readers hold annotation edits during navigation, mutations and re-registration',async()=>{
 const window={DprNativeAnnotationBusy:()=>false}
 vm.runInNewContext(source,{window,document:{dispatchEvent(){}},Event,setTimeout})
 const a=window.DprInk
 assert.equal(a.remoteUpdateBlocked(),false)
 await a.beforeNavigate()
 assert.equal(a.remoteUpdateBlocked(),true)
 a.didNavigate()
 await a.prepareMutation('a');await a.prepareMutation('b')
 a.resumeMutation('a');assert.equal(a.remoteUpdateBlocked(),true)
 a.suspendSync();a.resumeMutation('b')
 assert.equal(a.remoteUpdateBlocked(),true)
 await a.rejoinSync();a.resumeSync();assert.equal(a.remoteUpdateBlocked(),false)
 window.DprNativeAnnotationBusy=()=>true
 await assert.rejects(a.beforeNavigate(),/批注尚未保存/)
 await assert.rejects(a.prepareMutation('c'),/批注尚未保存/)
 assert.equal(a.remoteUpdateBlocked(),false)
})
