import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const html=readFileSync(new URL('../reader/index.html',import.meta.url),'utf8')
const editor=readFileSync(new URL('../reader/vendor/reader-ux.js',import.meta.url),'utf8')
test('native annotations load without a licensed canvas or a legacy ink writer',()=>{
 assert.ok(html.includes('/vendor/annotation-guard.js'))
 assert.doesNotMatch(html,/ink-overlay|tldraw/)
 assert.doesNotMatch(editor,/ink-license|dpr\.ink\.recovery|\/api\/ink\b/)
})
test('retired resources are excluded from the dependency graph',()=>{
 const lock=JSON.parse(readFileSync(new URL('../package-lock.json',import.meta.url),'utf8'))
 assert.ok(!Object.keys(lock.packages).some(name=>name.includes('tldraw')))
})
