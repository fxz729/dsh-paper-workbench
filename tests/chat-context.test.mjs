import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installChatContext, selectPresentation, selectMessages, normalizeChatPolicy } from '../src/chat-context.js'

const id='dpr-v2-11917a15-ecbf-4938-a5de-e8853374bcb4-2'
const names=['search_paper','read','edit','skill','mcp_example']
const paper={mode:'paper'}
test('精读保留宿主权限约束并隔离技能、插件、AGENTS，用户原文保持不变',()=>{
 const original={sections:['harness:identity','plan:policy','tool:pwsh','memory'].map(name=>({name,text:'abc'})),contexts:['working-directory:current','sandbox:policy','approval:policy','app:web-surface'].map(name=>({name}))}
 const shown=selectPresentation(original,paper)
 assert.ok(shown.sections.find(s=>s.name==='plan:policy'&&s.text==='abc'))
 assert.ok(!shown.sections.some(s=>s.name==='memory'&&s.text))
 assert.deepEqual(shown.contexts.map(x=>x.name),['working-directory:current','sandbox:policy','approval:policy'])
 assert.equal(original.sections[3].text,'abc')
 const data={kind:'enter',messages:['user','agent-instructions','skill-catalog','plugin:memory','runtime-context','tool-result','file-reference'].map(kind=>({source:{kind}}))}
 assert.deepEqual(selectMessages(data,paper).messages.map(m=>m.source.kind),['user','runtime-context','tool-result','file-reference'])
 assert.equal(selectMessages(data,{mode:'workflow'}),data)
 assert.equal(selectPresentation(original,{mode:'workflow'}),original)
 const custom=normalizeChatPolicy({mode:'custom',agents:true,recall:true,prompt:'{{no_variable}}'})
 assert.deepEqual(selectMessages(data,custom).messages.map(m=>m.source.kind),['user','agent-instructions','plugin:memory','runtime-context','tool-result','file-reference'])
 assert.ok(selectPresentation(original,custom).sections.some(s=>s.text.includes('{{no_variable}}')&&s.interpolate===false))
 assert.throws(()=>normalizeChatPolicy({mode:'custom',tools:['run_code']}))
})
test('工作台默认只影响新会话。热切换后重启沿用，普通工作区、其他文献完全不变',()=>{
 const home=mkdtempSync(join(tmpdir(),'dpr-context-')), hooks={}
 const ctx={tools:{restrict(){throw Error('never mask global tools')}},on(name,fn){hooks[name]=fn},effect(){}}
 const chat=installChatContext(ctx,home)
 assert.equal(chat.current(id).mode,'workflow')
 chat.seed(id)
 const masks=new Set()
 const tools={getAll:()=>names.map(name=>({name})),restrict({allow}){masks.add(allow);return ()=>masks.delete(allow)}}
 const agent={session:{id},ctx:{tools}}
 hooks['agent/created']({agent:{...agent,session:{id:'main'}}})
 assert.equal(masks.size,0)
 hooks['agent/created']({agent})
 assert.deepEqual([...masks],[['search_paper']])
 chat.save('',{mode:'quote'})
 assert.equal(chat.current(id).mode,'paper')
 chat.save(id,{mode:'custom',tools:['skill','read','gone'],skills:true})
 assert.deepEqual([...masks].flat().sort(),['read','skill'])
 assert.equal(installChatContext(ctx,home).current(id).skills,true)
 chat.save(id,{mode:'workflow'})
 assert.equal(masks.size,0)
 const next=id.slice(0,-1)+'3'
 chat.seed(next)
 assert.equal(chat.current(next).mode,'quote')
 assert.throws(()=>chat.save('main',paper))
})

test('记忆召回与工作流解耦。读取偏好不改变问答或影响宿主记录',()=>{
 const data={kind:'enter',messages:['user','agent-instructions','skill-catalog','plugin:memory','latest-reminder','time-context'].map(kind=>({source:{kind}}))}
 const view={sections:[],contexts:[{name:'memory:profile'},{name:'approval:policy'}]}
 for(const mode of ['custom','paper','quote']){
    for(const recall of [true,false]){
       const policy=normalizeChatPolicy({mode,recall})
       assert.deepEqual(selectMessages(data,policy).messages.map(m=>m.source.kind),recall?['user','plugin:memory']:['user'])
       assert.equal(selectPresentation(view,policy).contexts.some(s=>s.name==='memory:profile'),recall)
    }
 }
 assert.equal(data.messages.length,6)
})
test('隔离文件异常时不会给文献会话自动恢复全量权限',()=>{
 const home=mkdtempSync(join(tmpdir(),'dpr-damaged-'))
 mkdirSync(join(home,'.dsh-paper-reader'))
 writeFileSync(join(home,'.dsh-paper-reader','chat-context.json'),'{')
 const chat=installChatContext({tools:{restrict(){}},on(){},effect(){}},home)
 assert.equal(chat.describe(id).damaged,true)
 assert.equal(chat.current(id).mode,'quote')
 assert.throws(()=>chat.save(id,{mode:'workflow'}))
})
