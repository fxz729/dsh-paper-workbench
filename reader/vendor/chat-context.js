// The two targets edit independent copies. Never inspect message text or file contents.
;(()=>{
 const modes=[
   ['paper','本篇检索','保留本篇全文检索。适合核对结论、方法和页码。'],
   ['quote','只读选文','不提供工具。适合翻译、解释你发来的选段。'],
   ['custom','自定义','逐项选择工作流提示、插件上下文和工具。'],
   ['workflow','跟随 DSH','使用所选对话模式的完整设置，和日常工作流一致。']
 ]
 const friendly={search_paper:'检索论文',study_progress:'读取学习进度',study_update:'更新学习进度',transcribe_pdf:'转录 PDF',list_papers:'列出文献',library_manage:'管理文献库',read:'读取文件',write:'写入文件',edit:'编辑文件',skill:'调用技能',web_search:'网页搜索',web_fetch:'获取网页',pwsh:'PowerShell',glob:'查找文件',grep:'搜索文本','time-context':'时间信息','latest-reminder':'时效提醒','tmux-context':'终端环境',
    job_list:'任务列表',job_kill:'停止任务',job_output:'任务输出',plugin_manager:'插件管理',cordis_inspect:'查看宿主配置',
    ask_user_question:'向你提问',read_image:'查看图片',apply_patch:'应用文件补丁',present:'展示文件',workflow:'执行工作流',
    subagent:'启动子智能体',subagent_fork:'派生子智能体',list_agents:'查看智能体',wait_agent:'等待智能体',send_message:'发送协作消息',
    list_subagent_models:'子智能体模型',schedule_create:'创建定时任务',schedule_list:'列出定时任务',schedule_edit:'编辑定时任务',
    schedule_view:'查看定时任务',create_goal:'创建目标',get_goal:'查看目标',update_goal:'更新目标',todo_write:'更新任务清单',
    load_workspace_dependencies:'加载工作区依赖',memory_search:'搜索记忆',memory_write:'写入记忆'}
 const el=(tag,label,cls)=>{
    const node=document.createElement(tag)
    if(label)node.textContent=label
    if(cls)node.className=cls
    return node
 }
 function button(label,fn,cls){
    const b=el('button',label,cls)
    b.type='button';b.onclick=fn
    return b
 }
 const toggle=(label,selected,change,hint)=>{
    const line=el('label','','ctx-item'),box=el('input'),title=el('span',label)
    box.type='checkbox';box.checked=selected
    box.onchange=()=>change(box.checked)
    if(hint)title.append(el('small',hint))
    line.append(box,title)
    return line
 }
 // This guide is entirely local. No package lookup, install or activation occurs on open.
 function partnerGuide(memory){
    const head=el('div','','ctx-partner'),guide=el('div','','ctx-guide')
    const name='dsh-prime-memory'
    const help='https://github.com/drscrewdriver/dsh-prime-memory/blob/main/INSTALL.md'
    guide.id='prime-guide';guide.hidden=true
    const show=button('下载与安装',()=>{
       guide.hidden=!guide.hidden
       show.setAttribute('aria-expanded',String(!guide.hidden))
       show.textContent=guide.hidden?'下载与安装':'收起安装说明'
       if(!guide.hidden)guide.scrollIntoView({block:'nearest'})
    })
    show.setAttribute('aria-controls',guide.id)
    show.setAttribute('aria-expanded','false')
    head.append(el('b','记忆提炼与召回'),el('span','Prime Memory · 可选'),show)
    const links=el('div','','ctx-actions'),status=el('small')
    status.setAttribute('role','status')
    const copy=(title,value)=>button(title,async()=>{
       try{await navigator.clipboard.writeText(value);status.textContent=title==='复制包名'?'已复制 dsh-prime-memory':'已复制作者安装指南地址'}
       catch{status.textContent='请手动复制 '+value}
    })
    const link=(title,url)=>{
       const a=el('a',title);a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a
    }
    links.append(copy('复制包名',name),link('作者安装指南 ↗',help),link('npm 下载页 ↗','https://www.npmjs.com/package/'+name),copy('复制指南地址',help))
    const intro=el('p','阅读、按篇对话、批注与翻译均可独立使用。若需要跨会话记忆，请先核对作者标注的 DSH 版本。')
    const path=el('p','在 DSH 的「插件 → 添加插件」中粘贴 ')
    path.append(el('code',name),'，核对作者 drscrewdriver，按宿主提示安装并重启。启用后在具体文献会话查看提炼状态。')
    guide.append(intro,el('strong','Prime Memory 0.32.0 不支持 DSH 0.3。使用 0.3 时，请等待作者明确兼容的版本，勿强制启用。'),path,links,status)
    memory.append(head,guide)
 }
 // Optional, session-scoped Prime Memory contract. Request metadata only.
 // Never dispatch a capture, replay history, change the global switch, or undo exclusions.
 async function memoryInfo(root,sessionId,onScreen,approve){
    const state=el('small','正在检查 Prime Memory…'),actions=el('div','','ctx-actions')
    root.append(state,actions)
    const call=async(method,extra={})=>{
       const response=await fetch('/dsh-memory/rpc/'+method,{method:'POST',redirect:'error',cache:'no-store',
           signal:AbortSignal.timeout(4800),headers:{'content-type':'application/json'},
           body:JSON.stringify({sessionId,...extra})})
       if(!response.ok)throw Error()
       const envelope=await response.json()
       if(!envelope?.ok||envelope.value?.sessionId!==sessionId)throw Error()
       return envelope.value
    }
    let pending=false
    async function refresh(){
       if(pending||!onScreen())return
       actions.replaceChildren()
       try{
         pending=true
         const current=await call('session-mode-get')
         if(!onScreen())return
         if(!['chat','auto','work','off'].includes(current.mode)||typeof current.extractResolved!=='boolean'||typeof current.excluded!=='boolean')throw Error()
         if(current.excluded||current.mode==='off'){
            state.textContent=current.excluded?'此会话已被记忆插件排除，工作台不会解除排除。':'此会话的记忆档位已关闭，请在记忆插件中选择档位。'
            return
         }
         const mode=({chat:'日常',work:'工作',auto:'智能'})[current.mode]
         state.textContent='Prime Memory · '+mode+' · '+(current.extractResolved?'允许提炼':'提炼未启用')+' · '+(current.recallResolved?'插件允许召回':'插件未启用召回')
         const stats=await call('session-stats').catch(()=>null)
         if(!onScreen())return
         if(stats?.global?.degraded){state.textContent='记忆插件存储不可用，请检查插件状态。';return}
         if(stats?.supported&&Number.isFinite(stats.distill?.producedRecords)){
            const view=stats.distill
            state.textContent+=' · 本次运行已提炼 '+view.producedRecords+' 条'
            if(Number.isFinite(view.pendingSlice))state.textContent+=' · 待处理 '+view.pendingSlice+(view.threshold?' / '+view.threshold:'')
         }
         if(!current.extractResolved||![true,false,null].includes(current.recall))return
         const writeOnly=current.recall!==false
         const action=button(writeOnly?'将记忆插件设为只写':'恢复插件全局召回设置',async()=>{
           const note=writeOnly?'仅更改记忆插件对当前会话的注入设置。保留原有捕获与提炼，停止读取旧记忆。':'仅取消本会话在记忆插件中的召回覆盖。仍需工作台允许注入，并遵循插件全局开关。'
           if(pending||!await approve(note)||!onScreen())return
           action.disabled=true;pending=true
           try{
              const last=await call('session-mode-get')
              if(last.mode!==current.mode||last.excluded!==false||last.recall!==current.recall||!onScreen())throw Error()
              const next=writeOnly?false:null
              const saved=await call('session-mode-set',{mode:current.mode,recall:next})
              if(saved.recall!==next)throw Error()
              pending=false
              await refresh()
           }catch{pending=false;state.textContent='未能确认设置，刷新后请在记忆插件中核对。'}
         })
         actions.append(action)
       }catch{
         state.textContent='未连接兼容的 Prime Memory。启用后可在此查看提炼状态，工作台不会自行补传历史。'
       }finally{
         pending=false
         if(onScreen())actions.append(button('刷新记忆状态',refresh))
       }
    }
    await refresh()
 }
 const query=new URLSearchParams(location.search)
 const ref={paperId:query.get('paperId'),sessionId:query.get('chatSession')}
 let target=!!ref.sessionId,sequence=0
 const panel=document.getElementById('context-controls'),failure=document.getElementById('context-status')
 let keepDraft=false
 window.dprChatSettings=async (api,approve)=>{
    if(keepDraft)return
    const ticket=++sequence
    const address=target?ref:{}
    const path='/chat-context'
    failure.textContent='正在读取会话设置…'
    panel.replaceChildren()
    let data
    try{data=await api(path+(target?'?'+new URLSearchParams(address):''))}
    catch(e){if(ticket===sequence)failure.textContent=e.message;return}
    if(ticket!==sequence)return
    if(!data.enabled){failure.textContent='当前客户端未提供按会话限制工具的接口，请使用 DSH 0.3。';return}
    failure.textContent=''
    let config=data.policy, mode=config.mode
    let custom=config.mode==='custom'?config:data.template||{mode:'custom',tools:['search_paper'],extras:[]}
    let dirty=false
    if(ref.sessionId){
        const scope=el('div','','ctx-scope')
        for(const [session,label]of [[true,'当前会话'],[false,'新会话默认']]){
            const tab=button(label,async()=>{
                if(session===target||dirty&&!await approve('放弃当前未保存的修改？'))return
                target=session;keepDraft=false;window.dprChatSettings(api,approve)
            })
            tab.setAttribute('aria-pressed',String(session===target));scope.append(tab)
        }
        panel.append(scope)
    }
    panel.append(el('p',target?'只更改这条论文会话。从下一次提问生效，过去的上下文仍会随历史发送。':'用于以后新建的本篇对话。已存在的会话、普通工作区和右栏发送到主聊天的提问保持原设置。'))
    const modesBox=el('div','','ctx-modes'),details=el('div'),hint=el('p','','hint')
    const message=el('small',''),footer=el('div','','ctx-save')
    message.setAttribute('role','status')
    const memory=el('div','','ctx-memory')
    let recall=config.recall===true
    const changed=()=>{keepDraft=dirty=true;message.textContent='修改后请保存'}
    window.confirmChatChanges=async()=>{
       if(panel.dataset.saving)return false
       if(!dirty)return true
       if(!await approve('尚未保存会话隔离设置。要放弃修改并关闭工作台面板吗？'))return false
       keepDraft=dirty=false
       return true
    }
    const permits=toggle('允许注入已有记忆',recall,v=>{recall=v;changed()},'关闭时仍保留原生问答事件，Prime Memory 可继续按自身设置提炼。')
    partnerGuide(memory)
    memory.append(permits,
        el('small','提炼取决于插件的捕获、蒸馏开关和攒批阈值，可能产生额外模型费用。记忆可跨会话使用。'))
    if(target)void memoryInfo(memory,address.sessionId,()=>ticket===sequence,approve)
    else memory.append(el('small','未安装也能正常阅读与对话。此处只保存召回偏好。'))
    function display(){
       permits.hidden=mode==='workflow'
       for(const b of modesBox.children)b.setAttribute('aria-pressed',String(b.dataset.contextChoice===mode))
       details.hidden=mode!=='custom'
       hint.textContent=mode==='workflow'?'沿用 DSH 当前设置。原有工具权限和插件开关保持不变。':
           (mode==='paper'?'仅提供本篇检索，首次使用可能按设置调用云端转录。':mode==='quote'?'不会主动调用工具或读取 PDF。':'自定义检索工具可访问其他文献。请只选择确实需要的工具。')+
           ' 保留 DSH 权限约束，使用「标准」模式。'
    }
    for(const [value,label,detail]of modes){
        const b=button('',()=>{mode=value;display();changed()},'ctx-mode')
        b.dataset.contextChoice=value
        b.append(el('b',label),el('small',detail));modesBox.append(b)
    }
    for(const [key,label,help]of [
        ['system','复用 DSH 工作流系统提示','身份、工作环境和工具说明。完整角色预设仍由 DSH 管理。'],
        ['agents','载入 AGENTS.md','包括全局与项目指令。'],
        ['skills','附带技能目录','如需调用技能，还要在工具清单中选中 skill。']
    ])details.append(toggle(label,custom[key],v=>{custom[key]=v;changed()},help))
    for(const [key,flag,label,note]of [
        ['extras','allExtras','插件与附加信息','按工作台识别到的提示段和消息来源筛选。保留界面插件，不改变插件自身的后台任务。'],
        ['tools','allTools','可用工具','仅向模型提供勾选且在当前模式可用的工具，仍需遵守 DSH 权限。']
    ]){
        const group=el('details'),head=el('summary'),list=el('div','','ctx-picks'),search=el('input')
        group.open=true;search.type='search';search.placeholder='筛选'+label;search.setAttribute('aria-label',search.placeholder)
        const choices=new Set(custom[key]||[])
        const sync=()=>{
            custom[key]=[...choices]
            head.textContent=label+' · '+(custom[flag]?'全部':choices.size+' 项')
            list.hidden=search.hidden=!!custom[flag]
        }
        group.append(head,el('small',note),toggle('跟随 DSH 的全部'+label,custom[flag],v=>{custom[flag]=v;sync();changed()}),search,list)
        for(const name of new Set([...data[key],...choices])){
            const title=Object.hasOwn(friendly,name)?friendly[name]:name
            const desc=(title===name?'':name)+(!data[key].includes(name)?' · 暂未检测到':'')
            const opt=toggle(title,choices.has(name),checked=>{if(checked)choices.add(name);else choices.delete(name);sync();changed()},desc)
            opt.dataset.ctxKey=name;list.append(opt)
        }
        search.oninput=()=>{for(const opt of list.children)opt.hidden=!opt.textContent.toLowerCase().includes(search.value.trim().toLowerCase())}
        sync();details.append(group)
    }
    const text=el('textarea'),label=el('label','附加阅读提示')
    text.maxLength=4000;text.value=custom.prompt||''
    text.placeholder='例如：用中文解释，先给出原文页码，再解释研究设计和局限。'
    text.oninput=()=>{custom.prompt=text.value;changed()}
    label.append(text);details.append(label)
    const save=button(target?'应用到本会话':'保存新会话默认设置',async()=>{
       const policy=mode==='custom'?{...custom,recall}:{mode,recall}
       keepDraft=true
       panel.dataset.saving='1'
       const nodes=[...panel.querySelectorAll('input,textarea,button')]
       for(const node of nodes)node.disabled=true
       try{
           const result=await api(path,{...address,policy})
           if(!result.enabled)throw Error('客户端接口暂不可用')
           if(ticket!==sequence)return
           keepDraft=dirty=false
           message.textContent=address.sessionId?'已保存，下次提问生效。要去掉旧上下文，请新建对话。':'已保存，之后新建的本篇对话将使用此设置。'
           if(address.sessionId)parent.postMessage({type:'dpr:chat-context',sessionId:ref.sessionId,mode:result.policy.mode},location.origin)
       }catch(e){message.textContent=e.message}
       finally{delete panel.dataset.saving;for(const node of nodes)node.disabled=false}
    },'primary')
    if(data.damaged){save.disabled=true;message.textContent='设置文件损坏，已保留原文件。请先恢复备份。'}
    footer.append(save,message);panel.append(modesBox,memory,details,hint,footer)
    display()
 }
})()
