// dsh-paper-reader — Cordis 插件壳。
// 壳保持薄：agent 循环/模型层交给 dsh 框架，本插件只注册工具和 HTTP 路由。
// 核心逻辑（转录/检索）是 src/ 下不依赖 Cordis 的纯函数模块，方便日后迁移。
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
    registerTools(ctx, config);
    console.log(`[@fxz729/dsh-paper-workbench] registered tools: list_papers, transcribe_pdf, search_paper, study_progress, study_update`);
    // webServer 是可选服务（web profile 有，headless 没有）：出现时再挂路由。
    // connection/sessionController/workspaceController/workspaceRegistry 同属 web profile（cordis 要求访问前先声明 inject）。
    ctx.inject(['webServer', 'connection', 'sessionController', 'workspaceController', 'workspaceRegistry'], (rctx) => {
        registerRoutes(rctx, config, resolveSharedAdapters(ctx, rctx));
    });
}
