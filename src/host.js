import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ensureBabeldoc} from './babeldoc-install.js';
import { notebookAnnotations } from './annotation-notebook.js';
import {windowSetup} from './window-setup.js';
import {createZoteroBridge} from './zotero.js';
import {ZoteroError} from './zotero-local.js';
// host.ts — webServer 路由：阅读器页面 + PDF 文件 + 转录数据接口 + 选中即问。
// 壳层代码：只做 HTTP ↔ 纯函数核心(library/transcribe)的转接。
import { createReadStream, existsSync, readFileSync, realpathSync, lstatSync } from 'node:fs';
import { mkdir, readFile, stat, lstat, readdir, open, link, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { listTopics, resolveDataDir, resolvePaper, resolveUploadTopic, validateEntryName, } from "./library.js";
import { ManageError, assertInside, isManageError, realDataDir, renamePaper, renameTopic, validateName, validateNewPaperName, } from "./library-manage.js";
import { readFormulaIndex, readTextBlockIndex } from "./formulas.js";
import { MAX_CHUNKS, MAX_LATEX_CHARS, MAX_TEXT_CHARS, MAX_TOTAL_CHARS, SelectionTranslateError, assembleSource, formulaStatusOf, translateSelection, } from "./translate-selection.js";
import { MineruError, sanitizeDetail } from "./mineru.js";
import { readTranscript, transcribePaper, ScannedPdfError, ShortTextError } from "./transcribe.js";
import { pdfVariantPath, runQueuedTranslation, zhStatus } from "./translate.js";
import { TranslationQueue } from './translation-queue.js';
import { hasAnnotationEngine, annotationEngine } from './pdf-annotations.js';
import { readInk, writeInk } from './ink-store.js';
import { languagePair, languageCode, targets, decodeVariant, editionPaths } from './translation-languages.js';
import { editionHealth, translationHealth, detectPaperLanguage, sourceFingerprint, preserveTranslationHealth } from './paper-health.js';
import { LibraryAutomation } from './library-automation.js';
import { addTranslateProvider, clearTranslateConfig, deleteTranslateProvider, maskApiKey, readTranslateConfig, readTranslateProviderPool, readTranslateProviderPoolInternal, reorderTranslateProviders, resolveTranslateEndpoint, setTranslateProviderEnabled, testTranslateEndpoint, updateTranslateProvider, writeTranslateConfig, } from "./translate-config.js";
import { TranslationRouter } from "./translation-router.js";
import { clearTypesafeConfig, readTypesafeConfig, resolveTypesafeConfig, testTypesafeEndpoint, writeTypesafeConfig, } from "./typesafe-config.js";
import { clearEmbedConfig, maskApiKey as maskEmbedApiKey, readEmbedConfig, resolveEmbedConfig, testEmbedEndpoint, writeEmbedConfig, } from "./embed-config.js";
import { clearMineruConfig, mergeMineruBody, precheckMineruConfig, resolveMineruConfig, testMineruCloud, testMineruLocal, writeMineruConfig, } from "./mineru-config.js";
import { noteOrigin } from "./origin.js";
import { getPaperRuntime } from './library-runtime.js';
import { inspectDataHealth, chooseDataDirectory, migrationError, migrateDataDirectory, DataDirError } from './library-data-settings.js';
import { dataLocation, publishDataLocation, libraryAccess } from './library-location.js';
import { dshHome } from './library.js';
import { bindPaperSessions, listBoundPaperSessions, newPaperSessionId, parsePaperSessionId } from './session-bindings.js';
import { resolvePdfPath, CatalogError, claimKey, foldName, validatePaperStem, validateSegment } from './collection-paths.js';
import { applyPaperCandidate, readPaperMetadata } from './paper-metadata.js';
function json(res, status, body) {
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
    res.end(buf);
}
/**
 * 错误文案判别：带 `.code` 的 Node errno 系统错误 → 固定中文文案（不回显原始错误，
 * 避免把 dataDir/目标绝对路径带进响应体）；不带 `.code` 的是我们自己抛的中文业务 Error
 * （专题不存在/已存在同名/名字不能包含… 等）→ 保留 `e.message`，用户仍能定位问题。
 */
function readableError(err) {
    const code = err?.code;
    if (typeof code === 'string' && code)
        return '系统错误，请稍后重试';
    return err instanceof Error ? err.message : String(err);
}
async function readBody(req, maxBytes = Infinity) {
    const chunks = [];
    let bytes = 0;
    for await (const c of req) {
        bytes += c.length;
        if (bytes > maxBytes) throw new ManageError('body-too-large', 413, '请求内容过大');
        chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw)
        return {};
    // 畸形 JSON / 整包 null / 非对象 → {}：路由据此给**可读 400**（原来是 JSON.parse 抛错 →
    // 外层兜底 500 internal，错误分类错误）。PR-1 的错误分类收口，rebase 时一并带入。
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return {};
    }
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
}
/** header 元数据解码：客户端 encodeURIComponent 过（HTTP header 值不允许非 Latin-1，如中文文件名）；非字符串/未编码原样返回。 */
function decodeHdr(v) {
    if (typeof v !== 'string')
        return v;
    try {
        return decodeURIComponent(v);
    }
    catch {
        return v;
    }
}
export function registerRoutes(ctx, config, adapters = {}) {
    const ws = ctx.webServer;
    const connection = ctx.connection;
    const sessionController = ctx.sessionController;
    const chat = adapters.chatContext;
    const companion=adapters.companion||windowSetup();
    const workspaceController = ctx.workspaceController;
    const workspaceRegistry = ctx.workspaceRegistry;
    const profileHome = config.dshHome || dshHome();
    let dataDir = resolveDataDir(config.dataDir, profileHome);
    // Python virtual environments are installed once, outside the library.
    // Never execute a sibling of a newly selected data folder.
    const location = dataLocation(config.dataDir, profileHome);
    const engineDataDir = location.base;
    let previousRoots = location.previous;
    let activeDataDir = dataDir;
    let dataOperation = false;
    let engineJob;
    const preparePdf=()=>{
        if(engineJob?.state==='running')return;
        const task=engineJob={state:'running',message:'正在检查 PDF 引擎…'};
        const set=message=>{task.message=message};
        const python=annotationEngine(engineDataDir);
        const bin=join(dirname(python),process.platform==='win32'?'babeldoc.exe':'babeldoc');
        const existing=async()=>existsSync(bin)?bin:null;
        void ensureBabeldoc(engineDataDir,profileHome,existing,set).then(async()=>{
            await promisify(execFile)(python,['-I','-c','import pymupdf'],{windowsHide:true,timeout:30000});
            task.state='ready';
            set('带批注 PDF 导出和翻译引擎已就绪。');
        }).catch(()=>{
            task.state='failed';
            set('引擎检查未通过，请检查网络、磁盘和写入权限。也可退出 DSH 后运行完整包内的 Prepare-PDF.cmd。');
        });
    };
    let runtime = adapters.runtime || getPaperRuntime(dataDir, config);
    const libraryOwner = libraryAccess(config, () => ({ dataDir, runtime }));
    Object.assign(libraryOwner, { dataDir, runtime });
    const zotero=createZoteroBridge({
        owner:()=>({runtime,dir:activeDataDir}),blocked:()=>dataOperation||disposed,
    });
    const reloadRuntime = async (target, context) => {
        const next = adapters.reloadRuntime ? await adapters.reloadRuntime(target, config, context) : (target === dataDir ? runtime : getPaperRuntime(target, config));
        if (!next || typeof next !== 'object') throw new DataDirError('DATA_DIR_VERIFY_FAILED', target);
        try { await next.ready; }
        catch (error) { await next.stop?.().catch(() => {}); throw error; }
        return next;
    };
    let rebuildBundle = async () => {};
    const inspectHealth = adapters.inspectDataHealth || inspectDataHealth;
    const stopBundle = async bundle => {
        const errors = [];
        for (const service of [bundle.queue, bundle.automation, bundle.runtime]) {
            try { await service?.stop?.(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw errors[0];
    };
    const stopOldBundleAfterCommit = async (bundle, context) => {
        try { await stopBundle(bundle); }
        catch (error) {
            try { await adapters.onDataDirectoryRecovery?.({ ...context, error: readableError(error) }); }
            catch (recoveryError) { console.warn('[@fxz729/dsh-paper-workbench] data directory recovery failed:', readableError(recoveryError)); }
            console.warn('[@fxz729/dsh-paper-workbench] old data directory services need recovery:', readableError(error));
        }
    };
    // Keep translation credentials bound to this runtime; dataDir is only the
    // isolated fallback used by injected fixtures.
    let translateConfigHome = adapters.translateConfigHome
        || adapters.config?.translateConfigHome
        || runtime.config?.dshHome
        || runtime.dshHome
        || config.translateConfigHome
        || config.dshHome
        || dataDir;
    let translateProviderSnapshot = [];
    const refreshTranslateRouter = async () => {
        try {
            const snap = await readTranslateProviderPoolInternal(translateConfigHome);
            translateProviderSnapshot = (snap.providers || []).map(p => ({ ...p }));
        } catch { /* keep the last usable in-memory snapshot */ }
        return translateProviderSnapshot;
    };
    const translationRouter = new TranslationRouter({
        getProviders: () => translateProviderSnapshot,
        fetchImpl: adapters.fetchImpl || adapters.fetch || globalThis.fetch,
        onHealthChange: async (id, health) => {
            if (health !== 'config-error') return;
            try {
                const snap = await readTranslateProviderPoolInternal(translateConfigHome);
                const provider = snap.providers?.find(p => p.id === id);
                if (!provider || provider.health === 'config-error') return;
                await updateTranslateProvider(id, { health }, translateConfigHome, { expectedRevision: snap.revision });
            } catch { /* health persistence is best effort and must not fail requests */ }
        },
    });
    void refreshTranslateRouter();
    const publicEntity = ref => Object.fromEntries(['paperId', 'collectionId', 'parentId', 'name', 'segments', 'topic', 'revision', 'locationRevision', 'status', 'origin', 'ingestSeq', 'note'].filter(key => ref[key] !== undefined).map(key => [key, ref[key]]));
    const installSessionInspector = owner => owner.setSessionInspector(async (paperIds, context = {}) => {
        const all = await sessionController.list({}, AbortSignal.timeout(15000));
        const migration = context.recovering === true ? { needsReview: [] } : await bindPaperSessions(owner.catalog, all.items), snapshot = owner.catalog.snapshot(), unresolved = new Set(migration.needsReview);
        for (const row of all.items) {
            if (!row.running) continue;
            let owners = snapshot.sessionBindings[row.sessionId] ? [snapshot.sessionBindings[row.sessionId]] : [];
            if (!owners.length && (context.recovering === true || unresolved.has(row.sessionId))) {
                const parsed = parsePaperSessionId(row.sessionId);
                if (parsed?.paperId && snapshot.papers[parsed.paperId]?.status === 'active') owners = [parsed.paperId];
                else if (parsed?.topic) owners = snapshot.claims[claimKey(parsed.topic.split('/'), parsed.name)] || [];
            }
            if (owners.some(id => paperIds.includes(id))) throw new ManageError('session-running', 409, '请等待关联文献会话结束后再修改文件位置');
        }
    });
    installSessionInspector(runtime);
    let sessionsReady;
    function prepareSessions() {
        if (sessionsReady) return sessionsReady;
        const owner = runtime;
        const attempt = owner.ready.then(async () => {
            const all = await sessionController.list({}, AbortSignal.timeout(30000));
            if (owner !== runtime) throw new ManageError('stale-library',409,'文献库已切换，请重新选择');
            return bindPaperSessions(owner.catalog, all.items);
        });
        sessionsReady = attempt;
        attempt.catch(() => { if (sessionsReady === attempt) sessionsReady = undefined; });
        return attempt;
    }
    // A Desktop transport may omit Origin. The authenticated details HTML carries an
    // instance-local non-simple-header capability; explicit cross-origin requests still fail.
    let uiCsrf = adapters.uiCsrf ?? randomUUID();
    const hasUiCapability = req => Boolean(uiCsrf && req.headers['x-dpr-ui-csrf'] === uiCsrf
        && req.headers['sec-fetch-site'] !== 'cross-site');
    const uiConfirmation = (req, body, requireCapability = false) => {
        const expected = `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}`;
        const origin = req.headers.origin;
        const sourceAllowed = (origin === expected && (!requireCapability || hasUiCapability(req))) || ((!origin || origin === 'null') && hasUiCapability(req));
        if (!sourceAllowed || req.headers['sec-fetch-site'] === 'cross-site'
            || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || body.confirmCosts !== true)
            throw new ManageError('authorization-required', 403, '页面授权已失效，请关闭并重新打开当前操作页');
    };
    // dist/host.js → 包根/reader/index.html
    const readerHtml = new URL('../reader/index.html', import.meta.url);
    const readerVendorDir = new URL('../reader/vendor/', import.meta.url);
    // 插件版本（读包根 package.json，注入阅读器顶栏——用户截图反馈时一眼可见）
    const pluginVersion = 'v' + JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const locate = (url) => {
        const path = url.searchParams.get('path') ?? undefined;
        const topic = url.searchParams.get('topic') ?? undefined;
        const name = url.searchParams.get('name') ?? undefined;
        const args = {};
        for (const key of ['paperId', 'collectionId', 'sessionId']) if (url.searchParams.has(key)) args[key] = url.searchParams.get(key);
        if (path)
            args.path = path;
        if (topic)
            args.topic = topic;
        if (name)
            args.name = name;
        try {
            return resolvePaper(activeDataDir, args);
        }
        catch (error) {
            if (error instanceof CatalogError) throw error;
            // 原先普通 Error 会冒泡成 500 且把「PDF 不存在: /abs/path」这类绝对路径写进响应体；
            // 这里统一成 404 + 只含名称的文案（读路径也一样，语义更准且不泄露服务端路径）。
            throw notFound(args.path ? '文献不存在（path 指向的文件不可用）' : `文献不存在：${args.topic ? `${args.topic}/` : ''}${args.name ?? ''}`);
        }
    };
    /** 每篇文献的伴读会话 id（确定性，重启/刷新后可续）；n 支持同文献多会话（会话1/2/…）。 */
    function nextSessionNumber(ref, rows) {
        const owners=runtime.catalog.snapshot().sessionBindings;
        let n = rows.length ? rows[rows.length-1].n + 1 : 1;
        while (Object.hasOwn(owners,newPaperSessionId(ref.paperId,n))) n++;
        return n;
    }
    const creating = new Map();
    // All session-creating operations for a single paper share one queue.
    async function openPaperChat(ref, resume=true, options={}) {
        const key=ref.paperId, owner=runtime;
        const run=async()=>{
            const all=await scanPaperSessions(ref),visible=await listPaperSessions(ref,all);
            if(owner!==runtime)throw new ManageError('stale-library',409,'文献库已切换，请重新选择');
            const services=adapters.presetServices?.();
            const roster=services ? (await services.registry.remoteExportList()).presets.filter(p=>!p.broken).map(p=>({
                id:p.id,label:[p.name,p.name?.['zh-CN'],p.name?.en,p.id].find(x=>typeof x==='string'&&x.length),isDefault:p.isDefault===true
            })) : [];
            const preset=roster.find(p=>p.id===options.agentPreset)?.id;
            if(options.agentPreset && !preset)throw new ManageError('preset-unavailable',409,'所选模式已停用，请重新加载');
            const fallback=preset||roster.find(p=>p.isDefault)?.id||roster.find(p=>p.id==='standard')?.id;
            const newest=visible.at(-1);
            const selected=resume && options.preferredId ? visible.find(s=>s.sessionId===options.preferredId)||newest : newest;
            const extra=services?{presets:roster,defaultPreset:fallback}:{};
            if(selected && (resume || (selected.blank && !selected.running && (!chat || chat.matchesDefault(selected.sessionId))))){
                let recorded, cwd, switched=false;
                if(services){
                    const observation=await services.query.observeSession(selected.sessionId);
                    try {
                        recorded=observation.projections?.values?.agentPreset ?? observation.header?.agentPreset;
                        cwd=observation.header?.cwd;
                    } finally { observation[Symbol.dispose]?.(); }
                    const missing=recorded&&!roster.some(p=>p.id===recorded);
                    const restricted=chat&&chat.current(selected.sessionId).mode!=='workflow';
                    if(restricted&&preset&&preset!=='standard')throw new ManageError('preset-special',409,'请先将会话隔离设为「跟随 DSH」，再切换独立预设。');
                    const choose=preset || (missing||!recorded?(restricted?'standard':fallback):null);
                    if(choose && choose!==recorded && selected.blank && !selected.running){
                        // DSH can recompose an unused draft without resolving its retired preset.
                        // Keep its identity and workspace. A Session that started a turn is immutable.
                        const result=await sessionController.create({sessionId:selected.sessionId,cwd:cwd||join(dataDir,ref.topic),agentPreset:choose});
                        if(result.sessionId!==selected.sessionId)throw new ManageError('session-changed',409,'会话已更新，请重新打开');
                        recorded=choose;switched=true;
                    } else if(missing) extra.unavailablePreset=recorded;
                    else if(preset && preset!==recorded)throw new ManageError('preset-locked',409,'已发送过消息，请新建本篇对话后再选模式');
                }
                return {ok:true,n:selected.n,sessionId:selected.sessionId,reused:true,sessions:visible,...extra,...(recorded?{agentPreset:recorded}:{}),...(switched?{switched:true}:{})};
            }
            const n=nextSessionNumber(ref,all),sessionId=newPaperSessionId(key,n);
            const standard=roster.find(p=>p.id==='standard')?.id;
            const initial=chat&&chat.current('').mode!=='workflow' ? standard||fallback : fallback;
            chat?.seed(sessionId);
            const result=await createPaperSession(sessionId,ref.topic,initial);
            if(services)extra.defaultPreset=initial;
            if(owner!==runtime || owner.catalog.snapshot().sessionBindings[sessionId]!==key)
                throw new ManageError('session-mismatch',409,'文献关联已变化，请重新打开');
            return {ok:true,n,sessionId,sessions:[...visible,{n,sessionId,blank:true,running:false}],...extra,...(result?.agentPreset?{agentPreset:result.agentPreset}:{})};
        };
        const requestKey=JSON.stringify([resume,options.preferredId,options.agentPreset]);
        let current=creating.get(key);
        if(!current || current.owner!==owner || current.requestKey!==requestKey){
            const previous=current?.owner===owner?current.pending:null;
            current={owner,requestKey,pending:previous?previous.then(run,run):run()};
            creating.set(key,current);
        }
        try { return await current.pending; }
        finally { if(creating.get(key)===current)creating.delete(key); }
    }
    const scanPaperSessions = async (ref) => {
        const owner=runtime;
        await owner.ready;
        const all = await sessionController.list({}, AbortSignal.timeout(30000));
        if(owner!==runtime)throw new ManageError('stale-library',409,'文献库已切换，请重新选择');
        await bindPaperSessions(owner.catalog, all.items);
        return listBoundPaperSessions(owner.catalog, all.items, ref.paperId);
    };
    /** 列表视图保留历史和未发送草稿，不在打开列表时归档。 */
    const listPaperSessions = async (ref, rows) => {
        const sorted=rows ?? await scanPaperSessions(ref);
        const archived=new Set(workspaceRegistry?.archivedSessionIds ?? []);
        return sorted.filter(s=>!archived.has(s.sessionId) && !s.archived);
    };
    /** 专题目录 → dsh 工作区（幂等，进程内缓存）。会话挂到工作区后原生 composer 才可用。 */
    const workspaceCache = new Map();
    const ensureTopicWorkspace = async (topic) => {
        const dir = join(dataDir, topic);
        const cached = workspaceCache.get(dir);
        if (cached)
            return cached;
        try {
            const { workspace } = await workspaceController.create({ path: dir });
            workspaceCache.set(dir, workspace.workspaceId);
            return workspace.workspaceId;
        }
        catch (err) {
            console.warn('[@fxz729/dsh-paper-workbench] workspace 注册失败(回退 cwd 模式):', readableError(err));
            return undefined;
        }
    };
    /** 创建/复用会话：论文伴读 preset 只注册到 dsh；论文入口不默认套用，避免替用户改变 agent。 */
    const createPaperSession = async (sessionId, topic, agentPreset) => {
        const mode = agentPreset ? {agentPreset} : {};
        const workspaceId = await ensureTopicWorkspace(topic);
        let created = false, result;
        if (workspaceId) {
            try { result = await sessionController.create({ sessionId, workspaceId, ...mode }); created = true; }
            catch { /* Existing sessions are verified through exact bindings by the caller. */ }
        }
        if (!created) result = await sessionController.create({ sessionId, cwd: join(dataDir, topic), ...mode });
        if(result?.sessionId && result.sessionId!==sessionId)throw new ManageError('session-mismatch',409,'关联已变化，请重新打开');
        await bindPaperSessions(runtime.catalog, [{ sessionId }]);
        return result;
    };
    /* ── 破坏性操作（删除/重命名）的共用出口 ──────────────────────────────────
       契约：docs/reader-ux-requirements.md §2。错误文案一律不含服务端绝对路径；
       结构性字段（trashDir/trashRel）只在必须给用户恢复线索时出现（见 O4 说明）。 */
    const manageFail = (res, err) => {
        if (!isManageError(err))
            return false;
        json(res, err.status, { error: err.message, code: err.code, ...err.extra });
        return true;
    };
    /**
     * 某文献的伴读会话统计。**查不到就标 unknown**（不再吞成「0 个会话」）：
     * R4-F3 指出 fail-open 会削弱 S7「有运行中会话就拒绝」——会话服务不可用时无法证明「没有运行中会话」，
     * 破坏性操作据 unknown 走 fail-closed（见 requireSessionClear）。读路径不受影响（只有破坏性路由用它）。
     */
    /** 对外形状固定为 `{total, running}`（既有断言 deepEqual 它）；`unknown` 只在服务端内部用。 */
    const toWire = (i) => ({ total: i.total, running: i.running });
    const sessionInfo = async (ref) => {
        if (typeof sessionController?.list !== 'function')
            return { total: 0, running: 0, unknown: true };
        try {
            const s = await scanPaperSessions(ref);
            return { total: s.length, running: s.filter((x) => x.running).length, unknown: false };
        }
        catch {
            return { total: 0, running: 0, unknown: true };
        }
    };
    /**
     * 破坏性操作的会话准入（**fail-closed**）：查不到会话状态就**拒绝**，不冒险动手。
     * 取向理由：删除会把产物搬进回收站、重命名会改会话工作区下的文件名；若此时真有会话在跑，
     * 破坏的是用户当前正在用的工作目录。代价是「会话服务抖动时可能白拒一次」，用户重试即可——
     * 可恢复性远好于误删。unknown 用 503 + code=session-unknown，running 用 409 + code=session-running。
     */
    const requireSessionClear = async (ref, res) => {
        const info = await sessionInfo(ref);
        if (info.unknown) {
            json(res, 503, { error: '暂时无法确认该文献的伴读会话状态，为避免误删已取消本次操作；请稍后重试', code: 'session-unknown' });
            return false;
        }
        if (info.running > 0) {
            json(res, 409, { error: `该文献有 ${info.running} 个正在运行的伴读会话，请先结束后再操作`, code: 'session-running', sessions: toWire(info) });
            return false;
        }
        return true;
    };
    /**
     * 契约 R5「并发互斥」的最小在途守卫（R4-F2）：
     * 同一篇文献的删除/重命名在途时，第二个请求直接 409 `busy`（而不是让两个请求交错改同一批文件：
     * 实测后果是第二个请求拿到 404/500 的中间态）。进程内 Set 足够——本插件是单进程 ws 路由。
     * 机器码取 `busy` 而非契约 §5 R5 字面的 `in-progress`：两者语义完全一致（「有操作在途」），
     * `busy` 更短且与既有 `translation-busy`/`session-running` 的短词风格一致；前端 errText 已按 `busy` 对齐。
     */
    const inflight = new Set();
    const withInflight = async (key, res, fn) => {
        if (inflight.has(key)) {
            json(res, 409, { error: '同一篇文献的另一个删除/重命名操作正在进行，请稍后重试', code: 'busy' });
            return;
        }
        inflight.add(key);
        try {
            await fn();
        }
        finally {
            inflight.delete(key);
        }
    };
    /** 「文献不存在」的统一出口：404 + 不含服务端绝对路径的文案（原先普通 Error 会冒泡成 500 并带路径）。 */
    const notFound = (what) => new ManageError('not-found', 404, what);
    /**
     * **写路径**的文献定位（t3-O2：/api/transcribe 曾接受任意 `path` 并据此写盘）。
     * 规则与删除同级：只认 topic+name；给了 `path` 时其 **realpath 必须落在 dataDir 内**
     * （符号链接指向库外同样拒绝）。校验逻辑全部复用 library-manage 的既有实现，不另写一套。
     */
    const locateForWrite = (body, isUrlSearch = false) => {
        void isUrlSearch;
        if (body.paperId !== undefined || body.sessionId !== undefined || body.collectionId !== undefined && body.name !== undefined) return resolvePaper(dataDir, body);
        if (body.path) {
            const abs = resolve(String(body.path));
            let real;
            try {
                real = realpathSync(abs);
            }
            catch {
                throw notFound('文献不存在（path 指向的文件不可读）');
            }
            assertInside(realDataDir(dataDir), real); // 越界/符号链接逃逸 → 400 escape-rejected
            return resolvePaper(dataDir, { path: abs });
        }
        // exactOptionalPropertyTypes: true —— 不能把 undefined 直接挂到可选属性上
        const args = {};
        for (const key of ['paperId', 'collectionId', 'sessionId']) if (body[key] !== undefined) args[key] = body[key];
        if (body.topic !== undefined)
            args.topic = body.topic;
        if (body.name !== undefined)
            args.name = body.name;
        return resolvePaper(dataDir, args);
    };
    /**
     * 外层兜底文案脱敏：把任何**绝对路径**替换成 `<path>`。
     * 说明：这里没有采用「一律不回显 err.message」的极端做法——那会把 MinerU/转录等**可读的领域错误**
     * 一起变成不可读（既有测试明确断言这些文案要含 `MinerU` 等关键词，不许放宽）。改为：领域错误保留可读文案、
     * 但**先剥掉绝对路径**；未知内部错误则只给通用文案。两种情况都带机器可读 `code:'internal'`。
     */
    const stripAbsPaths = (msg) => msg.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s'"“”（）()]+)+/g, '<path>');
    /** 破坏性路由的统一前置检查：拒绝 path 参数（写路径只认 topic+name）。 */
    const rejectWritePath = (body, res) => {
        if (body.path === undefined || body.path === null || body.path === '')
            return false;
        json(res, 400, { error: '删除/重命名不接受 path 参数，请用 topic + name', code: 'escape-rejected' });
        return true;
    };
    // New persistent writes only accept exact library references and real, in-library files.
    const safeLibraryRef = (body) => {
        if (body.path) throw new ManageError('bad-reference', 400, '请选择文献库内的文献');
        const ref = resolvePaper(dataDir, body);
        assertInside(realDataDir(dataDir), realpathSync(ref.pdfPath));
        if (lstatSync(ref.pdfPath).isSymbolicLink()) throw new ManageError('symlink', 400, '批注和队列不接受符号链接 PDF');
        return ref;
    };
    const requestedLanguages = body => {
        try { return languagePair(body); }
        catch(error) { throw new ManageError('language',400,error.message); }
    };
    const checkVariant = value => {
        try { return decodeVariant(value); }
        catch { throw new ManageError('variant',400,'PDF 版本无效'); }
    };
    const createQueue = (root, owner, configHome) => new TranslationQueue(join(root, '.dpr-translation-queue.json'),
        async (item,signal) => owner.withPaperTask(safeLibraryRef(item).paperId, async current => {
            const pair = languagePair(item,false);
            const ref = {...current, ...pair, sourceSignature:item.sourceSignature, outputRevision:item.outputRevision};
            const health = await translationHealth(ref);
            if (item.automatic) {
                await automationReady;
                if (automationError || automation.corrupt) throw new Error('自动翻译配置待核对');
                if (automation.ignored(item.paperId)) return {status:'skipped',verified:true};
            }
            if (!item.force && health.state==='translated') return {status:'skipped',verified:true};
            const source = item.automatic ? languageCode(await detectPaperLanguage(ref)) : health.sourceLang;
            if ((source !== pair.sourceLang && (item.automatic || source !== 'unknown')) ||
                (item.automatic && !ref.sourceSignature) || (ref.sourceSignature && await sourceFingerprint(ref) !== ref.sourceSignature))
                throw Object.assign(new Error('原文语言或文件已变化'),{code:'language-changed'});
            if (!['missing','translated'].includes(health.state) || (item.force && item.outputRevision && health.reviewRevision !== item.outputRevision))
                throw Object.assign(new Error('已有译本需要人工核对'),{code:'output-changed'});
            const endpointResolver = async () => (await resolveTranslateEndpoint(config.translate, configHome)).endpoint;
            const endpoint = await endpointResolver();
            signal.throwIfAborted();
            const result = await runQueuedTranslation(ref,root,endpoint,signal,item.force,{router:translationRouter,endpointResolver,engineDataDir});
            signal.throwIfAborted();
            const verified = await translationHealth(ref, {expectedSourceSignature:item.sourceSignature});
            if (verified.state !== 'translated') throw new Error('译本完整性或原文版本未确认，请核对文件');
            displayScan = undefined;
            return {status:result, verified:true};
        }));
    let queue = null;
    let queueError = false;
    try {
        queue = createQueue(dataDir,runtime,translateConfigHome);
    } catch {
        queueError = true;
        console.error('[@fxz729/dsh-paper-workbench] queue unavailable: invalid persisted state retained');
    }
    const requireQueue = () => {
        if (!queue || queueError) throw new ManageError('queue-unavailable', 503, '翻译队列不可用，原队列文件已保留，请检查后再试');
        return queue;
    };
    const safePaperList = () => {
        const refs = [];
        for (const paper of runtime.catalog.listPapers()) {
            try { refs.push(safeLibraryRef({ paperId: paper.paperId })); } catch { /* Retain unavailable identities for explicit review. */ }
        }
        return refs;
    };
    // Serve the current tree immediately. Polling clients share one bounded
    // verification pass and can use checked entries while others are pending.
    let displayScan;
    const displaySnapshot=async()=>{
        const owner=runtime;
        await owner.ready;
        const {revision}=owner.catalog.snapshot();
        if(!displayScan || displayScan.owner!==owner || displayScan.revision!==revision ||
           (displayScan.finished && Date.now()-displayScan.finished>3500)){
            const root=activeDataDir,rows=owner.catalog.listPapers(), collections=owner.catalog.listCollections().map(publicEntity);
            const papers=rows.map(row=>({...publicEntity(row),topic:row.segments.join('/'),translation:{state:'checking'}}));
            const scan=displayScan={owner,revision,papers,collections,pending:rows.length,finished:0};
            const jobs=[];
            for(let i=0;i<rows.length;i++){
                const row=rows[i];
                try {
                    const pdfPath=resolvePdfPath(root,row.segments,row.name);
                    const stem=pdfPath.slice(0,-4);
                    jobs.push({i,ref:{...row,pdfPath,topic:row.segments.join('/')},hasOutput:existsSync(stem+'-zh.pdf')||existsSync(stem+'-dual.pdf')});
                } catch {papers[i].translation={state:'unknown',zh:false,dual:false};scan.pending--;}
            }
            jobs.sort((a,b)=>Number(a.hasOutput)-Number(b.hasOutput));
            let next=0;
            const worker=async()=>{
                while(next<jobs.length && runtime===owner && displayScan===scan && !disposed){
                    const {i,ref}=jobs[next++];
                    let timer;
                    try{
                        const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),10000);timer.unref?.();});
                        papers[i].translation=await Promise.race([editionHealth(ref,true),timeout]);
                    }catch{papers[i].translation={state:'unknown',zh:false,dual:false};}
                    finally{clearTimeout(timer);scan.pending--;}
                    await new Promise(resolve=>setImmediate(resolve));
                }
            };
            scan.promise=Promise.all([worker(),worker()]).finally(()=>{scan.finished=Date.now();});
            scan.promise.catch(()=>{if(displayScan===scan)displayScan=undefined;});
            await Promise.race([scan.promise,new Promise(resolve=>setTimeout(resolve,120))]);
        }
        if(owner!==runtime||displayScan?.owner!==owner)throw new ManageError('stale-library',409,'文献库已切换，请刷新');
        const {papers,collections,pending}=displayScan;
        return {papers,collections,topics:collections.map(c=>c.segments.join('/')),checkingCount:pending,
            catalogRevision:displayScan.revision,capabilities:{safeImport:true,verifiedTranslationQueue:true}};
    };


    const librarySnapshot = async () => {
        const catalog = runtime.catalog.snapshot();
        const owner = runtime, refs = safePaperList(), papers = new Array(refs.length);
        let next = 0;
        const inspect = async () => {
            while (next < refs.length) {
                const i = next++, ref = refs[i];
                papers[i] = { ...publicEntity(ref), translation: await editionHealth(ref) };
            }
        };
        await Promise.all([inspect(), inspect()]);
        if (owner !== runtime) throw new ManageError('stale-library',409,'文献库已切换，请刷新');
        return {
            collections: runtime.catalog.listCollections().map(publicEntity),
            papers,
            catalogRevision: catalog.revision,
            capabilities: { safeImport: true, verifiedTranslationQueue: true },
        };
    };
    const enqueueChecked = async (refs, manual = false, options = {}) => {
        const {authorize = () => false} = options;
        const pair = requestedLanguages(options);
        const force = manual && options.force === true;
        const q = requireQueue(), eligible = [], skipped = [];
        for (const value of refs) {
            const ref = safeLibraryRef(value);
            const health = await translationHealth(ref,pair);
            const sourceLang = pair.sourceLang==='auto' ? health.sourceLang : pair.sourceLang;
            const skip = reason => skipped.push({paperId:ref.paperId,collectionId:ref.collectionId,topic:ref.topic,name:ref.name,sourceSignature:value.sourceSignature,reason});
            if (!manual && (!authorize() || !/^[a-f0-9]{64}$/.test(value.sourceSignature || '')
                || await sourceFingerprint(ref) !== value.sourceSignature || !authorize())) {
                skip('source-or-authorization-changed'); continue;
            }
            const active = q.snapshot().items.some(i => i.targetLang === pair.targetLang && (i.paperId ? i.paperId === ref.paperId : i.topic === ref.topic && i.name === ref.name) && ['queued', 'running'].includes(i.status));
            if (health.sourceLang === pair.targetLang) {
                skip('same-language');
            } else if ((!force && health.state === 'translated') || active) {
                skip(active ? 'active' : 'translated');
            } else if (!targets.includes(sourceLang) || (health.sourceLang !== sourceLang && (!manual || health.sourceLang !== 'unknown' || !options.sourceLang))) {
                if(manual)throw new ManageError('translation-review',409,'请预览并选择与文献匹配的原文语言');
                skip('language-review');
            } else if (health.state !== 'missing' && !(force && health.state === 'translated')) {
                if (manual) throw new ManageError('translation-review',409,'已有译本损坏或状态未确认，请先核对，不会自动覆盖');
                skip('translation-review');
            } else {
                const sourceSignature = manual ? await sourceFingerprint(ref) : value.sourceSignature;
                if (!sourceSignature) throw new ManageError('translation-review',409,'文献正在变化或无法校验，请稍后再试');
                eligible.push({ paperId:ref.paperId,collectionId:ref.collectionId,topic:ref.topic,name:ref.name,sourceSignature,
                    sourceLang,targetLang:pair.targetLang,...(force && health.state==='translated' ? {outputRevision:health.reviewRevision} : {}) });
            }
        }
        // No await between the last authorization decision and synchronous queue admission.
        if (!manual && !authorize()) return { enqueued: [], skipped: refs.map(({ paperId, collectionId, topic, name, sourceSignature }) => ({ paperId, collectionId, topic, name, sourceSignature, reason: 'authorization-revoked' })) };
        const added = eligible.length ? new Set(q.enqueue(eligible, { automatic: !manual }).added) : new Set();
        const enqueued = q.snapshot().items.filter(i => added.has(i.id)).map(({ paperId, collectionId, topic, name, sourceSignature }) => ({ paperId, collectionId, topic, name, sourceSignature }));
        // q.enqueue is synchronous; any concurrent scanner deduplication remains server-owned.
        return { enqueued, skipped };
    };
    //     const automation = compatibility marker for the isolated host adapter test
    let automation = new LibraryAutomation({ dataDir, list: safePaperList, inspect: translationHealth,
        catalog: runtime.catalog, discovery: {
            scan: async () => { await runtime.ready; return runtime.discovery.scan(); },
            getEligibility: args => runtime.discovery?.getEligibility(args) ?? null,
            withPolicyFence: async fn => { await runtime.ready; return runtime.discovery.withPolicyFence(fn); },
        }, language: detectPaperLanguage, enqueue: (refs, authority) => enqueueChecked(refs, false, authority) });
    runtime.setTranslationRulesProvider(() => automation.getRules());
    runtime.setTranslationGlobalProvider(() => automation.getGlobalRule());
    let automationError = false, disposed = false;
    let automationReady = runtime.ready.then(() => automation.initialize()).catch(() => { automationError = true; });
    rebuildBundle = async (target, nextRuntime = runtime) => {
        const nextConfigHome = adapters.translateConfigHome || adapters.config?.translateConfigHome || nextRuntime.config?.dshHome || nextRuntime.dshHome || config.translateConfigHome || config.dshHome || target;
        const nextQueue = createQueue(target,nextRuntime,nextConfigHome);
        const nextAutomation = new LibraryAutomation({ dataDir: target, list: safePaperList, inspect: translationHealth, catalog: nextRuntime.catalog, discovery: { scan: async () => { await nextRuntime.ready; return nextRuntime.discovery.scan(); }, getEligibility: args => nextRuntime.discovery?.getEligibility(args) ?? null, withPolicyFence: async fn => { await nextRuntime.ready; return nextRuntime.discovery.withPolicyFence(fn); } }, language: detectPaperLanguage, enqueue: (refs, authority) => enqueueChecked(refs, false, authority) });
        let nextAutomationError = false;
        const nextAutomationReady = nextRuntime.ready.then(() => nextAutomation.initialize()).catch(() => { nextAutomationError = true; });
        await nextAutomationReady;
        return { queue: nextQueue, automation: nextAutomation, automationReady: nextAutomationReady, automationError: nextAutomationError, translateConfigHome: nextConfigHome };
    };
    const requireAutomation = async () => {
        await automationReady;
        if (automationError) throw new ManageError('automation-unavailable', 503, '自动翻译配置不可用，原文件已保留；请检查后再试');
        return automation;
    };
    const disableCollectionAutomation = async collectionId => {
        await automationReady;
        if (!automationError) await automation.setCollection(collectionId, false);
    };
    // Deletion previews are adapters over the same immutable service plan as apply.
    // sourceFiles is machine-readable; affectedFiles is presentation text (names may contain →).
    const deleteTarget = (input, mode) => {
        if (Object.hasOwn(input, 'path')) throw new ManageError('escape-rejected', 400, '删除只接受库内稳定身份或旧名称定位');
        if (Object.hasOwn(input, 'planId')) throw new ManageError('bad-request', 400, '旧名称入口不接受 planId，请使用统一计划提交入口');
        if (mode === 'paper') return safeLibraryRef(input);
        if (input.paperId !== undefined) throw new ManageError('bad-reference', 400, '请选择库身份');
        return runtime.catalog.resolveCollection(input.collectionId !== undefined ? { collectionId: input.collectionId } : { topic: input.topic ?? input.name });
    };
    const sourceFileStats = async (plan) => {
        const root = realDataDir(dataDir), files = [];
        for (const name of plan.sourceFiles) {
            const parts = typeof name === 'string' ? name.split('/') : [];
            if (!parts.length || name.includes('\\') || /^[A-Za-z]:/.test(name) || parts.some(p => !p || p === '.' || p === '..' || p.includes('\u0000'))) throw new ManageError('needs-review', 409, '删除源清单需重新核对');
            let path = root, info;
            try {
                for (let i = 0; i < parts.length; i++) {
                    path = join(path, parts[i]); info = await lstat(path);
                    if (info.isSymbolicLink() || (i < parts.length - 1 ? !info.isDirectory() : !info.isFile())) throw new Error('changed source kind');
                }
                assertInside(root, realpathSync(path));
            } catch { throw new ManageError('stale-plan', 409, '预览源文件已变化，请重新预览'); }
            if (!Number.isSafeInteger(info.size) || info.size < 0) throw new ManageError('needs-review', 409, '文件大小需人工核对');
            files.push({ name, bytes: info.size });
        }
        const total = files.reduce((n, file) => n + file.bytes, 0);
        if (!Number.isSafeInteger(total) || total !== plan.totalBytes) throw new ManageError('stale-plan', 409, '文件大小已变化，请重新预览');
        return files;
    };
    const deletePreview = async (target, mode) => {
        let rows;
        try {
            await prepareSessions();
            rows = (await sessionController.list({}, AbortSignal.timeout(15000))).items;
            await bindPaperSessions(runtime.catalog, rows);
        } catch (error) {
            if (error instanceof CatalogError || isManageError(error)) throw error;
            throw new ManageError('session-unknown', 503, '暂时无法确认伴读会话状态，请稍后重试');
        }
        const plan = await runtime.service.planDelete({ [mode === 'paper' ? 'paperId' : 'collectionId']: mode === 'paper' ? target.paperId : target.collectionId, mode });
        if (plan.conflicts.length) {
            const extra = { conflicts: plan.conflicts };
            if (mode === 'empty-collection') Object.assign(extra, { entries: (await readdir(target.dirPath)).filter(name => !name.startsWith('.')), papers: plan.paperIds.map(paperId => ({ paperId, name: runtime.catalog.resolvePaper({ paperId }).name })), clearEndpoint: '/api/library/topic/clear', clearPlanEndpoint: '/api/library/topic/clear-plan' });
            throw new ManageError(mode === 'empty-collection' ? 'topic-not-empty' : 'conflict', 409, plan.conflicts.join('；'), extra);
        }
        const files = await sourceFileStats(plan), papers = [];
        for (const paperId of plan.paperIds) {
            const ref = runtime.catalog.resolvePaper({ paperId });
            const owned = mode === 'paper' ? plan : await runtime.service.planDelete({ paperId, mode: 'paper' });
            const names = new Set(owned.sourceFiles), paperFiles = files.filter(file => names.has(file.name));
            const sessions = listBoundPaperSessions(runtime.catalog, rows, paperId), zh = zhStatus(ref);
            papers.push({ paperId, collectionId: ref.collectionId, name: ref.name, files: paperFiles, totalBytes: paperFiles.reduce((n, file) => n + file.bytes, 0), sessions: { total: sessions.length, running: sessions.filter(row => row.running).length }, translation: { busy: zh.busy, hasZh: zh.zh, hasDual: zh.dual } });
        }
        return { ...plan, [mode === 'paper' ? 'paperId' : 'collectionId']: plan.entityId, ...(mode === 'paper' ? { collectionId: target.collectionId, sessions: papers[0].sessions, translation: papers[0].translation } : {}), topic: mode === 'paper' ? target.topic : target.segments.join('/'), name: target.name,
            files, filesCount: files.length, papers, papersCount: plan.paperCount, hidden: plan.hidden,
            notDeleted: ['伴读会话历史与稳定身份关联（保存在 dsh 会话库中）', '按稳定ID保存的摘要、备注及元数据', '库外原始来源文件'], ...(mode === 'clear-collection' ? { clearEndpoint: '/api/library/topic/clear' } : {}) };
    };
    const afterDelete = async (result) => {
        if (result.receipt?.status !== 'committed' || result.receipt.mode === 'paper') return result;
        const warnings = [];
        for (const collectionId of result.receipt.collectionIds) {
            const row = runtime.catalog.snapshot().collections[collectionId];
            if (!row) continue;
            // A receipt owns a UUID, not a reusable directory spelling. Check on replay AND
            // delayed first cleanup; no active owner still permits cleanup of the old v1 path.
            const ownsPath = () => !Object.entries(runtime.catalog.snapshot().collections).some(([id, current]) => id !== collectionId && current.status !== 'trashed' && current.segments.length === row.segments.length && current.segments.every((segment, i) => foldName(segment) === foldName(row.segments[i])));
            // CID policy cleanup remains safe even after another UUID reuses the old spelling.
            try { await disableCollectionAutomation(collectionId); }
            catch { warnings.push('automation-cleanup-needs-review'); }
            if (!ownsPath()) continue;
            workspaceCache.delete(join(dataDir, ...row.segments));
        }
        // The service receipt remains intact, including idempotency and postCommit state.
        return warnings.length ? { ...result, cleanupWarnings: warnings } : result;
    };
    const legacyDelete = async (body, mode) => {
        const target = deleteTarget(body, mode);
        if (mode !== 'paper') {
            const canonical = { collectionId: target.collectionId, name: target.name, topic: target.segments.join('/') };
            const currentName = value => typeof value === 'string' && (value === canonical.name || value === canonical.topic);
            const staleHint = Object.hasOwn(body, 'topic') && body.topic !== canonical.topic || Object.hasOwn(body, 'name') && !currentName(body.name);
            if (staleHint || (mode === 'clear-collection' || body.confirmName !== undefined) && !currentName(body.confirmName)) throw new ManageError('confirm-mismatch', 400, '请刷新预览后按当前库名称确认：' + canonical.topic, { canonical });
        }
        const plan = await deletePreview(target, mode);
        if (mode === 'clear-collection' && plan.papersCount === 0) throw new ManageError('bad-request', 400, '专题已为空，请使用删除空库', { clearEndpoint: '/api/library/delete-topic' });
        const result = await afterDelete(await runtime.service.applyDelete({ planId: plan.planId, operationId: body.operationId || randomUUID() }));
        return { ...result, ok: true, topic: plan.topic, name: plan.name, moved: result.files, deleted: result.files, movedFiles: result.receipt.movedFiles, movedHidden: result.receipt.movedHidden, cleared: result.receipt.cleared,
            ...(mode === 'paper' ? { sessions: plan.sessions } : { detachedSessions: plan.papers.reduce((n, paper) => n + paper.sessions.total, 0), archivedSessionsNote: true }) };
    };
    const queueStatus = async () => {
        const q = requireQueue(), finished = [];
        for (const item of q.snapshot().items) {
            if (!['done', 'skipped'].includes(item.status)) continue;
            try { if ((await translationHealth(safeLibraryRef(item),{targetLang:item.targetLang})).state === 'translated') finished.push(item.id); } catch { /* Retain unverified historical records. */ }
        }
        q.removeVerifiedFinished(finished);
        const snapshot = q.snapshot();
        for (const item of snapshot.items) {
            if (item.status !== 'running') continue;
            try { Object.assign(item, zhStatus({...safeLibraryRef(item),targetLang:item.targetLang})); } catch { /* Failed references are handled by execution. */ }
        }
        return snapshot;
    };
    let activity = 0, pickerOpen = false, migrationJob, migrationAbort;
    let progress = { phase: 'idle', completedBytes: 0, totalBytes: 0, files: 0, source: '', target: '', message: '' };
    const isActiveJob = job => ['queued','running'].includes(job.status);
    const queueInUse = state => state.items.some(item => item.status === 'running' || !state.paused && item.status === 'queued');
    const unavailable = message => { throw new ManageError('data-directory-busy', 409, message); };
    async function assertQuiet() {
        const gate = runtime.gate.snapshot();
        if (gate.clients.length || gate.operations.length)
            unavailable('请先保存并关闭所有文献阅读页，等待笔记同步完成后再迁移。');
        if (activity || libraryOwner.calls || zotero.busy || creating.size)
            unavailable('文献库正在使用中，请等待当前操作结束后重试。');
        if (queueInUse(requireQueue().snapshot()) || (await runtime.enrichment.jobs({})).some(isActiveJob))
            unavailable('可先暂停翻译队列，请等待正在运行的翻译、摘要或命名任务完成后再迁移。');
        let sessions;
        try { sessions = (await sessionController.list({}, AbortSignal.timeout(15000))).items; }
        catch { unavailable('暂时无法确认关联会话状态，请稍后重试。'); }
        const bindings = runtime.catalog.snapshot().sessionBindings;
        if (!Array.isArray(sessions) || sessions.some(s => s.running && (bindings[s.sessionId] || s.sessionId?.startsWith('dpr-'))))
            unavailable('请等待文献对话结束后再迁移。');
    }
    async function migrateLibrary(target, signal) {
        const previous = activeDataDir;
        const original = { runtime, queue, automation };
        let next, committed = false;
        try {
            await Promise.all([runtime.ready, automationReady]);
            await assertQuiet();
            // Quiesce the poller without discarding the queue, user settings or
            // reader state. Existing calls are drained before the journal lease.
            clearInterval(automation.timer);
            automation.timer = null;
            await automation.tail;
            await adapters.pauseActivities?.();
            const scanning = displayScan;
            displayScan = undefined;
            await scanning?.promise;
            await assertQuiet();
            signal.throwIfAborted();
            const revision = runtime.catalog.snapshot().revision;
            const result = await migrateDataDirectory(previous, target, {
                signal, queueLock: queue.owner,
                onProgress(update) { progress = { ...progress, ...update }; },
                async prepare(result) {
                    signal.throwIfAborted();
                    const fresh = await reloadRuntime(result.path, { previous, target: result.path, migrated: true, result });
                    next = { runtime: fresh };
                    Object.assign(next, await rebuildBundle(result.path, fresh));
                    installSessionInspector(fresh);
                    fresh.setTranslationRulesProvider(() => next.automation.getRules());
                    fresh.setTranslationGlobalProvider(() => next.automation.getGlobalRule());
                    if (next.automationError || next.automation.corrupt || fresh.catalog.snapshot().revision !== revision
                        || fresh.discovery?.snapshot?.().initialized === false || queueInUse(next.queue.snapshot()))
                        throw new DataDirError('DATA_DIR_VERIFY_FAILED');
                    await inspectHealth(result.path);
                    await assertQuiet();
                },
                async commit(result) {
                    // The verified root is durable before publishing the new
                    // service references. No await between the in-memory swaps.
                    const record = await publishDataLocation(config.dataDir, profileHome, previous, result.path, signal);
                    previousRoots = record.previous;
                    activeDataDir = dataDir = libraryOwner.dataDir = result.path;
                    runtime = libraryOwner.runtime = next.runtime;
                    sessionsReady = undefined;
                    workspaceCache.clear();
                    queue = next.queue;
                    automation = next.automation;
                    automationReady = next.automationReady;
                    automationError = next.automationError;
                    translateConfigHome = next.translateConfigHome;
                    committed = true;
                },
            });
            await stopOldBundleAfterCommit(original, { previous, target: result.path, migrated: true });
            await refreshTranslateRouter();
            try { await adapters.onDataDirectoryChanged?.({ previous, target: result.path, migrated: true }); } catch {}
            progress = { ...progress, target: result.path, phase: 'done', message: '迁移和校验已完成，原目录保留为备份。' };
        } catch (error) {
            if (next && !committed) await stopBundle(next).catch(() => {});
            progress = { ...progress, phase: committed ? 'done' : 'failed',
                message: committed ? '已切换到新目录，请重新检查目录状态。'
                    : (isManageError(error) ? error.message : migrationError(error)) + (next ? ' 已保留目标副本，重试时请选择新的空文件夹。' : '') };
        } finally {
            try { await adapters.resumeActivities?.(); } catch {}
            dataOperation = libraryOwner.busy = false;
            if (!disposed) {
                if (!automationError) automation.start();
                queue?.kick();
            }
        }
    }
    const dispatch = async (req, res, url) => {
        const sub = url.pathname.slice('/paper-reader'.length); // '' | '/' | '/api/...'
        if ((req.method === 'POST' || req.method === 'DELETE') && req.headers.origin && req.headers.origin !== `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}`
            && !(req.headers.origin === 'null' && hasUiCapability(req))) throw new ManageError('origin', 403, '请从当前工作台执行操作');
        if(sub==='/zotero' && req.method==='GET'){
            const page=(await readFile(new URL('../reader/zotero.html',import.meta.url),'utf8')).replace('__DPR_UI_CSRF__',uiCsrf||'');
            res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
                'content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"});
            res.end(page);return;
        }
        if(sub==='/api/zotero'&&req.method==='POST'){
            const input=await readBody(req,32*1024);
            uiConfirmation(req,{confirmCosts:true},true);
            res.setHeader('cache-control','no-store');
            if(input.op==='auto')throw new ManageError('invalid',400,'未知操作');
            try{json(res,200,await zotero.run(input));}
            catch(e){if(e instanceof ZoteroError)throw new ManageError('zotero',400,e.message);throw e;}
            return;
        }
        if (sub === '/api/data-directory' && req.method === 'GET') {
            const owner=runtime, directory=activeDataDir;
            await owner.ready;
            const health=await inspectHealth(directory);
            if(owner!==runtime)throw new ManageError('stale-library',409,'文献库已切换，请刷新');
            const library=owner.catalog.snapshot(), entries=Object.values(library.papers);
            const active=entries.filter(row=>row.status==='active');
            const counts={literature:active.length, collections:owner.catalog.listCollections().length,
                missing:entries.filter(row=>row.status==='missing').length,
                sessions:Object.values(library.sessionBindings).filter(id=>library.papers[id]?.status==='active').length,
                queue:queue?.snapshot().items.filter(row=>['queued','running'].includes(row.status)).length??null};
            json(res,200,{...health,literatureCount:counts.literature,counts,pluginVersion,backup:previousRoots[0],migration:progress,operation:dataOperation?'busy':'idle'});return;
        }
        if (sub === '/api/data-directory/progress' && req.method === 'GET') {
            res.setHeader('cache-control', 'no-store');
            json(res, 200, progress);
            return;
        }
        if (sub.startsWith('/api/data-directory/') && req.method === 'POST') {
            const body = await readBody(req, 32 * 1024);
            uiConfirmation(req, { confirmCosts: true }, true);
            if(engineJob?.state==='running')unavailable('请先等待 PDF 引擎准备完成。');
            if (dataOperation || pickerOpen || disposed) unavailable('正在处理数据目录，请稍后再试。');
            if (sub === '/api/data-directory/choose') {
                pickerOpen = true;
                try { json(res, 200, { path: await (adapters.chooseDataDirectory || chooseDataDirectory)() }); }
                catch { throw new ManageError('data-picker', 503, '无法打开文件夹选择器，请手动填写本地绝对路径。'); }
                finally { pickerOpen = false; }
                return;
            }
            // No unchecked "switch" to an unrelated library. It would bypass
            // migration validation and could expose another library's histories.
            if (sub !== '/api/data-directory/migrate' || body.confirmMigration !== true || typeof body.path !== 'string' || !body.path.trim())
                throw new ManageError('data-directory-input', 400, '请选择目标空文件夹并确认迁移。');
            if (body.source !== activeDataDir) unavailable('文献目录已变化，请重新检查后再试。');
            if (libraryOwner.calls || zotero.busy) unavailable('请等待当前文献操作完成后重试。');
            dataOperation = libraryOwner.busy = true;
            progress = { phase: 'checking', source: activeDataDir, target: body.path.trim(), totalBytes: 0, completedBytes: 0, files: 0, message: '' };
            migrationAbort = new AbortController();
            migrationJob = migrateLibrary(progress.target, migrationAbort.signal);
            json(res, 202, progress);
            return;
        }
        if (sub.startsWith('/api/')) await runtime.ready;
        if (['/paper-details.html', '/reader-sync.js'].includes(sub) && req.method === 'GET') {
            let body = await readFile(new URL('../reader' + sub, import.meta.url));
            if (sub === '/paper-details.html') {
                const html = body.toString('utf8');
                body = Buffer.from(html.includes('__DPR_UI_CSRF__') ? html.replace('__DPR_UI_CSRF__', uiCsrf || '')
                    : html.replace('</head>', `<meta name="dpr-ui-csrf" content="${uiCsrf || ''}"></head>`), 'utf8');
            }
            res.writeHead(200, { 'content-type': sub.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'referrer-policy': 'same-origin' }); res.end(body); return;
        }
        if(sub==='/api/pdf-engine' && ['GET','POST'].includes(req.method)){
            res.setHeader('cache-control','no-store');
            if(req.method==='POST'){
                uiConfirmation(req,{confirmCosts:true},true);
                const body=await readBody(req,2048);
                if(body.confirmed!==true||companion.snapshot().state==='unsupported')
                    throw new ManageError('confirmation-required',403,'请从 Windows 桌面版确认准备引擎。');
                preparePdf();
            }
            json(res,200,engineJob||{state:companion.snapshot().state==='unsupported'?'unsupported':'idle',
                message:hasAnnotationEngine(engineDataDir)?'检测到本机 Python 环境，可检查或补齐组件。':'阅读和批注可直接使用。导出带批注 PDF 或整篇翻译时，可准备本机引擎。'});
            return;
        }
        if(sub==='/api/window-setup' && ['GET','POST'].includes(req.method)){
            res.setHeader('cache-control','no-store');
            if(req.method==='GET'){json(res,200,companion.snapshot());return;}
            uiConfirmation(req,{confirmCosts:true},true);
            const body=await readBody(req,2048);
            json(res,200,await companion.command(body));return;
        }
        if(sub==='/api/chat-context' && ['GET','POST'].includes(req.method)){
            res.setHeader('cache-control','no-store');
            if(!chat){json(res,200,{enabled:false});return;}
            const input=req.method==='POST'?await readBody(req,128*1024):Object.fromEntries(url.searchParams);
            if(req.method==='POST')uiConfirmation(req,{confirmCosts:true},true);
            const id=input.sessionId??'';
            if(typeof id!=='string')throw new ManageError('invalid',400,'请选择对话');
            if(id){
                const owner=runtime;
                if(!input.paperId||owner.catalog.snapshot().sessionBindings[id]!==input.paperId)
                    throw new ManageError('session-mismatch',409,'请从本篇对话重新进入。');
                if(req.method==='POST'){
                    const found=(await listPaperSessions(resolvePaper(dataDir,{paperId:input.paperId}))).find(s=>s.sessionId===id);
                    if(!found||owner!==runtime||found.running)throw new ManageError('session-busy',409,'请等待回复完成后再修改本篇设置。');
                    if(input.policy?.mode!=='workflow'&&adapters.presetServices?.()){
                        const entry=await adapters.presetServices().query.observeSession(id);
                        try{
                            const preset=entry.projections?.values?.agentPreset??entry.header?.agentPreset;
                            if(preset && preset!=='standard')throw new ManageError('preset-special',409,'独立角色和工具预设由 DSH 管理。请先切换到标准模式，已发送消息时请新建标准会话。');
                        }finally{entry[Symbol.dispose]?.()}
                    }
                }
            }
            if(req.method==='POST')chat.save(id,input.policy);
            json(res,200,chat.describe(id));return;
        }
        if (sub === '/api/library/tree' && req.method === 'GET') { json(res, 200, await runtime.service.listTree()); return; }
        if (sub === '/api/library/manage' && req.method === 'POST') {
            const body = await readBody(req, 256 * 1024); let result;
            switch (body.action) {
                case 'list': result = await runtime.service.listTree(); break;
                case 'create_collection': result = await runtime.service.createCollection(body, 'manual'); break;
                case 'update_collection':
                    if (body.planId !== undefined) {
                        if (typeof body.collectionId !== 'string') throw new ManageError('bad-reference', 400, '请选择要改名的文献库');
                        await prepareSessions();
                        result = await runtime.service.applyRename({ collectionId: body.collectionId, planId: body.planId, operationId: body.operationId });
                    } else result = await runtime.service.updateCollection(body, 'manual');
                    break;
                case 'import_pdfs': result = await runtime.service.importPdfs(body, 'manual'); break;
                case 'get_paper': { const value = await runtime.service.getDetails(body); result = { ...value, entity: publicEntity(value.entity) }; break; }
                case 'update_paper': result = await runtime.service.updateDetails(body, 'manual'); break;
                case 'plan_enrichment': result = { plan: await runtime.enrichment.plan(body) }; break;
                case 'run_enrichment': uiConfirmation(req, body); result = { job: await runtime.enrichment.run(body, runtime.createUiAuthorization('run', body)) }; break;
                case 'set_automation': {
                    const current = await runtime.enrichment.getAutomation();
                    if(body.preferences!==undefined && !hasUiCapability(req))throw new ManageError('authorization-required',403,'设置页面已过期，请重新打开');
            if (body.autoSummary === true && !current.autoSummary || body.autoName === true && !current.autoName) uiConfirmation(req, body);
                    result = { automation: await runtime.enrichment.setAutomation(body, runtime.createUiAuthorization('set-automation', body)) }; break;
                }
                case 'job_status': result = { jobs: await runtime.enrichment.jobs(body.paperId === undefined ? {} : { paperId: body.paperId }) }; break;
                default: throw new ManageError('action', 400, '文献管理操作无效');
            }
            json(res, 200, { action: body.action, result }); return;
        }
        if (sub === '/api/library/collections' && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024);
            json(res, 200, await runtime.service.createCollection({ ...(body.parentId === undefined ? {} : { parentId: body.parentId }), name: body.name, ...(body.note === undefined ? {} : { note: body.note }), operationId: body.operationId }, 'manual')); return;
        }
        if (sub === '/api/library/details' && ['GET', 'POST'].includes(req.method)) {
            const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, 256 * 1024);
            if (req.method === 'POST') { json(res, 200, await runtime.service.updateDetails(body, 'manual')); return; }
            const result = await runtime.service.getDetails(body);
            json(res, 200, { ...result, entity: publicEntity(result.entity), endpoint: await runtime.endpointInfo(), automation: await runtime.enrichment.getAutomation(), jobs: result.kind === 'paper' ? await runtime.enrichment.jobs({ paperId: result.entity.paperId }) : [] }); return;
        }
        if (sub === '/api/library/details/apply-candidate' && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024);
            const metadata = await runtime.withPaperWrite(body.paperId, () => applyPaperCandidate(dataDir, body.paperId, { revision: body.revision, operationId: body.operationId }));
            json(res, 200, { metadata }); return;
        }
        if (sub === '/api/library/changes/plan' && req.method === 'POST') {
            await prepareSessions();
            json(res, 200, { plan: await runtime.service.planRename(await readBody(req, 128 * 1024)) }); return;
        }
        if (sub === '/api/library/changes/delete' && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024);
            if (url.searchParams.size || Object.keys(body).length !== 2 || !['planId', 'operationId'].every(key => Object.hasOwn(body, key) && typeof body[key] === 'string' && body[key].length > 0)) throw new ManageError('bad-request', 400, '统一删除入口只接受 planId 与 operationId');
            await prepareSessions();
            json(res, 200, await afterDelete(await runtime.service.applyDelete(body))); return;
        }
        if (sub === '/api/library/changes/apply' && req.method === 'POST') {
            await prepareSessions();
            json(res, 200, await runtime.service.applyRename(await readBody(req, 128 * 1024))); return;
        }
        if (sub === '/api/enrichment/plan' && req.method === 'POST') {
            json(res, 200, { plan: await runtime.enrichment.plan(await readBody(req, 128 * 1024)) }); return;
        }
        if (sub === '/api/enrichment/run' && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024); uiConfirmation(req, body);
            json(res, 200, { job: await runtime.enrichment.run(body, runtime.createUiAuthorization('run', body)) }); return;
        }
        if (sub === '/api/enrichment/missing' && req.method === 'GET') {
            const owner=runtime, dir=dataDir, papers=[];
            const latest=new Map((await owner.enrichment.jobs()).map(j=>[j.paperId,j]));
            const rows=owner.catalog.listPapers();
            for(let i=0;i<rows.length;i+=8){
                if(owner!==runtime)throw new ManageError('stale-library',409,'目录已更改，请重新检查');
                const group=await Promise.all(rows.slice(i,i+8).map(async ({paperId})=>{
                    const job=latest.get(paperId);
                    if(['running','queued'].includes(job?.status))return;
                    let ref;
                    try {ref=owner.catalog.resolvePaper({paperId});}catch{return;}
                    const m=await readPaperMetadata(dir,paperId);
                    const features=[];
                    if(!m.summary.text.trim())features.push('summary');
                    if(!Object.values(m.bibliography||{}).some(Boolean))features.push('name');
                    if(features.length)return {paperId,topic:ref.topic,name:ref.name,features,status:job?.status};
                }));
                papers.push(...group.filter(Boolean));
            }
            json(res,200,{papers});return;
        }
        if (sub === '/api/enrichment/fill' && req.method === 'POST') {
            const body = await readBody(req, 8192); uiConfirmation(req, body, true);
            const job = await runtime.enrichment.fillMissing(body, runtime.createUiAuthorization('fill', body));
            json(res, 200, { job }); return;
        }
        if (sub === '/api/enrichment/retry' && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024); uiConfirmation(req, body);
            json(res, 200, { job: await runtime.enrichment.retry(body, runtime.createUiAuthorization('retry', body)) }); return;
        }
        if (sub === '/api/enrichment/jobs' && req.method === 'GET') {
            json(res, 200, { jobs: await runtime.enrichment.jobs(Object.fromEntries(url.searchParams)) }); return;
        }
        if (sub === '/api/enrichment/automation' && ['GET', 'POST'].includes(req.method)) {
            if (req.method === 'GET') { json(res, 200, { automation: await runtime.enrichment.getAutomation() }); return; }
            const body = await readBody(req, 128 * 1024), current = await runtime.enrichment.getAutomation();
            if(body.preferences!==undefined && !hasUiCapability(req))throw new ManageError('authorization-required',403,'设置页面已过期，请重新打开');
            if (body.autoSummary === true && !current.autoSummary || body.autoName === true && !current.autoName) uiConfirmation(req, body);
            json(res, 200, { automation: await runtime.enrichment.setAutomation(body, runtime.createUiAuthorization('set-automation', body)) }); return;
        }
        if (sub.startsWith('/api/readers/') && req.method === 'POST') {
            const action = sub.slice('/api/readers/'.length), body = await readBody(req, 128 * 1024);
            if (!['register', 'heartbeat', 'ack', 'unregister'].includes(action)) throw new ManageError('not-found', 404, '阅读器接口不存在');
            if (action === 'register') runtime.catalog.resolvePaper({ paperId: body.paperId });
            json(res, 200, runtime.gate[action](body)); return;
        }
        if ((sub === '' || sub === '/') && req.method === 'GET') {
            // no-cache：桌面端 webview 无法强刷（README 里浏览器 Cmd+Shift+R 的建议对桌面端
            // 无效），不带缓存头时升级插件后用户会一直看到缓存的旧阅读器页面（实测空白 bug
            // 「修了还在」正是这个）。版本号注入供用户截图反馈时一眼对版本。
            const dock = url.searchParams.get('dock') === '1';
            let html = (await readFile(readerHtml)).toString('utf8').replaceAll('__DPR_VERSION__', pluginVersion)
                .replace('__DPR_ANNOTATIONS__', 'ready');
            if (dock) html = html.includes('__DPR_UI_CSRF__') ? html.replace('__DPR_UI_CSRF__', uiCsrf || '')
                : html.replace('</head>', `<meta name="dpr-ui-csrf" content="${uiCsrf || ''}"></head>`);
            else html = html.replace('__DPR_UI_CSRF__', '');
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-length': Buffer.byteLength(html),
                'cache-control': dock ? 'no-store' : 'no-cache',
                'referrer-policy': 'same-origin',
            });
            res.end(html);
            return;
        }
        // 阅读器静态资源（本地 vendor 的 pdf.js 等；拒绝路径穿越）
        if (sub.startsWith('/vendor/') && req.method === 'GET') {
            const name = sub.slice('/vendor/'.length);
            if (!/^[\w.-]+$/.test(name)) {
                json(res, 400, { error: 'bad asset name' });
                return;
            }
            const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
                // 字体（vendored KaTeX 的 woff2 就靠这条；不给对 MIME 时某些浏览器会拒绝 @font-face）
                '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
            try {
                const body = await readFile(new URL(name, readerVendorDir));
                const ext = name.slice(name.lastIndexOf('.'));
                const type = mime[ext] ?? 'application/octet-stream';
                // 只有文本类才追加 charset：给 font/woff2 这类二进制资源加 `; charset=utf-8` 是错的
                // （实测 font/woff2 被浏览器按未知类型处理的风险；见 test/reader-vendor-http.test.mjs）
                const texty = type.startsWith('text/') || type === 'application/json';
                res.writeHead(200, { 'content-type': texty ? type + '; charset=utf-8' : type, 'content-length': body.length, 'cache-control': 'no-cache' });
                res.end(body);
            }
            catch {
                json(res, 404, { error: 'not found' });
            }
            return;
        }
        if (sub === '/api/library/order' && req.method === 'POST') {
            if (url.searchParams.size) throw new ManageError('bad-request', 400, '排序请求不接受查询参数');
            const body = await readBody(req, 128 * 1024);
            const allowed = body.kind === 'collection'
                ? ['kind', 'parentId', 'orderedIds', 'expectedRevision', 'operationId']
                : body.kind === 'paper' ? ['kind', 'collectionId', 'orderedIds', 'expectedRevision', 'operationId'] : [];
            if (!allowed.length || Object.keys(body).some(k => !allowed.includes(k))
                || !Array.isArray(body.orderedIds) || typeof body.expectedRevision !== 'string'
                || typeof body.operationId !== 'string' || !body.operationId
                || body.kind === 'collection' && body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== 'string'
                || body.kind === 'paper' && typeof body.collectionId !== 'string')
                throw new ManageError('bad-request', 400, '排序请求字段无效');
            if (body.kind === 'collection') await runtime.catalog.reorderCollections({ parentId: body.parentId ?? null, orderedIds: body.orderedIds, expectedRevision: body.expectedRevision, operationId: body.operationId });
            else await runtime.catalog.reorderPapers(body);
            json(res, 200, await displaySnapshot());
            return;
        }
        if (sub === '/api/library' && req.method === 'GET') {
            if(url.searchParams.get('view')==='summary'){
                res.setHeader('cache-control','no-store');
                json(res,200,await displaySnapshot());return;
            }
            json(res, 200, { topics: listTopics(dataDir), ...(await librarySnapshot()) });
            return;
        }
        if (sub === '/api/automation' && ['GET', 'POST'].includes(req.method)) {
            const service = await requireAutomation();
            if (req.method === 'POST') {
                const body = await readBody(req, 32 * 1024);
                if (['languages','ignore','restore'].includes(body.action)) {
                    if (service.corrupt) throw new ManageError('automation-unavailable',503,'自动翻译配置需要人工核对，原文件已保留');
                    if (body.action === 'languages') {
                        if (!body.sourceLang || !body.targetLang) throw new ManageError('language',400,'请选择原文与译本语言');
                        uiConfirmation(req,body);
                        await service.setLanguages(requestedLanguages(body));
                    } else {
                        uiConfirmation(req,{confirmCosts:true});
                        try { await service.setIgnored(body.paperIds, body.action === 'ignore'); }
                        catch { throw new ManageError('automation-input',400,'忽略名单未保存，请刷新后检查所选文献'); }
                    }
                    json(res,200,service.snapshot());return;
                }
                if (body.action !== undefined) {
                    if (body.action !== 'dismiss-legacy' || Object.keys(body).some(key => !['action', 'id'].includes(key))
                        || body.id !== undefined && (typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id)))
                        throw new ManageError('automation-input', 400, '请选择有效历史提示');
                    if (service.corrupt) throw new ManageError('automation-unavailable', 503, '自动翻译配置需要人工核对，原文件已保留');
                    try { await service.dismissLegacy(body.id === undefined ? {} : { id: body.id }); }
                    catch (error) { if (service.corrupt) throw new ManageError('automation-unavailable', 503, '历史提示未保存，请检查后再试'); throw new ManageError('automation-input', 400, '历史提示已变化，请刷新后再试'); }
                    json(res, 200, service.snapshot()); return;
                }
                const global = body.scope === 'global';
                if (body.path || typeof body.enabled !== 'boolean' || body.scope !== undefined && !global
                    || global && (body.collectionId !== undefined || body.topic !== undefined)
                    || !global && body.collectionId === undefined && typeof body.topic !== 'string') {
                    throw new ManageError('automation-input', 400, '请选择有效文献库和开关状态');
                }
                if (service.corrupt) throw new ManageError('automation-unavailable', 503, '自动翻译配置需要人工核对，原文件已保留');
                if (body.enabled) {
                    if (body.confirmCosts !== true) throw new ManageError('automation-confirm', 400, '开启自动翻译前请确认后续 API 费用');
                    uiConfirmation(req, body);
                }
                if (global) await service.setGlobal(body.enabled);
                else {
                    const collections = runtime.catalog.snapshot().collections;
                    const retired = !body.enabled && typeof body.collectionId === 'string' && Object.hasOwn(collections, body.collectionId) ? collections[body.collectionId] : null;
                    const collection = retired || runtime.catalog.resolveCollection(body.collectionId !== undefined ? { collectionId: body.collectionId } : { topic: body.topic });
                    await service.setCollection(collection.collectionId, body.enabled);
                }
            }
            json(res, 200, service.snapshot()); return;
        }
        if (sub === '/api/library/location' && req.method === 'POST') {
            const body = await readBody(req, 32 * 1024);
            if (body.path || !['path', 'open-folder', 'reveal'].includes(body.action)) throw new ManageError('location-input', 400, '请选择文献库内的专题或文献');
            const paper = body.paperId || body.name !== undefined ? safeLibraryRef(body) : null;
            const collection = paper ? null : runtime.catalog.resolveCollection({ collectionId: body.collectionId || runtime.catalog.listCollections().find(c => foldName(c.segments.join('/')) === foldName(String(body.topic || '')))?.collectionId });
            const dir = paper ? dirname(paper.pdfPath) : collection.dirPath;
            const target = paper ? paper.pdfPath : dir;
            if (body.action !== 'path') {
                const reveal = body.action === 'reveal' && paper !== null;
                const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
                const args = process.platform === 'win32' ? (reveal ? ['/select,', target] : [dir])
                    : process.platform === 'darwin' ? (reveal ? ['-R', target] : [dir]) : [dir];
                await new Promise((resolveOpen, reject) => {
                    const child = spawn(command, args, { shell: false, windowsHide: false, detached: true, stdio: 'ignore' });
                    child.once('error', () => reject(new ManageError('location-open', 503, '无法打开文件管理器，请复制路径后手动打开')));
                    child.once('spawn', () => { child.unref(); resolveOpen(); });
                });
            }
            json(res, 200, { ok: true, path: target }); return;
        }
        if (sub === '/api/library/workspaces' && req.method === 'GET') {
            const paths = [];
            for (const collection of runtime.catalog.listCollections()) {
                try {
                    paths.push(runtime.catalog.resolveCollection({ collectionId: collection.collectionId }).dirPath);
                    for (const old of previousRoots) paths.push(join(old, ...collection.segments));
                } catch { /* Keep unavailable identities in the catalog for review. */ }
            }
            json(res, 200, { paths });
            return;
        }
        if (sub === '/batch' && req.method === 'GET') {
            const html = (await readFile(new URL('../reader/batch.html', import.meta.url), 'utf8')).replace('__DPR_UI_CSRF__', uiCsrf || '');
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin' });
            res.end(html); return;
        }
        if (sub === '/api/translation-queue' && req.method === 'GET') {
            json(res, 200, await queueStatus()); return;
        }
        if (sub === '/api/translation-queue' && req.method === 'POST') {
            const body = await readBody(req, 256 * 1024), q = requireQueue();
            try {
                if (body.action === 'enqueue') {
                    if (!Array.isArray(body.papers) || !body.papers.length || body.papers.length > 500) throw new Error();
                    const refs = body.papers.map(safeLibraryRef);
                    const receipt = await enqueueChecked(refs,true,{sourceLang:body.sourceLang,targetLang:body.targetLang,force:body.force});
                    json(res,200,{...await queueStatus(),...receipt});return;
                } else if (body.action === 'pause') q.pause();
                else if (body.action === 'resume') q.resume();
                else if (body.action === 'retry') {
                    const item = q.snapshot().items.find(i => i.id === body.id && i.status === 'failed');
                    if (!item) throw new Error();
                    const health = await translationHealth(safeLibraryRef(item),{targetLang:item.targetLang});
                    if (!['missing', 'translated'].includes(health.state)) throw new ManageError('translation-review', 409, '已有译本需要核对，未自动覆盖');
                    q.retry(body.id);
                }
                else if (body.action === 'retry-failed') {
                    const failed = q.snapshot().items.filter(i => i.status === 'failed');
                    const unsafe = [];
                    for (const item of failed) {
                        const health = await translationHealth(safeLibraryRef(item),{targetLang:item.targetLang});
                        if (!['missing', 'translated'].includes(health.state)) unsafe.push(`${item.topic} / ${item.name}`);
                    }
                    if (unsafe.length) throw new ManageError('translation-review', 409, `以下失败任务当前译本状态需要人工核对：${unsafe.join('、')}`);
                    q.retryFailed();
                }
                else if (body.action === 'clear-failed') q.clearFailed();
                else if (body.action === 'clear-finished') await queueStatus();
                else throw new Error();
            } catch (err) {
                if (isManageError(err)) throw err;
                throw new ManageError('queue-action', 400, '队列操作失败，请检查所选文献和任务状态');
            }
            json(res, 200, await queueStatus()); return;
        }
        /* DPR_INK_ROUTE_START */
        if (sub === '/api/ink' && ['GET', 'POST'].includes(req.method)) {
            if (req.method === 'POST' && req.headers?.origin) {
                const expectedOrigin = `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}`;
                if (req.headers.origin !== expectedOrigin) throw new ManageError('origin', 403, '请从当前工作台页面保存墨迹');
            }
            const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, 12 * 1024 * 1024);
            const variant = body.variant || 'orig';
            checkVariant(variant);
            const ref = safeLibraryRef(body);
            if (req.method === 'POST' && zhStatus(ref).busy) throw new ManageError('busy', 409, '文献正在翻译，请完成后保存墨迹');
            const operation = async (ref) => {
                const pdfPath = pdfVariantPath(ref, variant === 'orig' ? null : variant);
                if (!existsSync(pdfPath)) throw new ManageError('not-found', 404, '当前 PDF 版本不存在');
                assertInside(realDataDir(dataDir), realpathSync(pdfPath));
                if (lstatSync(pdfPath).isSymbolicLink()) throw new ManageError('symlink', 400, '请使用文献库内的实际 PDF 文件');
                try {
                    const target = { ...ref, pdfPath };
                    const result = req.method === 'GET' ? await readInk(target) : await writeInk(target, { revision: body.revision, document: body.document });
                    json(res, 200, result);
                } catch (error) {
                    const code = ['invalid', 'conflict', 'io'].includes(error?.code) ? error.code : 'io';
                    const message = code === 'conflict' ? '墨迹已在其他窗口更新，请导出当前草稿后重新打开文献' : code === 'invalid' ? '墨迹数据校验失败，已保留原文件' : '墨迹保存或读取失败，已保留当前数据，请稍后重试';
                    json(res, code === 'conflict' ? 409 : code === 'invalid' ? 400 : 500, { error: message, code });
                }
            };
            if (req.method === 'GET') await runtime.withPaperWrite(ref.paperId, operation);
            else await runtime.withPaperWrite(ref.paperId, current => withInflight(`topic\u0000${current.topic}`, res, () => withInflight(current.paperId, res, () => operation(current))));
            return;
        }
        /* DPR_INK_ROUTE_END */
        if (sub==='/api/annotations/export' && req.method==='POST'){
            uiConfirmation(req,{confirmCosts:true},true);
            const body=await readBody(req,16384),ref=safeLibraryRef(body);
            const variant=body.variant||'orig';
            checkVariant(variant);
            if(!hasAnnotationEngine(engineDataDir))throw new ManageError('engine-missing',409,'请在工作台设置 → 翻译与解析 → PDF 解析中准备导出引擎。日常批注可继续使用。');
            const bytes=await runtime.withPaperWrite(ref.paperId,async current=>{
                const pdfPath=pdfVariantPath(current,variant==='orig'?null:variant);
                assertInside(realDataDir(dataDir),realpathSync(pdfPath));
                const record={...current,pdfPath,variant};
                const book=await notebookAnnotations(record,dataDir,{action:'read'});
                if(book.error||!book.items?.length||body.version!==book.version)throw new ManageError('conflict',409,'批注已变化或为空，请重新打开文献核对。');
                const {exportAnnotatedPdf}=await import('./pdf-annotations.js');
                try{return await exportAnnotatedPdf(record,dataDir,book.items,annotationEngine(engineDataDir));}
                catch{throw new ManageError('annotation-export',422,'导出失败，请核对加密、签名和 PDF 引擎。文献库内批注已保留。');}
            });
            res.writeHead(200,{'content-type':'application/pdf','content-length':bytes.length,'cache-control':'no-store','content-disposition':'attachment; filename="annotated.pdf"'});
            res.end(bytes);return;
        }
        if (sub === '/api/annotations' && ['GET', 'POST'].includes(req.method)) {
            const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(req, 2 * 1024 * 1024);
            const variant = body.variant || 'orig';
            checkVariant(variant);
            const ref = safeLibraryRef(body);
            if (req.method === 'POST' && zhStatus(ref).busy) throw new ManageError('busy', 409, '文献正在翻译，请完成后保存批注');
            if (req.method === 'POST' && !['upsert', 'delete'].includes(body.action)) throw new ManageError('action', 400, '批注操作无效');
            const result = await runtime.withPaperWrite(ref.paperId, async current => {
                const pdfPath = pdfVariantPath(current, variant === 'orig' ? null : variant);
                if (!existsSync(pdfPath)) throw notFound('当前 PDF 版本不存在');
                assertInside(realDataDir(dataDir), realpathSync(pdfPath));
                if (lstatSync(pdfPath).isSymbolicLink()) throw new ManageError('symlink', 400, '请使用文献库内的实际 PDF 文件');
                return notebookAnnotations({ ...current, pdfPath, variant }, dataDir, req.method === 'GET' ? { action: 'read' } : body);
            });
            json(res, result.error ? result.code === 'conflict' ? 409 : 400 : 200, result); return;
        }
        // 新建专题（目录）。校验与 upload / rename 的 to 侧同一套（validateName：边界 + 命名规范），
        // 保证「能创建的必然能删除/改名」（PR-1 的创建/删除对称原则；创建走 inline 正则时，
        // `.hidden`/超长/含控制字符的名字都能被创建，却是删不掉的孤儿）。
        if (sub === '/api/library/topic' && req.method === 'POST') {
            const body = (await readBody(req));
            try {
                const name = validateName(body.name, 'topic');
                const existing = runtime.catalog.listCollections().find(c => c.parentId === null && foldName(c.name) === foldName(name));
                const entity = existing || (await runtime.service.createCollection({ parentId: null, name, operationId: body.operationId || randomUUID() }, 'manual')).entity;
                json(res, 200, { ok: true, topic: entity.name, collectionId: entity.collectionId });
            }
            catch (err) {
                if (!manageFail(res, err))
                    throw err;
            }
            return;
        }
        // 上传 PDF 到专题（raw body；文件名/专题走 header，避免 multipart 解析。
        // header 值不允许非 Latin-1 字符，中文一律 encodeURIComponent 编码传输，这里解码）
        if (sub === '/api/library/upload' && req.method === 'POST') {
            const topic = decodeHdr(req.headers['x-dpr-topic']), filename = decodeHdr(req.headers['x-dpr-name']);
            const collectionId = decodeHdr(req.headers['x-dpr-collection-id']);
            if (typeof filename !== 'string' || !/\.pdf$/i.test(filename)) throw new ManageError('bad-request', 400, '请提供 PDF 文件名');
            const stem = filename.slice(0, -4); validatePaperStem(stem);
            const collection = collectionId ? runtime.catalog.resolveCollection({ collectionId }) : runtime.catalog.listCollections().find(c => foldName(c.segments.join('/')) === foldName(String(topic || '')));
            if (!collection) throw new ManageError('not-found', 404, '请先选择或创建文献库');
            const chunks = []; let bytes = 0;
            for await (const chunk of req) { bytes += chunk.length; if (bytes > 512 * 1024 * 1024) throw new ManageError('body-too-large', 413, 'PDF 超过单文件 512 MiB 限制'); chunks.push(chunk); }
            const buffer = Buffer.concat(chunks), temp = join(dataDir, '.dpr-upload-' + randomUUID() + '.pdf');
            let identity;
            try {
                const handle = await open(temp, 'wx', 0o600);
                try { identity = await handle.stat(); await handle.writeFile(buffer); await handle.sync(); } finally { await handle.close(); }
                const outcome = await runtime.service.importPdfs({ collectionId: collection.collectionId, sources: [{ path: temp, name: stem }], operationId: randomUUID() }, 'manual');
                const result = outcome.results[0];
                if (!result?.created) throw new ManageError(result?.code || 'pdf-invalid', result?.code === 'target-exists' ? 409 : 400, '该文件未导入，请核对 PDF 与同名文件');
                const ref = runtime.catalog.resolvePaper({ paperId: result.paperId });
                json(res, 200, { ok: true, ...publicEntity(ref), bytes });
            } finally {
                const current = lstatSync(temp, { throwIfNoEntry: false });
                if (identity && current?.isFile() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino) await unlink(temp);
            }
            return;
        }
        /* ── 路由名兼容层 ─────────────────────────────────────────────────────
           上游 v1.3.0（614b935）为文献库自建了 4 条 CRUD 路由
           `/api/library/{delete,rename}-{topic,paper}` —— **对外规范路径**（上游 UI / 文档 / 上游用例
           都走它们）。我们分支的 `/api/library/{topic,paper}/{delete,rename}` 保留为别名。
           两族共用稳定ID事务 service（回收站可恢复 / 精确清单 / catalog tombstone /
           会话·任务·ReaderGate 409 / 不可变计划）；上游那份带穿越洞的第二实现
           （rmSync(recursive) 且 topic 未校验）已整段删除 —— 任何时刻只有一份实现。
           body 键也做兼容：topic ?? name、newName ?? to。 */
        // Preview DTOs derive only from immutable service plans and stat'd sourceFiles.
        if (['/api/library/paper/delete-plan', '/api/library/topic/delete-plan', '/api/library/topic/clear-plan'].includes(sub) && req.method === 'GET') {
            const mode = sub === '/api/library/paper/delete-plan' ? 'paper' : sub === '/api/library/topic/delete-plan' ? 'empty-collection' : 'clear-collection';
            const input = Object.fromEntries(url.searchParams), target = deleteTarget(input, mode);
            json(res, 200, await deletePreview(target, mode)); return;
        }
        // Legacy named calls retain confirmation rules and reject foreign planId mixtures.
        if (['/api/library/delete-paper', '/api/library/paper/delete', '/api/library/delete-topic', '/api/library/topic/delete', '/api/library/topic/clear'].includes(sub) && req.method === 'POST') {
            if (url.searchParams.has('planId')) throw new ManageError('bad-request', 400, '旧名称入口不接受 planId');
            const body = await readBody(req, 128 * 1024), mode = sub.endsWith('/clear') ? 'clear-collection' : ['/api/library/delete-paper', '/api/library/paper/delete'].includes(sub) ? 'paper' : 'empty-collection';
            json(res, 200, await legacyDelete(body, mode)); return;
        }

        // 重命名文献：全部同名产物一起改名（含译文变体），`.pdf` 最后移。
        // 规范名 = /api/library/rename-paper（上游 UI 与用例），别名 = /api/library/paper/rename。
        if ((sub === '/api/library/rename-paper' || sub === '/api/library/paper/rename') && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024);
            if (rejectWritePath(body, res)) return;
            const ref = safeLibraryRef(body), name = validateNewPaperName(body.newName ?? body.to, ref.name);
            await prepareSessions();
            if (!(await requireSessionClear(ref, res))) return;
            const plan = await runtime.service.planRename({ paperId: ref.paperId, name, expectedLocationRevision: ref.locationRevision });
            const result = await runtime.service.applyRename({ planId: plan.planId, operationId: body.operationId || randomUUID() });
            json(res, 200, { ...result, name: result.entity.name, from: ref.name, to: result.entity.name, detachedSessions: 0 }); return;
        }
        // 重命名专题：目录整体改名（历史会话不删除，但不再出现在该专题下）
        if ((sub === '/api/library/rename-topic' || sub === '/api/library/topic/rename') && req.method === 'POST') {
            const body = await readBody(req, 128 * 1024);
            if (rejectWritePath(body, res)) return;
            await prepareSessions();
            const collection = runtime.catalog.resolveCollection(body.collectionId ? { collectionId: body.collectionId } : { topic: body.topic ?? body.name });
            const name = validateSegment(body.newName ?? body.to);
            const plan = await runtime.service.planRename({ collectionId: collection.collectionId, name, expectedLocationRevision: collection.revision });
            const result = await runtime.service.applyRename({ collectionId: collection.collectionId, planId: plan.planId, operationId: body.operationId || randomUUID() });
            workspaceCache.delete(collection.dirPath);
            json(res, 200, { ...result, topic: result.entity.segments.join('/'), from: collection.segments.join('/'), to: result.entity.segments.join('/'), detachedSessions: 0 }); return;
        }
        // 公式索引：MinerU content_list 的 equation 块（LaTeX + bbox），供阅读器画热区/列表面板
        if (sub === '/api/formulas' && req.method === 'GET') {
            const ref = locate(url); // 只读路径，沿用 path/topic/name 三种定位
            json(res, 200, await readFormulaIndex(ref));
            return;
        }
        /* ── 划词翻译（公式保留，契约 docs/selection-translate-requirements.md §3.9）─────
           客户端只送「按页 + 按 display 归属切好的 chunk」；行内公式的还原（选区文本 ↔ MinerU
           text 块对齐）在服务端做，所以请求体里**没有任何矩形/bbox/pageSize**。
           本接口只读（不写盘）⇒ 定位沿用 /api/formulas 的读路径语义，不做写路径边界。
           API key 只存在于本进程：请求体只有 model（客户端从 /api/zh 拿到的 apiKeyHint 仅用于展示），
           响应体与错误文案一律不带 key。 */
        if (sub === '/api/translate-selection' && req.method === 'POST') {
            const body = (await readBody(req));
            const bad = (msg, code = 'bad-request') => json(res, 400, { error: msg, code });
            if (!Array.isArray(body.chunks))
                return bad('chunks 必须是数组');
            if (body.chunks.length < 1 || body.chunks.length > MAX_CHUNKS) {
                return bad(`chunks 数量必须在 1~${MAX_CHUNKS} 之间（收到 ${body.chunks.length}）`, 'too-large');
            }
            const chunks = [];
            let total = 0;
            for (const raw of body.chunks) {
                if (typeof raw !== 'object' || raw === null)
                    return bad('chunks 的每一项必须是对象');
                const c = raw;
                const page = c.page;
                if (typeof page !== 'number' || !Number.isInteger(page) || page < 1)
                    return bad('chunk.page 必须是 ≥1 的整数');
                const text = typeof c.text === 'string' ? c.text : '';
                const latex = typeof c.latex === 'string' ? c.latex : '';
                if (c.kind === 'formula') {
                    if (!latex)
                        return bad('formula chunk 的 latex 不能为空');
                    if (latex.length > MAX_LATEX_CHARS)
                        return bad(`latex 超过 ${MAX_LATEX_CHARS} 字符`, 'too-large');
                    total += latex.length;
                    chunks.push({ page, kind: 'formula', latex });
                    continue;
                }
                if (c.kind !== 'text')
                    return bad("chunk.kind 必须为 'text' 或 'formula'");
                if (text.length > MAX_TEXT_CHARS)
                    return bad(`text 超过 ${MAX_TEXT_CHARS} 字符`, 'too-large');
                total += text.length;
                chunks.push({ page, kind: 'text', text });
            }
            if (total === 0)
                return bad('选区为空');
            if (total > MAX_TOTAL_CHARS)
                return bad(`选区总长超过 ${MAX_TOTAL_CHARS} 字符`, 'too-large');
            let ref;
            try {
                ref = resolvePaper(dataDir, body);
            }
            catch (error) {
                if (error instanceof CatalogError) throw error;
                throw notFound('文献不存在（划词翻译需要先能定位到该文献）');
            }
            const { endpoint, source } = await resolveTranslateEndpoint(config.translate, translateConfigHome);
            if (source === 'none') {
                json(res, 503, { error: '未配置翻译端点：在阅读器里点 ⚙ 填写（OpenAI 兼容端点即可）', code: 'no-endpoint' });
                return;
            }
            const index = await readTextBlockIndex(ref);
            const asm = assembleSource(chunks, index);
            try {
                const r = await translateSelection(endpoint, asm.source, { router: translationRouter });
                json(res, 200, {
                    translation: r.translation,
                    model: r.model,
                    cached: r.cached,
                    formulaTotal: r.formulaTotal,
                    formulaKept: r.formulaKept,
                    formulaLost: r.formulaLost,
                    formulaApplied: asm.applied,
                    formulaSkipped: asm.skipped,
                    formulaStatus: formulaStatusOf(asm),
                    hasBlockIndex: asm.hasBlockIndex,
                    ms: r.ms,
                });
            }
            catch (err) {
                if (!(err instanceof SelectionTranslateError))
                    throw err;
                json(res, err.status, {
                    error: err.message,
                    code: err.code,
                    ...(err.upstreamStatus !== null ? { upstreamStatus: err.upstreamStatus } : {}),
                });
            }
            return;
        }
        // 新建伴读会话（会话N+1）。最新可见会话还是空白草稿时直接复用它——
        // 连点「新建」不再堆积空会话（毫无意义的点击什么都不存）。
        // n 用全量扫描分配（含归档/空白），绝不与磁盘上已有目录撞号。
        if ((sub === '/api/sessions/new' || sub === '/api/sessions/open') && req.method === 'POST') {
            const body=await readBody(req);
            const ref=resolvePaper(dataDir,body);
            const result=await openPaperChat(ref,sub==='/api/sessions/open' && body.newConversation!==true,{preferredId:body.preferredId,agentPreset:body.agentPreset});
            if(chat && sub==='/api/sessions/open')result.contextMode=chat.current(result.sessionId).mode;
            if(sub==='/api/sessions/open'&&adapters.paperMotion)result.chatMotion=adapters.paperMotion();
            if(sub==='/api/sessions/open')json(res,200,result);
            else {const {sessions,...created}=result;json(res,200,created);}
            return;
        }
        // 归档空白草稿（切换会话时客户端后台调用）：只接受该文献的空白会话，内容会话绝不归档
        if (sub === '/api/sessions/archive' && req.method === 'POST') {
            const body = (await readBody(req));
            const sessionId = body.sessionId ?? '';
            const ref = resolvePaper(dataDir, body);
            await prepareSessions();
            if (runtime.catalog.snapshot().sessionBindings[sessionId] !== ref.paperId) {
                json(res, 400, { error: '会话不属于该文献' });
                return;
            }
            if (!workspaceRegistry) {
                json(res, 503, { error: 'workspaceRegistry 服务不可用' });
                return;
            }
            const sessions = await listPaperSessions(ref);
            const target = sessions.find((s) => s.sessionId === sessionId);
            if (!target || !target.blank || target.running) {
                json(res, 409, { error: '只允许归档无内容的空白会话' });
                return;
            }
            await workspaceRegistry.archiveSession(sessionId);
            json(res, 200, { ok: true });
            return;
        }
        if (sub === '/api/paper' && req.method === 'GET') {
            const ref = locate(url);
            const t = await readTranscript(ref);
            const st = await stat(ref.pdfPath);
            json(res, 200, {
                ...publicEntity(ref),
                pdfBytes: st.size,
                hasTranscript: t !== null,
                chars: t?.text.length ?? 0,
                hasPageIndex: (t?.pages?.length ?? 0) > 0,
                pageCount: t?.pages?.length ?? null,
            });
            return;
        }
        if (sub === '/api/pdf' && ['GET','HEAD'].includes(req.method)) {
            const ref = locate(url);
            const edition = checkVariant(url.searchParams.get('variant'));
            const pdfPath = pdfVariantPath(ref, url.searchParams.get('variant'));
            if (edition.kind !== 'orig') {
                if (!existsSync(pdfPath) || lstatSync(pdfPath).isSymbolicLink()) throw notFound('译本不存在');
                assertInside(realDataDir(activeDataDir),realpathSync(pdfPath));
            }
            const st = await stat(pdfPath);
            if (!st.isFile()) throw notFound('文献不存在');
            // download=1 → 附件下载（导出译文/原文）；文件名即磁盘名 <名>.pdf / -zh.pdf / -dual.pdf
            const headers = {
                'content-type': 'application/pdf',
                'content-length': st.size,
                'accept-ranges': 'bytes',
                'cache-control': 'no-cache', // 切换文献/重新生成后必须拿到新的
            };
            if (url.searchParams.get('download') === '1') {
                const name = edition.targetLang === 'zh' ? basename(pdfPath) : ref.name + '-' + edition.targetLang + (edition.kind==='dual' ? '-dual' : '') + '.pdf';
                headers['content-disposition'] =
                    `attachment; filename="paper.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`;
            }
            // A PDF.js preview can request just the header, trailer and first
            // page. A cancelled preview must also stop the disk read.
            let range;
            if (req.method === 'GET' && req.headers.range && !req.headers['if-range']) {
                const match = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range.trim());
                const start = match?.[1] ? Number(match[1]) : Math.max(0,st.size - Number(match?.[2]));
                const end = match?.[1] && match[2] ? Math.min(st.size-1,Number(match[2])) : st.size-1;
                if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start>end || start>=st.size) {
                    res.writeHead(416,{'content-range':'bytes */'+st.size,'accept-ranges':'bytes'});res.end();return;
                }
                range = {start,end};
                headers['content-range'] = 'bytes '+start+'-'+end+'/'+st.size;
                headers['content-length'] = end-start+1;
            }
            res.writeHead(range ? 206 : 200, headers);
            if (req.method === 'HEAD') {res.end();return;}
            const stream = createReadStream(pdfPath,range);
            stream.once('error',() => res.destroy());
            res.once('close',() => stream.destroy());
            stream.pipe(res);
            return;
        }
        // 兼容旧客户端：zh 表示所选语言的单语版，dual 表示相应对照版。
        // 顺带返回生效端点的脱敏信息，让 UI 能回答「正在用哪个模型/key 翻」——key 只给掩码。
        if (sub === '/api/zh' && req.method === 'GET') {
            const { endpoint, source } = await resolveTranslateEndpoint(config.translate, translateConfigHome);
            json(res, 200, {
                ...(() => {
                    const ref = locate(url);
                    const present = targets.filter(code => editionPaths(ref,code).some(existsSync));
                    const targetLang = url.searchParams.get('targetLang') ?? present[0] ?? 'zh';
                    if(!targets.includes(targetLang)) throw new ManageError('language',400,'译本语言无效');
                    const st = {...zhStatus({...ref,targetLang}), targetLang, targets:present};
                    const related = queue?.snapshot().items.filter(i => (i.paperId ? i.paperId === ref.paperId : i.topic === ref.topic && i.name === ref.name) && i.targetLang === targetLang) || [];
                    const pending = related.find(i => ['queued','running'].includes(i.status));
                    const job = related.find(i => i.id===url.searchParams.get('job'));
                    if (job?.status==='failed') return {...st,busy:false,error:job.error};
                    if (pending) return {...st,busy:true,...(pending.status==='queued'?{queued:true,phase:queue.state.paused?'队列已暂停':'等待前序文献翻译'}:{})};
                    return st;
                })(),
                model: endpoint.model ?? null,
                apiKeyHint: endpoint.apiKey ? maskApiKey(endpoint.apiKey) : null,
                endpointSource: source,
            });
            return;
        }
        // 启动后台翻译，旧译本在新译本校验完成后归档。
        if (sub === '/api/zh/generate' && req.method === 'POST') {
            const body = (await readBody(req));
            let ref;
            try {
                // 同样写盘（<文献>-zh.pdf 落在 PDF 旁边）→ 与 transcribe 同一套 path 边界约束
                ref = locateForWrite(body);
            }
            catch (err) {
                if (manageFail(res, err))
                    return;
                throw err;
            }
            const { endpoint } = await resolveTranslateEndpoint(config.translate, translateConfigHome);
            safeLibraryRef(ref);
            const pair = requestedLanguages(body);
            if((await translationHealth(ref,pair)).sourceLang === pair.targetLang){
                json(res,409,{started:false,code:'same-language',reason:'原文与目标语言相同，无需翻译'});return;
            }
            const st = zhStatus({...ref,...pair});
            if (st.busy || (!body.force && (st.zh || st.dual))) {
                json(res, 409, { started: false, reason: st.busy ? '这篇文献正在翻译' : '译本已经存在，请刷新后查看' }); return;
            }
            if (!endpoint.baseUrl || !endpoint.apiKey || !endpoint.model) {
                json(res, 409, { started: false, code: 'no-endpoint', reason: '请先配置翻译端点' }); return;
            }
            const receipt = await enqueueChecked([ref],true,{...pair,force:body.force===true});
            const job = receipt.enqueued.length && requireQueue().snapshot().items.find(i => i.paperId===ref.paperId && i.targetLang===pair.targetLang && ['queued','running'].includes(i.status));
            if (!job) {json(res,409,{started:false,reason:'当前译本已在队列或无须翻译'});return;}
            json(res,200,{started:true,queued:true,id:job.id});
            return;
        }
        // ── 翻译端点配置（阅读器浮层的读写口）─────────────────────────────
        // GET 只回显掩码 key：明文永不离开服务端
        if (sub === '/api/translate/config' && req.method === 'GET') {
            const { endpoint, source } = await resolveTranslateEndpoint(config.translate, translateConfigHome);
            const pool = await readTranslateProviderPool(translateConfigHome);
            json(res, 200, {
                version: pool.version, revision: pool.revision, providers: pool.providers,
                baseUrl: endpoint.baseUrl ?? '',
                model: endpoint.model ?? '',
                hasApiKey: Boolean(endpoint.apiKey),
                apiKeyHint: endpoint.apiKey ? maskApiKey(endpoint.apiKey) : '',
                source,
            });
            return;
        }
        // POST：校验 → 预检 → 通了才落盘。key 填错在这里就拦下，
        // 不让它拖到 babeldoc 跑几分钟后才异步失败。
        if (sub === '/api/translate/config' && req.method === 'POST') {
            if (!hasUiCapability(req)) throw new ManageError('authorization-required', 403, '页面授权已失效，请关闭并重新打开当前操作页');
            const body = (await readBody(req));
            const allowed = new Set(['action','provider','id','patch','ids','expectedRevision','operationId','baseUrl','model','apiKey']);
            if (Object.keys(body).some(k => !allowed.has(k))) { json(res, 400, { error: '请求字段无效' }); return; }
            if (body.action) {
                let result;
                const opts = { expectedRevision: body.expectedRevision, operationId: body.operationId };
                try {
                    if (body.action === 'test') {
                        const endpoint = body.id === undefined ? body.provider : (await readTranslateProviderPoolInternal(translateConfigHome)).providers.find(provider => provider.id === body.id);
                        if (!endpoint) { json(res, 404, { error: '端点不存在，请刷新后重试' }); return; }
                        const test = await testTranslateEndpoint(endpoint); json(res, test.ok ? 200 : 400, test.ok ? { ok: true } : { error: `连接测试失败：${sanitizeDetail(test.detail || '')}` }); return; }
                    if (body.action === 'add') result = await addTranslateProvider(body.provider, translateConfigHome, opts);
                    else if (body.action === 'update') result = await updateTranslateProvider(body.id, body.patch, translateConfigHome, opts);
                    else if (body.action === 'delete') result = await deleteTranslateProvider(body.id, translateConfigHome, opts);
                    else if (body.action === 'reorder') result = await reorderTranslateProviders(body.ids, translateConfigHome, opts);
                    else if (body.action === 'enable' || body.action === 'disable') result = await setTranslateProviderEnabled(body.id, body.action === 'enable', translateConfigHome, opts);
                    else { json(res, 400, { error: 'action 无效' }); return; }
                    await refreshTranslateRouter();
                    json(res, 200, result); return;
                } catch (err) {
                    if (/revision 冲突/i.test(err?.message || '')) { json(res, 409, { error: 'revision 冲突', code: 'conflict' }); return; }
                    json(res, 400, { error: sanitizeDetail(err?.message || '请求无效') }); return;
                }
            }
            const baseUrl = body.baseUrl?.trim() ?? '';
            const model = body.model?.trim() ?? '';
            // key 留空 = 沿用已存的那把（明文不回传，前端无法预填）
            const prev = await readTranslateConfig(translateConfigHome);
            const apiKey = body.apiKey?.trim() || prev?.apiKey || '';
            if (!/^https?:\/\//i.test(baseUrl)) {
                json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头' });
                return;
            }
            if (!model) {
                json(res, 400, { error: '模型名不能为空（如 deepseek-chat）' });
                return;
            }
            if (!apiKey) {
                json(res, 400, { error: 'API Key 不能为空' });
                return;
            }
            const test = await testTranslateEndpoint({ baseUrl, apiKey, model });
            if (!test.ok) {
                json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` });
                return;
            }
            await writeTranslateConfig({ baseUrl, apiKey, model }, translateConfigHome);
            await refreshTranslateRouter();
            json(res, 200, { ok: true });
            return;
        }
        // DELETE：清掉文件，回落到 profile 的 translate
        if (sub === '/api/translate/config' && req.method === 'DELETE') {
            if (!hasUiCapability(req)) throw new ManageError('authorization-required', 403, '页面授权已失效，请关闭并重新打开当前操作页');
            await clearTranslateConfig(translateConfigHome);
            await refreshTranslateRouter();
            json(res, 200, { ok: true });
            return;
        }
        // ── Jev/TypeSafe 端点配置（设置面板的读写口）─────────────────────────
        // 与翻译配置同一套约定：GET 只回显掩码 key；POST 预检通过才落盘；DELETE 回落
        if (sub === '/api/typesafe/config' && req.method === 'GET') {
            const { cfg, source } = await resolveTypesafeConfig(config.typesafe);
            json(res, 200, {
                baseUrl: cfg.baseUrl ?? '',
                model: cfg.model ?? '',
                hasApiKey: Boolean(cfg.apiKey),
                apiKeyHint: cfg.apiKey ? maskApiKey(cfg.apiKey) : '',
                source,
            });
            return;
        }
        // POST：baseUrl/model 可空（SDK 有默认值）；key 留空 = 沿用已存的那把。
        // 校验 → 预检 → 通了才落盘：重排失败会静默降级，key 填错很难察觉，这里先拦。
        if (sub === '/api/typesafe/config' && req.method === 'POST') {
            const body = (await readBody(req));
            const baseUrl = body.baseUrl?.trim() ?? '';
            const model = body.model?.trim() ?? '';
            const prev = await readTypesafeConfig();
            const apiKey = body.apiKey?.trim() || prev?.apiKey || '';
            if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
                json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头（留空用官方默认）' });
                return;
            }
            if (!apiKey) {
                json(res, 400, { error: 'API Key 不能为空' });
                return;
            }
            const test = await testTypesafeEndpoint({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) });
            if (!test.ok) {
                json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` });
                return;
            }
            await writeTypesafeConfig({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) });
            json(res, 200, { ok: true });
            return;
        }
        // DELETE：清掉文件，回落到 profile 的 typesafe / 环境变量
        if (sub === '/api/typesafe/config' && req.method === 'DELETE') {
            await clearTypesafeConfig();
            json(res, 200, { ok: true });
            return;
        }
        // ── 嵌入模型端点配置（设置面板第三张端点卡片）─────────────────────────
        // 与 translate/typesafe 完全同一套约定：GET 只回掩码 key；POST 预检通过才落盘；DELETE 回落。
        if (sub === '/api/embed/config' && req.method === 'GET') {
            const { cfg, source, enabled } = await resolveEmbedConfig(config.embed);
            json(res, 200, {
                baseUrl: cfg.baseUrl ?? '',
                model: cfg.model ?? '',
                hasApiKey: Boolean(cfg.apiKey),
                apiKeyHint: cfg.apiKey ? maskEmbedApiKey(cfg.apiKey) : '',
                // 未显式配置时回 null（前端显示默认值占位）；生效值可能是 profile 来的，一并回显
                batchSize: cfg.batchSize ?? null,
                enabled,
                source,
            });
            return;
        }
        // POST：baseUrl/model/key 三项齐全是启用条件；key 留空 = 沿用已存的那把；batchSize 可选。
        // 校验 → 预检（按生效批大小真打一发 /embeddings）→ 通了才落盘：嵌入失败是静默降级，填错很难察觉。
        if (sub === '/api/embed/config' && req.method === 'POST') {
            const body = (await readBody(req));
            const baseUrl = body.baseUrl?.trim() ?? '';
            const model = body.model?.trim() ?? '';
            const prev = await readEmbedConfig();
            const apiKey = body.apiKey?.trim() || prev?.apiKey || '';
            if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
                json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头' });
                return;
            }
            if (!model) {
                json(res, 400, { error: '嵌入模型名不能为空' });
                return;
            }
            if (!apiKey) {
                json(res, 400, { error: 'API Key 不能为空' });
                return;
            }
            // 批大小：留空 = 不落这项（回落 profile / 默认 10）；填了必须是 1–2048 的整数
            let batchSize;
            const rawBatch = body.batchSize;
            if (rawBatch !== undefined && rawBatch !== null && String(rawBatch).trim() !== '') {
                const n = Number(rawBatch);
                if (!Number.isInteger(n) || n < 1 || n > 2048) {
                    json(res, 400, { error: '批大小需为 1–2048 的整数（端点限制更小时调低，如百炼部分模型为 10/20）' });
                    return;
                }
                batchSize = n;
            }
            const test = await testEmbedEndpoint({ baseUrl, apiKey, model, ...(batchSize !== undefined ? { batchSize } : {}) });
            if (!test.ok) {
                json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` });
                return;
            }
            // 面板没纳管的字段（timeoutMs/candidateSize）沿用已落盘的值，不被保存动作意外抹掉
            await writeEmbedConfig({
                baseUrl,
                apiKey,
                model,
                ...(batchSize !== undefined ? { batchSize } : {}),
                ...(prev?.timeoutMs !== undefined ? { timeoutMs: prev.timeoutMs } : {}),
                ...(prev?.candidateSize !== undefined ? { candidateSize: prev.candidateSize } : {}),
            });
            json(res, 200, { ok: true });
            return;
        }
        // DELETE：清掉文件，回落到 profile 的 embed / 环境变量
        if (sub === '/api/embed/config' && req.method === 'DELETE') {
            await clearEmbedConfig();
            json(res, 200, { ok: true });
            return;
        }
        // ── MinerU 解析后端配置（设置面板第三张卡片的读写口）────────────────────
        // 与 translate/typesafe 同一套约定：GET 只回显掩码 key；POST 预检通过才落盘；DELETE 回落。
        const MINERU_SOURCES = new Set(['auto', 'pdfjs', 'mineru-local', 'mineru-cloud']);
        if (sub === '/api/mineru/config' && req.method === 'GET') {
            const { config: cfg, source } = await resolveMineruConfig(config.mineru);
            json(res, 200, {
                mode: cfg.mode,
                source,
                local: {
                    baseUrl: cfg.local.baseUrl,
                    backend: cfg.local.backend,
                    effort: cfg.local.effort,
                    parseMethod: cfg.local.parseMethod,
                    langList: cfg.local.langList,
                    hasApiKey: Boolean(cfg.local.apiKey),
                    apiKeyHint: cfg.local.apiKey ? maskApiKey(cfg.local.apiKey) : '',
                },
                cloud: {
                    baseUrl: cfg.cloud.baseUrl,
                    modelVersion: cfg.cloud.modelVersion,
                    hasApiKey: Boolean(cfg.cloud.apiKey),
                    apiKeyHint: cfg.cloud.apiKey ? maskApiKey(cfg.cloud.apiKey) : '',
                },
            });
            return;
        }
        // POST：校验 → 预检 → 通了才落盘。key 留空沿用已存值（明文不回传，前端无法预填）。
        if (sub === '/api/mineru/config' && req.method === 'POST') {
            const body = (await readBody(req));
            if (body.mode !== undefined && body.mode !== 'off' && body.mode !== 'local' && body.mode !== 'cloud') {
                json(res, 400, { error: 'mode 只能是 off/local/cloud' });
                return;
            }
            const prev = await resolveMineruConfig(config.mineru);
            const next = mergeMineruBody(prev.config, body);
            const test = await precheckMineruConfig(next);
            if (!test.ok) {
                json(res, 400, { error: test.detail ?? '连接测试失败' });
                return;
            }
            await writeMineruConfig(next);
            json(res, 200, { ok: true });
            return;
        }
        // DELETE：清掉文件，回落到 profile 的 mineru / 环境变量
        if (sub === '/api/mineru/config' && req.method === 'DELETE') {
            await clearMineruConfig();
            json(res, 200, { ok: true });
            return;
        }
        // 连通性预检（不落盘）：设置面板「测试连接」按钮用；HTTP 恒 200，便于 UI 展示。
        if (sub === '/api/mineru/test' && req.method === 'POST') {
            const body = (await readBody(req));
            const prev = await resolveMineruConfig(config.mineru);
            const next = mergeMineruBody(prev.config, body);
            const test = await precheckMineruConfig(next);
            if (test.ok)
                json(res, 200, { reachable: true, mode: next.mode });
            else
                json(res, 200, { reachable: false, mode: next.mode, error: test.detail ?? '连接测试失败' });
            return;
        }
        // 健康探针：GET /api/mineru/health（可选 ?mode=local|cloud，默认按生效 mode）
        if (sub === '/api/mineru/health' && req.method === 'GET') {
            const modeParam = url.searchParams.get('mode');
            const mode = modeParam === 'local' || modeParam === 'cloud' ? modeParam : (await resolveMineruConfig(config.mineru)).config.mode;
            if (mode === 'off') {
                json(res, 200, { reachable: false, mode: 'off', error: 'MinerU 未启用（mode=off）' });
                return;
            }
            if (mode === 'local') {
                const { config: cfg } = await resolveMineruConfig(config.mineru);
                const t = await testMineruLocal(cfg.local.baseUrl);
                if (!t.ok) {
                    json(res, 200, { reachable: false, mode: 'local', error: t.detail ?? '不可达' });
                    return;
                }
                const h = t.health ?? {};
                json(res, 200, {
                    reachable: true,
                    mode: 'local',
                    status: h['status'] ?? 'healthy',
                    version: t.version ?? '',
                    protocolVersion: h['protocol_version'] ?? null,
                    queuedTasks: h['queued_tasks'] ?? 0,
                    processingTasks: h['processing_tasks'] ?? 0,
                });
                return;
            }
            const { config: cfg } = await resolveMineruConfig(config.mineru);
            const t = await testMineruCloud(cfg.cloud.baseUrl, cfg.cloud.apiKey);
            if (t.ok)
                json(res, 200, { reachable: true, mode: 'cloud' });
            else
                json(res, 200, { reachable: false, mode: 'cloud', error: t.detail ?? '不可达' });
            return;
        }
        if (sub === '/api/transcribe' && req.method === 'POST') {
            const body = (await readBody(req));
            let ref;
            try {
                // t3-O2：这条路由会**写盘**（<文献>.txt 等落在 PDF 旁边），所以 path 必须受与删除同级的边界约束
                ref = locateForWrite(body);
            }
            catch (err) {
                if (manageFail(res, err))
                    return;
                throw err;
            }
            const mineru = await resolveMineruConfig(config.mineru);
            const source = MINERU_SOURCES.has(body.source ?? 'auto') ? body.source : 'auto';
            const t = await runtime.withPaperTask(ref.paperId, current => transcribePaper(current, { force: body.force === true, source, mineru }));
            json(res, 200, { chars: t.chars, pageCount: t.pageCount, hasPageIndex: t.pages.length > 0, source: t.source, producer: t.producer, backend: t.backend });
            return;
        }
        // 文献的伴读会话列表（多会话：会话1/会话2/…）
        if (sub === '/api/sessions' && req.method === 'GET') {
            const ref = locate(url);
            const sessions = await listPaperSessions(ref);
            json(res, 200, { sessions, latest: sessions.length ? sessions[sessions.length - 1].n : 1 });
            return;
        }
        // 实时会话流（SSE）：桥接官方 sessionController.follow —— 阅读器右侧就是真正的 dsh 会话
        if (sub === '/api/session/follow' && req.method === 'GET') {
            const ref = locate(url);
            const sessions = await listPaperSessions(ref);
            const nParam = +(url.searchParams.get('n') ?? 0) || 0;
            // 未指定时进最新会话；全新文献进会话1
            const n = nParam > 0 ? nParam : sessions.length ? sessions[sessions.length - 1].n : 1;
            const requested=url.searchParams.get('sessionId');
            const chosen=requested ? sessions.find(row=>row.sessionId===requested) : sessions.find(row=>row.n===n);
            if(!chosen && (requested!==null || nParam || sessions.length))throw new ManageError('session-mismatch',409,'请先选择本篇文献的可用会话');
            const selected=chosen||await openPaperChat(ref);
            const sessionId=selected.sessionId;
            if(runtime.catalog.snapshot().sessionBindings[sessionId]!==ref.paperId)throw new ManageError('session-mismatch',409,'该对话不属于本篇文献');
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
            });
            res.write(': connected\n\n');
            res.write(`event: meta\ndata: ${JSON.stringify({ n:selected.n, sessionId })}\n\n`);
            const ac = new AbortController();
            req.on('close', () => ac.abort());
            try {
                const frames = sessionController.follow({ address: { kind: 'session', sessionId }, maxMessages: 200, assistantStream: true }, ac.signal);
                for await (const frame of frames) {
                    if (ac.signal.aborted)
                        break;
                    res.write(`data: ${JSON.stringify(frame)}\n\n`);
                }
            }
            catch (err) {
                if (!ac.signal.aborted) {
                    res.write(`event: error\ndata: ${JSON.stringify({ error: String(err instanceof Error ? err.message : err) })}\n\n`);
                }
            }
            if (!res.writableEnded)
                res.end();
            return;
        }
        if (sub === '/api/ask' && req.method === 'POST') {
            const body = (await readBody(req));
            if (!body.question?.trim()) {
                json(res, 400, { error: 'question 不能为空' });
                return;
            }
            const sc = sessionController;
            if (!sc) {
                json(res, 503, { error: '当前 profile 没有 sessionController 服务，无法注入会话（headless?）' });
                return;
            }
            const ref = resolvePaper(dataDir, body);
            let sessionId, n;
            const workspace = Object.hasOwn(body, 'workspaceSessionId');
            if (workspace) {
                if (!hasUiCapability(req) || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
                    throw new ManageError('authorization-required', 403, '页面授权已失效，请重新打开右栏阅读页');
                if (typeof body.workspaceSessionId !== 'string' || !body.workspaceSessionId || body.workspaceSessionId.length > 256
                    || ['fresh', 'n', 'sessionId'].some(key => Object.hasOwn(body, key)))
                    throw new ManageError('workspace-target', 400, '请选择当前工作区的聊天会话');
                const all = await sc.list({}, AbortSignal.timeout(15000));
                const target = all.items.find(row => row.sessionId === body.workspaceSessionId);
                if (!target || target.archived || workspaceRegistry?.archivedSessionIds?.includes(body.workspaceSessionId))
                    throw new ManageError('workspace-target', 404, '目标聊天会话已不可用，请重新打开阅读页');
                if (body.workspaceSessionId.startsWith('dpr-') || runtime.catalog.snapshot().sessionBindings[body.workspaceSessionId])
                    throw new ManageError('workspace-target', 409, '请从普通工作区聊天打开右栏伴读');
                sessionId = body.workspaceSessionId;
            } else {
                const owner=runtime;
                if(body.sessionId!==undefined || body.n!==undefined) {
                    const existing=await listPaperSessions(ref);
                    const selected=existing.find(row=>body.sessionId!==undefined ? row.sessionId===body.sessionId : row.n===body.n);
                    if(!selected || (body.n!==undefined && body.n!==selected.n) || body.fresh)
                        throw new ManageError('session-mismatch',409,'请在本篇对话中重新选择会话');
                    ({sessionId,n}=selected);
                } else {
                    ({sessionId,n}=await openPaperChat(ref,!body.fresh));
                }
                if(owner!==runtime || owner.catalog.snapshot().sessionBindings[sessionId]!==ref.paperId ||
                    workspaceRegistry?.archivedSessionIds?.includes(sessionId))throw new ManageError('session-mismatch',409,'会话与文献不匹配，请重新选择');
            }
            const hasQuote = typeof body.selectedText === 'string' && body.selectedText.trim() !== '';
            // 公式引用（kind='equation'）：引用内容来自 MinerU 的 LaTeX，不是文本层乱码（契约 §1.3）；
            // 非公式路径的文案必须与改造前逐字一致（回归项 A11）。
            const isEquation = body.kind === 'equation';
            const where = hasQuote && body.page ? `（选中于第 ${body.page} 页）` : '';
            const lines = [
                workspace ? `[论文伴读] 文献：${ref.topic}/${ref.name}（使用下方 paperId 调用 search_paper 检索，回答注明页码）`
                    : `[论文伴读] 文献：${ref.topic}/${ref.name}（同目录下，search_paper 可直接检索；回答注明页码）`,
            ];
            lines.push(`文献稳定标识 paperId：${ref.paperId}；检索这篇文献时显式使用该标识。`);
            if (hasQuote) {
                lines.push(isEquation
                    ? `用户在阅读器里引用了${body.page ? `第 ${body.page} 页的` : ''}一个公式（LaTeX 源，来自 MinerU 版面解析）：`
                    : `用户在阅读器里选中了一段文字${where}：`, `"""${body.selectedText.trim()}"""`);
            }
            lines.push(`用户的问题：${body.question}`);
            const context=workspace?null:chat?.current(sessionId);
            if(context && context.mode!=='workflow'){
                // Omit workspace paths, UUIDs and repeated tool hints for reader-only requests.
                lines.splice(0,2,'[论文伴读] '+ref.name);
            }
            const prompt = lines.join('\n');
            await sc.prompt({
                sessionId,
                content: [{ type: 'text', text: prompt }],
                requestId: randomUUID(),
            }, AbortSignal.timeout(30_000));
            json(res, 200, workspace ? { ok: true, sessionId, target: 'workspace' } : { ok: true, sessionId, n });
            return;
        }
        json(res, 404, { error: 'not found: ' + url.pathname });
    };
    ctx.effect(() => {
        const dispose = ws.register({
            kind: 'prefix',
            path: '/paper-reader',
            auth: 'required',
            handler: (req, res, peer) => {
                // 0.2 checks each plugin request through Connection. In 0.3 the
                // webserver authenticates the route and supplies a live Peer.
                // Never serve a request if the host provides neither contract.
                const rejection = typeof connection?.requestRejection === 'function'
                    ? connection.requestRejection(req)
                    : peer?.signal?.aborted === false ? undefined : 401;
                if (rejection !== undefined) {
                    json(res, rejection, { error: rejection === 401 ? 'unauthorized' : 'forbidden' });
                    return;
                }
                // 借浏览器请求的 Host 头记录服务 origin（工具结果里的 readerUrl 链接基址靠它拼）
                noteOrigin(req.headers.host);
                const url = new URL(req.url ?? '/', 'http://x');
                const sub = url.pathname.slice('/paper-reader'.length);
                const tracked = sub.startsWith('/api/') && !sub.startsWith('/api/data-directory')
                    && !(req.method === 'GET' && ['/api/library/workspaces','/api/library/tree','/api/automation'].includes(sub));
                if (tracked && dataOperation) {
                    if (req.method === 'GET' && sub === '/api/translation-queue' && queue) {
                        json(res, 200, queue.snapshot()); return;
                    }
                    if (req.method === 'GET' && sub === '/api/library') {
                        const collections = runtime.catalog.listCollections().map(publicEntity);
                        const papers = runtime.catalog.listPapers().map(p => ({ ...publicEntity(p), topic: p.segments.join('/'), translation: { state: 'checking' } }));
                        json(res, 200, { collections, papers, topics: collections.map(c => c.segments.join('/')), checkingCount: papers.length, migrating: true }); return;
                    }
                    json(res, 409, { error: '正在迁移文献库，请等待校验完成。', code: 'data-directory-busy' }); return;
                }
                if (tracked) activity++;
                dispatch(req, res, url).finally(() => { if (tracked) activity--; }).catch((err) => {
                    if (res.headersSent) {
                        res.end();
                        return;
                    }
                    // ① 域内可识别错误（ManageError）：用它的状态码/机器码/结构化字段
                    if (isManageError(err) || Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 && typeof err.code === 'string' && ['CatalogError', 'LibraryError', 'ReaderGateError', 'MetadataError', 'EnrichmentQueueError'].includes(err.name)) {
                        json(res, err.status, { error: err.message, code: err.code, ...(isManageError(err) ? err.extra : {}) });
                        return;
                    }
                    if ((err instanceof ShortTextError || err instanceof ScannedPdfError) && (url.pathname.startsWith('/paper-reader/api/enrichment/') || url.pathname === '/paper-reader/api/library/manage')) {
                        json(res, 422, { error: '本地文本不足，未调用 API；请检查 PDF 文本或先完成转录', code: 'text-unavailable' });
                        return;
                    }
                    // ② MinerU / 转录的**领域错误**：保留可读文案（既有测试明确断言这些文案含 `MinerU` 等关键词，
                    //    不许为了让文案变得「绝对安全」而把它们一起打哑），但先剥掉任何绝对路径。
                    // ③ 其余未知内部错误：不回显 err.message（原生 fs 错误常带绝对路径），只给通用文案。
                    //    两种情况都带 machine-readable code:'internal'。
                    const known = err instanceof MineruError || err instanceof ShortTextError || err instanceof ScannedPdfError;
                    const raw = err instanceof Error ? err.message : String(err);
                    // R7-F2：兜底文案承诺「详见服务端日志」，这里必须真的落一条日志。双重脱敏：
                    // stripAbsPaths 剥绝对路径、sanitizeDetail 剥凭据（Bearer / sk-* / ?token=），绝不把路径或密钥写进日志。
                    console.error('[@fxz729/dsh-paper-workbench] route error:', sanitizeDetail(stripAbsPaths(raw)));
                    json(res, 500, { error: known ? stripAbsPaths(raw) : '内部错误（详见服务端日志）', code: 'internal' });
                });
            },
        });
        // Give an abruptly stopped previous owner's watchdog time to release the old child.
        const recoveryTimer = setTimeout(() => {
            if (dataOperation || disposed) return;
            activity++;
            void runtime.ready.then(() => queueStatus()).catch(() => {}).finally(() => {
                activity--;
                if (!disposed && !dataOperation) queue?.kick();
            });
        }, 1500);
        void Promise.all([automationReady, runtime.ready]).then(() => { if (!disposed && !dataOperation && !automationError) automation.start(); }).catch(() => {});
        recoveryTimer.unref?.();
        // Only previously linked records. No file transfers, prompts or Connector writes on a timer.
        const zoteroTimer=setInterval(()=>{
            if(disposed||dataOperation||zotero.busy)return;
            void zotero.run({op:'auto'}).catch(()=>{});
        },300000);
        zoteroTimer.unref?.();
        console.log('[@fxz729/dsh-paper-workbench] routes registered under /paper-reader');
        return async () => {
            disposed = true; uiCsrf = null;
            clearTimeout(recoveryTimer);
            clearInterval(zoteroTimer);
            dispose();
            migrationAbort?.abort();
            if (migrationJob) await migrationJob;
            // Revoke both producers and paid execution before waiting on a slow local scan.
            const queueStop = queue?.stop();
            const automationStop = automation.stop();
            await zotero.stop();
            await Promise.all([queueStop, automationStop, automationReady, runtime.stop()]);
        };
    });
}
