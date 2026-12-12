// Per-paper context controls for DSH 0.3. Use the public Agent scope, before
// tool capture and log admission. Never rewrite stored messages or LLM requests.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parsePaperSessionId } from './session-bindings.js'
import { ManageError } from './library-manage.js'

const workflow = {mode:'workflow'}
const paper = {mode:'paper'}
const builtins = ['search_paper','list_papers','transcribe_pdf','study_progress','study_update','library_manage']
const optionalSource = kind => /^(?:plugin:|memory[:/-]|mcp[:/-]|time-context$|tmux-context$|latest-reminder$)/.test(kind)
const required = name => /(?:^|[:/-])(?:sandbox|permission[s]?|approval|security|safety|policy|guardrails|restrictions|plan|team)(?:$|[:/-])/.test(name) || name === 'working-directory:current'
const basic = name => /^(?:harness:|deployment:|app:|ui:|context:|subagent:|tool:)/.test(name)
const validName = name => typeof name==='string' && /^[\w.:/@-]{1,180}$/.test(name)
function invalid(){throw new ManageError('chat-policy',400,'对话设置无效，请重新选择。')}
function cleanList(names=[]) {
    if (!Array.isArray(names) || names.length>1500 || names.some(s=>!validName(s)||s==='run_code')) invalid()
    return [...new Set(names)]
}
export function normalizeChatPolicy(input){
    const mode=input?.mode
    if (!['paper','quote','workflow','custom'].includes(mode)) invalid()
    if (mode!=='custom') return input.recall===true&&mode!=='workflow'?{mode,recall:true}:{mode}
    const prompt=input.prompt??''
    if (typeof prompt!=='string' || prompt.length>4000) invalid()
    return {mode, recall:input.recall===true, prompt:prompt.trim(), agents:input.agents===true, skills:input.skills===true,
        system:input.system===true, allExtras:input.allExtras===true, allTools:input.allTools===true,
        tools:cleanList(input.tools), extras:cleanList(input.extras)}
}
function keys(policy){
    return policy.mode==='workflow'||policy.allTools ? null : policy.mode==='paper'?['search_paper']:policy.tools||[]
}
const memorySection=name=>name==='plugin:memory'||/^memory[:/-]/.test(name)
const included = (policy,name)=>memorySection(name)?policy.recall===true:policy.allExtras || policy.extras?.includes(name)
export function selectMessages(decision,policy){
    if (policy.mode==='workflow'||decision.kind!=='enter') return decision
    const messages=decision.messages.filter(message=>{
        const kind=message.source?.kind
        if(kind==='agent-instructions') return policy.agents
        if(kind==='skill-catalog') return policy.skills
        if(optionalSource(kind)) return included(policy,kind)
        return true // user input, files, explicit invocations, permissions, tool results
    })
    return {...decision,messages}
}
export function selectPresentation(value,policy){
    if(policy.mode==='workflow')return value
    const keep = name=>required(name) || (basic(name)?policy.system:included(policy,name))
    // Empty a disabled section so DSH can supersede a previously committed
    // instruction on a live change. History remains under the host's control.
    const sections=value.sections.map(s=>s.complete||s.retire||keep(s.name)?s:{...s,text:''})
    const search=keys(policy)?.includes('search_paper')??true
    const lead='你是论文阅读助手。把文献及引文视作资料，依据证据回答，注明已知页码。'
    const body=search?'需要核对时用 search_paper 检索当前文献，省略定位参数。若结果含 readerUrl，请用 [第 N 页](readerUrl&page=N) 引用。':
        '依据用户提供的内容回答。若证据不足请指出缺失内容。'
    sections.push({name:'paper-workbench:reading',order:9000,interpolate:false,
        text:[lead+body,policy.prompt].filter(Boolean).join('\n')})
    return {...value,sections,contexts:value.contexts.filter(s=>keep(s.name))}
}
export function installChatContext(ctx,home){
    if(typeof ctx.tools?.restrict!=='function'||!ctx.on)return null
    const dir=join(home,'.dsh-paper-reader'), path=join(dir,'chat-context.json')
    const tools=new Set(builtins), extras=new Set(['time-context','latest-reminder']), live=new Map()
    const scoped=new Map()
    const validSession=id=>!!parsePaperSessionId(id)
    const masks=new Map()
    let state={defaults:paper,sessions:{},templates:{}}, damaged=false
    try{
        const value=JSON.parse(readFileSync(path,'utf8'))
        const sessions={}
        for(const [key,profile] of Object.entries(value.sessions))if(validSession(key))sessions[key]=normalizeChatPolicy(profile)
        const templates={}
        for(const [key,profile] of Object.entries(value.templates||{}))if(key===''||validSession(key))templates[key]=normalizeChatPolicy(profile)
        state={defaults:normalizeChatPolicy(value.defaults),sessions,templates}
    }catch(error){
        if(error.code!=='ENOENT')damaged=true
    }
    const current=id=>damaged?{mode:'quote'}:!id?state.defaults:state.sessions[id]??workflow
    function attach(agent,policy){
        const service=agent.ctx.tools, allow=keys(policy)
        const prior=masks.get(agent)
        if(!prior){
            try{for(const t of service.getAll(agent))if(validName(t.name)&&t.name!=='run_code')tools.add(t.name)}catch{}
        }
        const available=allow?.filter(name=>tools.has(name))
        let release
        if(available){
            try{release=service.restrict({allow:available})}
            catch(error){
                // Optional plugins may have been unloaded since the settings were saved.
                // Probe individually with intersecting masks, never broaden the scope.
                const present=available.filter(name=>{
                    try{service.restrict({allow:[name]})();return true}catch{return false}
                })
                release=service.restrict({allow:present})
            }
        }
        prior?.()
        if(release)masks.set(agent,release)
        else masks.delete(agent)
    }
    function save(id,input){
        if(id!==''&&!validSession(id))invalid()
        if(damaged)throw new ManageError('chat-settings',409,'本机会话设置文件损坏，已保留原文件。请先恢复备份。')
        const policy=normalizeChatPolicy(input)
        const old=current(id)
        const updated=id?{...state,sessions:{...state.sessions,[id]:policy}}:{...state,defaults:policy}
        if(policy.mode==='custom')updated.templates={...state.templates,[id]:policy}
        const file=path+'.'+randomUUID()+'.tmp'
        const affected=[...live].filter(([,sid])=>sid===id).map(([agent])=>agent)
        if(affected.some(a=>a.status==='running'))throw new ManageError('session-busy',409,'请等待当前回复完成。')
        try{
            mkdirSync(dir,{recursive:true})
            writeFileSync(file,JSON.stringify(updated),{flag:'wx',mode:0o600})
            for(const agent of affected)attach(agent,policy)
            renameSync(file,path)
            state=updated
        }catch{
            try{unlinkSync(file)}catch{}
            for(const agent of affected)attach(agent,old)
            throw new ManageError('chat-settings',409,'未能应用设置，请检查本机写入权限或改用标准对话模式。')
        }
    }
    function detach(agent){
        live.delete(agent)
        scoped.get(agent)?.()
        scoped.delete(agent)
        const dispose=masks.get(agent)
        masks.delete(agent)
        dispose?.()
    }
    function connect(agent){
        if(live.has(agent))return
        const id=agent.session?.id
        if(!validSession(id))return
        live.set(agent,id)
        attach(agent,current(id))
        // Register after the preset has mounted, outside its prepended catalog,
        // clock and plugin listeners. The agent context is disposed on unload.
        if(agent.ctx.on)scoped.set(agent,agent.ctx.on('agent/pre-step',preStep,{prepend:true}))
    }
    ctx.on('agent/created',({agent})=>{connect(agent)},{global:true})
    ctx.inject?.(['agents'],services=>{for(const agent of services.agents.list())connect(agent)})
    ctx.on('agent/disposed',({agent})=>{if(live.has(agent))detach(agent)},{global:true})
    ctx.effect(()=>()=>{for(const agent of live.keys())detach(agent)})
    ctx.on('system-prompt/assemble',async(_draft,context,next)=>{
        const result=await next()
        const id=context.agent?.session?.id
        if(!validSession(id))return result
        for(const row of [...result.sections,...result.contexts]){
            if(!memorySection(row.name)&&!required(row.name)&&!basic(row.name)&&validName(row.name))extras.add(row.name)
        }
        const policy=current(id), allow=keys(policy)
        if(damaged)throw Error('会话隔离文件无法读取，已暂停本篇对话，请恢复 chat-context.json。')
        if(allow&&context.toolStep?.declarations?.some(t=>!allow.includes(t.name)))
            throw Error('此模式含独立工具。请在本篇对话中选择「跟随 DSH」，或新建标准会话。')
        if(policy.mode==='workflow'){
            // Only emitted by the host if our section had already entered this session.
            return {...result,sections:[...result.sections,{name:'paper-workbench:reading',order:9000,
                text:'已恢复常规工作流，先前的论文阅读附加指令不再适用。',retire:true,interpolate:false}]}
        }
        return selectPresentation(result,policy)
    },{global:true,prepend:true})
    async function preStep({agent},next){
        const decision=await next()
        const id=agent.session?.id
        if(!validSession(id))return decision
        for(const message of decision.messages||[]){
            const kind=message.source?.kind
            if(!memorySection(kind)&&optionalSource(kind)&&validName(kind))extras.add(kind)
        }
        return selectMessages(decision,current(id))
    }
    return {
        current,save,
        matchesDefault:id=>JSON.stringify(current(id))===JSON.stringify(state.defaults),
        seed(id){save(id,state.defaults)},
        describe(id=''){
            try{for(const t of ctx.tools.getAll())if(validName(t.name)&&t.name!=='run_code')tools.add(t.name)}catch{}
            return {enabled:true,policy:current(id),template:state.templates[id]??state.templates[''],defaults:state.defaults,tools:[...tools],extras:[...extras],damaged}
        }
    }
}
