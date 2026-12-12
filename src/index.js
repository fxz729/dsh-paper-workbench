// dsh-paper-reader — Cordis 插件壳。
// 壳保持薄：agent 循环/模型层交给 dsh 框架，本插件只注册工具和 HTTP 路由。
// 核心逻辑（转录/检索）是 src/ 下不依赖 Cordis 的纯函数模块，方便日后迁移。
import { installChatContext } from './chat-context.js'
import { dshHome } from './library.js'
import { registerTools } from "./tools.js";
import { registerRoutes } from "./host.js";
export const name = '@fxz729/dsh-paper-workbench';
function resolveContextAdapters(context) {
    if (context?.reflect) {
        return context.reflect.get('adapters') || context.reflect.get('hostAdapters');
    }
    return context?.adapters || context?.hostAdapters;
}
export function resolveSharedAdapters(parent, injected) {
    return resolveContextAdapters(injected) || resolveContextAdapters(parent) || {};
}
// 等宿主的工具注册服务（ctx.tools）就绪后再运行。
export const inject = ['tools'];
export function apply(ctx, config = {}) {
    const chatContext = installChatContext(ctx, config.dshHome || dshHome());
    registerTools(ctx, config, {chatContext});
    console.log(`[@fxz729/dsh-paper-workbench] registered tools: list_papers, transcribe_pdf, search_paper, study_progress, study_update`);
    // webServer 是可选服务（web profile 有，headless 没有）：出现时再挂路由。
    // connection/sessionController/workspaceController/workspaceRegistry 同属 web profile（cordis 要求访问前先声明 inject）。
    ctx.inject(['webServer', 'connection', 'sessionController', 'workspaceController', 'workspaceRegistry'], (rctx) => {
        // Optional in pre-0.3 hosts. Resolve the live registry on each open, including plugin toggles.
        let presets = null;
        // The Claude Style observer is document-local. Read only visual preferences
        // from its active entry, not the user's profile files or conversation data.
        let motion;
        rctx.inject?.(['configEditor'], scope=>{
            motion=()=>{
                try{
                    const {entry}=scope.configEditor.configuration().find(({entry})=>entry.options.id==='ui-skin-claude-style')||{};
                    const config=entry?.fiber?.effectiveConfig;
                    if(!config)return;
                    const read=k=>typeof config[k]?.get==='function'?config[k].get():config[k];
                    return {send:read('chatSend')!==false,flight:read('messageEnter')!=='grow',
                        wait:read('chatWait')!==false,reveal:read('chatReveal')!=='off'};
                }catch{return;}
            };
            return ()=>{motion=undefined;};
        });
        rctx.inject?.(['agentPresets', 'sessionQuery'], services => {
            const current = { registry: services.agentPresets, query: services.sessionQuery };
            presets = current;
            return () => { if (presets === current) presets = null; };
        });
        registerRoutes(rctx, config, { ...resolveSharedAdapters(ctx, rctx), chatContext, paperMotion:()=>motion?.(), presetServices: () => presets });
    });
}
