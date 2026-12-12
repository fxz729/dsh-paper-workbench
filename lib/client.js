// DSH re-evaluates classic scripts in the same window on plugin synchronization.
;(() => {
// dsh-paper-reader — BROWSER half（全部走官方 seam 组合，零自绘聊天）。
//
// 布局组合（用户习惯：中间论文、最右对话）：
//   [侧栏: 专题→论文→会话 树]  [中间: PDF 阅读器]  [最右: 原生 dsh 对话]
//   - 保留原生 main/conversation 树；唯一工作 PDF 使用原生 rightbar.session 裸根，
//     多工作页签保留官方 pane/tab 导航并去掉外壳留白。AppFrame 的 rightbar 列放第 2 轨，
//     center 列进入第 3 轨（原生对话），iframe 始终由同一个全局 surface 持有。
//     工作台在宽屏实际激活时独占布局；其余仅可见阅读页签宽屏用独立自有 CSS。
//     原生 frame/panel 的 inline style 与 layout 服务保持原样，离开时移除自有样式。
//   - sidebar.workspaces single slot 按 priority -1000 接管（lowest renders）——但**按需**：
//     「文献工作台模式」默认关闭，侧栏主导航开关行点击才注册（再点注销，
//     还原官方工作区列表），localStorage 记忆。安装后官方侧栏原样，只多一行开关。
//   - 选中即问：阅读器内选中 → /api/ask 注入当前会话 → 原生对话区实时流出。
//
// 加载机制：package.json 声明 dsh.client.inject + exports["./client"]；require 解析
// 官方客户端包，不要用裸 import。

/**
 * 失败文案组装（**纯函数**：入参 `err` + i18n 的 `t`，返回 `{ text, recovery }`）。
 * 放在 `load()` **之外**的文件顶层：Node 里执行本文件即可直接取用（测试用 harness 追加导出），
 * 不需要给模块对象加任何测试钩子。
 *
 * 为什么必须在这里组装（评审 F-B）：clear 失败会返回 409 `file-busy` 且带 `rollbackFailed` ——
 * 那些文件**真的还在 `.trash/` 里**，而 `listPapers` 只看常规文件，于是文献树里该篇看起来
 * 「消失」了。若只 toast 一句「文件被占用，关闭后重试」，用户永远不知道该去回收站恢复。
 * 规则：
 *   · `rollbackFailed` 非空 ⇒ 点名文件 + 给出回收站**相对**路径（`trashRel`，绝不用绝对路径）与恢复方法；
 *   · 未回滚非空时**不得**声称「文献库未改变」（F-C：那句是服务端内层文案，只对失败那一篇成立）；
 *   · 没有回滚失败 ⇒ 只给简洁文案，不吓唬用户。
 */
function paperWorkspaceRows(paths, workspaces) {
  const canonical = value => {
    const path = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '')
    return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path
  }
  const exact = new Set(paths.map(canonical))
  return workspaces.filter(w => exact.has(canonical(w.path))).flatMap(w => [
    `workspace:${w.workspaceId}`, `overflow:${w.workspaceId}`, ...(w.sessionIds || []).map(id => `session:${id}`),
  ])
}

// Only a reader iframe owned by this plugin may open the shared endpoint editor.
function dprTranslationSettingsSource(event, doc, win) {
  if (event.origin !== win.location.origin || !['dpr:open-translation-settings','dpr:open-settings'].includes(event.data?.type)) return false
  for (const frame of doc.querySelectorAll('iframe[data-dpr-dock-frame],iframe[data-dsh-plugin="@fxz729/dsh-paper-workbench"][data-dsh-surface="reader-overlay"]')) {
    if (event.source !== frame.contentWindow) continue
    try {
      const url = new URL(frame.src, win.location.href)
      if (url.origin === win.location.origin && ['/paper-reader/', '/paper-reader/index.html'].includes(url.pathname)) return true
    } catch { /* A stale or foreign frame has no authority. */ }
  }
  return false
}
function dprTranslationSettingsTarget(event, doc, win) {
  if (!dprTranslationSettingsSource(event, doc, win)) return null
  return event.data?.target === 'data' ? 'data' : 'translation'
}

function clearFailureText(err, t) {
  const files = Array.isArray(err && err.rollbackFailed) ? err.rollbackFailed.filter((x) => typeof x === 'string') : []
  const where = err && typeof err.trashRel === 'string' && err.trashRel ? err.trashRel : '.trash'
  const base = err && err.code === 'file-busy' ? t('delBusyFile') : ((err && err.message) || String(err))
  if (files.length === 0) return { text: base, recovery: '' }
  return {
    text: t('clearPartialFailText').replace('{n}', String(files.length)).replace('{names}', files.join('、')),
    recovery: t('clearRecoveryHint').replace('{where}', where).replace('{names}', files.join('、')),
  }
}

// A modern preview is an immutable server plan, never a client-reconstructed file list.
function dprDeletePlanMatches(plan, target) {
  if (!plan || (!Object.hasOwn(plan, 'planId') && !plan.entityId && !plan.mode)) return true
  const mode = target.kind === 'paper' ? 'paper' : target.kind === 'topic-clear' ? 'clear-collection' : 'empty-collection'
  const id = target.kind === 'paper' ? target.paperId : target.collectionId
  return typeof plan.planId === 'string' && !!plan.planId.trim() && !!id && plan.entityId === id && plan.mode === mode &&
    Array.isArray(plan.affectedFiles) && plan.affectedFiles.every(file => typeof file === 'string')
}
function dprDeleteAffects(current, target) {
  if (!current) return false
  if (target.kind === 'paper') {
    if (current.paperId || target.paperId) return !!current.paperId && current.paperId === target.paperId
    return current.topic === target.topic && current.name === target.name
  }
  if (current.collectionId || target.collectionId) return !!current.collectionId && current.collectionId === target.collectionId
  return current.topic === target.topic
}

/**
 * 分屏「同步滚动」偏好 —— **纯函数**（文件顶层：Node 里执行本文件即可取用，测试 harness 追加导出）。
 * 与 `reader/index.html` 里的同键读写必须保持同一套编码，所以两边都只认 `'1'` / `'0'`。
 *
 * 键为什么长这样（`dpr.syncScroll`：无 topic/name、也不带 `dpr.variant.` 前缀）：
 *   ① 用户明确要求**全局**（所有论文共用一个值，不按篇记）；
 *   ② `migrateLsKeys`（改名搬家）只搬 `dpr.variant.` / `dpr.sessionN.` 两个前缀 ⇒ 这个键既不会被搬
 *      也不会被删，论文/专题改名**不可能**让偏好丢失（全局键本来就没有「跟着某篇走」的身份）。
 *      反例：若塞进 `dpr.variant.<topic>/<name>`（按篇），改名搬家会搬它，而「全局」语义就破了。
 *   ③ 缺省 = 开：与改造前「分屏两列被 rAF 强行同步」的既有行为一致（老用户升级后观感不变）。
 */
const DPR_SYNC_SCROLL_KEY = 'dpr.syncScroll'
/** 只认显式的 '0' 为关；缺失 / 脏值 / 隐私模式都算开（与 reader 的 readSyncPref 逐字同义）。 */
function dprSyncScrollFromRaw(raw) { return raw !== '0' }
function dprSyncScrollRaw(on) { return on ? '1' : '0' }

// Destructive library requests keep the old reader identity locked until either
// navigation consumes this saved lease or the request fails/stays on this reader.
function createDprReaderSaveLease(getFrame) {
  let lease = null
  const currentBridge = () => getFrame()?.contentWindow?.DprInk
  return {
    async run(action) {
      if (lease) throw new Error('Ink save/library operation already in progress')
      const held = { frame: getFrame(), bridge: currentBridge(), promise: null, consumed: false }
      lease = held
      try {
        held.promise = Promise.resolve(held.bridge?.beforeNavigate?.())
        await held.promise
        return await action()
      } finally {
        if (lease === held) lease = null
        if (!held.consumed && held.frame === getFrame() && held.bridge === currentBridge()) held.bridge?.didNavigate?.()
      }
    },
    beforeNavigate() {
      if (lease && lease.frame === getFrame() && lease.bridge === currentBridge()) {
        lease.consumed = true
        return lease.promise
      }
      return currentBridge()?.beforeNavigate?.()
    },
  }
}

function dprReaderSource(paper) {
  return paper ? `/paper-reader/?topic=${encodeURIComponent(paper.topic)}&name=${encodeURIComponent(paper.name)}${paper.paperId ? '&paperId=' + encodeURIComponent(paper.paperId) : ''}${paper.page ? '&page=' + paper.page : ''}${paper.q ? '&q=' + encodeURIComponent(paper.q) : ''}` : null
}

const DPR_PDF_CACHE_NAME = 'dpr-paper-pdf-v1'
const DPR_PDF_CACHE_PROTOCOL = 'dpr-cache-v1'
const DPR_PAPER_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
function dprPaperPdfCacheKey(paper) {
  return `/paper-reader/api/pdf?paperId=${encodeURIComponent(paper.paperId)}&locationRevision=${encodeURIComponent(String(paper.locationRevision))}&variant=orig&dprCache=${DPR_PDF_CACHE_PROTOCOL}`
}
function createDprPdfPrefetcher(options = {}) {
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  const cacheStorage = options.cacheStorage || (typeof caches !== 'undefined' ? caches : null)
  const setTimer = options.setTimeoutImpl || ((fn, ms) => setTimeout(fn, ms)), clearTimer = options.clearTimeoutImpl || (id => clearTimeout(id))
  const concurrency = Math.max(1, Number(options.concurrency) || 2), delayMs = options.delayMs === undefined ? 800 : Math.max(0, Number(options.delayMs) || 0)
  const states = new Map(), queue = [], inFlight = new Set(), timers = new Set(); let cachePromise, stopped = false
  const valid = p => p?.status === 'active' && DPR_PAPER_ID.test(p.paperId || '') && Number.isSafeInteger(p.locationRevision) && p.locationRevision > 0
  const openCache = () => {
    if (cachePromise) return cachePromise
    cachePromise = cacheStorage?.open ? Promise.resolve().then(() => cacheStorage.open(DPR_PDF_CACHE_NAME)).catch(() => null) : Promise.resolve(null)
    return cachePromise
  }
  const waitBeforeFetch = () => {
    if (!delayMs) return Promise.resolve()
    return new Promise(resolve => {
      const entry = { id: null, resolve }
      entry.id = setTimer(() => { timers.delete(entry); resolve() }, delayMs)
      timers.add(entry)
    })
  }
  const run = async item => {
    try {
      const cache = await openCache()
      if (cache?.match && await cache.match(item.key)) return
      await waitBeforeFetch()
      if (stopped || typeof fetchImpl !== 'function') return
      const response = await fetchImpl(`/paper-reader/api/pdf?paperId=${encodeURIComponent(item.paper.paperId)}&variant=orig`, { method: 'GET', signal: item.controller.signal })
      if (!response?.ok) throw new Error('PDF prefetch failed')
      if (cache?.put) await cache.put(item.key, response.clone ? response.clone() : response)
    } catch (error) { if (error?.name !== 'AbortError') item.error = error }
  }
  const pump = () => {
    while (!stopped && inFlight.size < concurrency && queue.length) {
      const item = queue.shift(); inFlight.add(item)
      item.promise = run(item).finally(() => { inFlight.delete(item); pump() }); states.get(item.key).promise = item.promise
    }
  }
  return {
    schedule(papers) {
      if (stopped || !Array.isArray(papers)) return
      for (const paper of papers) {
        if (!valid(paper)) continue
        const key = dprPaperPdfCacheKey(paper)
        if (states.has(key)) continue
        const item = { paper, key, controller: new AbortController(), promise: null, error: null }
        states.set(key, item); queue.push(item)
      }
      pump()
    },
    async idle() {
      while (queue.length || inFlight.size) {
        const pending = [...inFlight].map(item => item.promise).filter(Boolean)
        if (pending.length) await Promise.allSettled(pending)
        else await Promise.resolve()
      }
    },
    stop() {
      if (stopped) return
      stopped = true; queue.length = 0
      for (const timer of timers) { clearTimer(timer.id); timer.resolve() }
      timers.clear(); for (const item of inFlight) item.controller.abort()
    },
  }
}

function dprSamePaper(a, b) {
  if (!a || !b) return a === b
  return a.paperId && b.paperId ? a.paperId === b.paperId : a.topic === b.topic && a.name === b.name
}
function dprReaderNeedsNavigation(current, next) {
  return !dprSamePaper(current, next) || (current?.page || 0) !== (next?.page || 0) || (current?.q || '') !== (next?.q || '')
}
function dprSyncReaderIdentity(frame, paper, origin) {
  if (!paper?.paperId || !frame?.contentWindow) return
  const ref = { paperId: paper.paperId, collectionId: paper.collectionId, topic: paper.topic, name: paper.name, locationRevision: paper.locationRevision }
  try {
    const url = new URL(frame.contentWindow.location.href)
    if (url.origin === origin) {
      url.searchParams.set('paperId', paper.paperId)
      url.searchParams.set('topic', paper.topic); url.searchParams.set('name', paper.name)
      frame.contentWindow.history.replaceState(null, '', url.href)
    }
    frame.contentWindow.postMessage({ type: 'dpr:reader-identity', ref }, origin)
  } catch { /* reader bootstrap/onLoad will retry after its same-origin document is ready */ }
}
function reorderByDrop(ids, draggedId, targetId, placement) {
  if (!Array.isArray(ids) || draggedId === targetId) return Array.isArray(ids) ? [...ids] : []
  const next = ids.filter(id => id !== draggedId)
  const targetIndex = next.indexOf(targetId)
  if (targetIndex < 0) return [...ids]
  next.splice(targetIndex + (placement === 'after' ? 1 : 0), 0, draggedId)
  return next
}

function dprLibraryRows(value) {
  if (Array.isArray(value)) return value
  return value && typeof value === 'object' ? Object.values(value) : []
}

function dprLibraryModel(tree, legacy = {}) {
  const legacyPapers = dprLibraryRows(legacy.papers)
  if (!Array.isArray(tree?.collections)) {
    return { ...legacy, collections: (legacy.topics || []).map(topic => ({ name: topic, topic, parentId: null, papers: legacyPapers.filter(p => p.topic === topic) })), papers: legacyPapers }
  }
  const enriched = new Map(legacyPapers.filter(p => p.paperId).map(p => [p.paperId, p]))
  const flatPapers = dprLibraryRows(tree.papers)
  const collections = tree.collections.map(c => ({ ...c, topic: (c.segments || [c.name]).join('/'), papers: (Array.isArray(c.papers) ? c.papers : flatPapers.filter(p => p.collectionId === c.collectionId)).map(p => ({ ...enriched.get(p.paperId), ...p, collectionId: p.collectionId || c.collectionId, topic: (p.segments || c.segments || [c.name]).join('/') })) }))
  return { ...legacy, hasTree: true, catalogRevision: tree.catalogRevision || tree.revision, collections, topics: collections.map(c => c.topic), papers: collections.flatMap(c => c.papers) }
}

function createDprLibraryPrefetchRuntime(options = {}) {
  const api = options.api
  const buildModel = options.buildModel || dprLibraryModel
  const makePrefetcher = options.createPrefetcher || (() => options.prefetcher || createDprPdfPrefetcher())
  let tree, fetching = false, prefetcher = makePrefetcher(), pending = null, stopped = false, token = 0
  const start = () => {
    if (stopped) return Promise.resolve(null)
    if (pending) return pending
    const current = ++token
    fetching = true
    tree = api('/library/tree').catch(err => { if (err?.status === 404) return null; throw err })
    pending = Promise.all([api('/library'), tree])
      .then(([legacy, tree]) => { const model = buildModel(tree, legacy); if (current === token && !stopped && options.warm) prefetcher.schedule(options.warm(model)); return model })
      .catch(err => { if (current === token) pending = null; throw err })
      .finally(() => { if (current === token) fetching = false })
    return pending
  }
  return {
    get prefetcher() { return prefetcher }, start,
    tree: async () => {const value=await tree;return value?.collections ? {...buildModel(value,{}),checking:true} : null},
    refresh() {
      // Refresh library metadata after mutations without discarding the warmed PDFs.
      if (!fetching) pending = null
      return start()
    },
    async reload() {
      const old = prefetcher; ++token; if (pending) await pending.catch(() => {}); if (stopped) return null
      const next = makePrefetcher(); prefetcher = next; pending = null
      try { const model = await start(); old.stop(); return model }
      catch (error) { prefetcher = old; pending = null; throw error }
    },
    async onDataDirectoryChanged() { return this.reload() },
    stop() { if (stopped) return; stopped = true; ++token; prefetcher.stop() },
  }
}

function dprDockReaderSource(ref, workspaceSessionId) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(ref?.paperId || '')) throw new Error('文献身份无效')
  if (typeof workspaceSessionId !== 'string' || !workspaceSessionId || workspaceSessionId.length > 256 || /[\u0000-\u001f]/.test(workspaceSessionId) || workspaceSessionId.startsWith('dpr-')) throw new Error('请选择普通工作区会话')
  const variant = ['orig', 'zh', 'dual'].includes(ref.variant) ? ref.variant : 'orig'
  return '/paper-reader/?' + new URLSearchParams({ paperId: ref.paperId, variant, dock: '1', workspaceSessionId })
}

function dprDesktopReaderSource(ref, sessionId) {
  if (!sessionId || sessionId.startsWith('dpr-')) {
    dprDockReaderSource(ref, 'desktop')
    return '/paper-reader/?' + new URLSearchParams({ paperId: ref.paperId, dock: '1', desktop: '1' })
  }
  return dprDockReaderSource(ref, sessionId) + '&desktop=1'
}


// The native close hook is synchronous. Throw to retain the tab, save for real, then
// re-enter closeIn with a single-use permit bound to this mounted frame's lifetime.
function createDprDockReading(sidebarRight, reportError = () => {}, options = {}) {
  const mounted = new Map(), started = new Set(), emptyPages = new Map(), bindings = new Map(), warmups = new Map(), key = (sessionId, tabId) => JSON.stringify([sessionId, tabId]); let disposed = false, placementTimer = null
  const clock = typeof options.clock === 'function' ? options.clock : () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now())
  const telemetry = typeof options.telemetry === 'function' ? options.telemetry : null
  const mark = (stage, startedAt) => { try { telemetry?.(stage, Math.max(0, clock() - startedAt)) } catch { /* telemetry is observational only */ } }
  // Native navigation params are transient. Persist only this exact native occurrence.
  const identity = (sessionId, tab) => {
    const contentId = tab?.contentId || tab?.navigation?.address
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || /[\u0000-\u001f]/.test(sessionId) || sessionId.startsWith('dpr-') || typeof tab?.id !== 'string' || !tab.id || tab.id.length > 512 || tab.kind !== 'dpr-dock-reader' || !/^sidebar:\/\/dpr-dock-reader\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(contentId || '') || (tab.navigation?.address !== undefined && tab.navigation.address !== contentId)) throw new Error('阅读页身份无法验证，请从文献库重新打开')
    const live = sidebarRight.tabsIn(sessionId).find(row => row.id === tab.id)
    if (!live || live.kind !== 'dpr-dock-reader' || live.contentId !== contentId) throw new Error('阅读页身份已变化，请重新确认')
    return { sessionId, tabId: tab.id, contentId, storageKey: 'dpr.dock.binding.v1:' + JSON.stringify([sessionId, tab.id, contentId]) }
  }
  const normalize = (ref, sessionId) => {
    dprDockReaderSource(ref, sessionId)
    return { paperId: ref.paperId, variant: ['orig', 'zh', 'dual'].includes(ref.variant) ? ref.variant : 'orig', collectionId: typeof ref.collectionId === 'string' ? ref.collectionId : undefined, name: typeof ref.name === 'string' ? ref.name.slice(0, 2000) : undefined, topic: typeof ref.topic === 'string' ? ref.topic.slice(0, 2000) : undefined }
  }
  const sameRef = (a, b) => a?.paperId === b?.paperId && a?.variant === b?.variant
  const readBinding = scope => {
    try {
      const raw = window.localStorage.getItem(scope.storageKey), saved = raw && raw.length <= 16384 ? JSON.parse(raw) : null
      if (saved?.version === 1 && saved.sessionId === scope.sessionId && saved.tabId === scope.tabId && saved.contentId === scope.contentId) return normalize(saved.ref, scope.sessionId)
    } catch { /* Corrupt/unavailable UI storage never authorizes a guessed paper. */ }
    return bindings.get(scope.storageKey) || null
  }
  const remember = (scope, ref) => {
    const prior = readBinding(scope)
    if (prior && !sameRef(prior, ref)) throw new Error('阅读页文献绑定冲突，请从文献库重新打开')
    bindings.set(scope.storageKey, ref)
    if (!prior) try { window.localStorage.setItem(scope.storageKey, JSON.stringify({ version: 1, sessionId: scope.sessionId, tabId: scope.tabId, contentId: scope.contentId, ref })) } catch { /* Same-run memory remains usable; restart may show an empty page. */ }
  }
  const forget = (scope, ref) => {
    if (!scope) return
    if (sameRef(readBinding(scope), ref)) try { window.localStorage.removeItem(scope.storageKey) } catch { /* Never touch any ink recovery key. */ }
    bindings.delete(scope.storageKey)
  }
  const resolve = (sessionId, tab) => {
    const scope = identity(sessionId, tab), saved = readBinding(scope), params = tab.navigation?.params
    let ref = saved
    if (params !== undefined) {
      started.add(key(sessionId, tab.id)); emptyPages.delete(key(sessionId, tab.id))
      if (params?.workspaceSessionId !== sessionId) throw new Error('工作区会话不匹配，请从库列表重新打开')
      ref = normalize(params, sessionId)
      if (saved && !sameRef(saved, ref)) throw new Error('阅读页文献绑定冲突，请从文献库重新打开')
    }
    if (ref) { started.add(key(sessionId, tab.id)); emptyPages.delete(key(sessionId, tab.id)) }
    return ref ? { ref, src: dprDockReaderSource(ref, sessionId), scope } : { empty: true, scope, error: '此旧阅读页缺少重启绑定，请返回文献库重新打开。' }
  }
  const restoreTabs = async (sessionId, tabs = []) => {
    const startedAt = clock(), restored = []
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      if (!tab || tab.kind !== 'dpr-dock-reader') continue
      try { const result = resolve(sessionId, tab); if (!result.empty) restored.push(result) } catch { /* invalid host state stays recoverable */ }
    }
    mark('tab-restore', startedAt)
    return restored
  }
  const warmup = async (sessionId, ref, seams = {}) => {
    const normalized = normalize(ref, sessionId), cacheKey = JSON.stringify([sessionId, normalized.paperId, normalized.variant])
    if (!seams.readerShell && !seams.pdfData) return normalized
    if (!warmups.has(cacheKey)) {
      const startedAt = clock()
      const shell = typeof seams.readerShell === 'function' ? Promise.resolve().then(() => seams.readerShell(normalized)) : Promise.resolve()
      const pdf = typeof seams.pdfData === 'function' ? Promise.resolve().then(() => seams.pdfData(normalized)) : Promise.resolve()
      warmups.set(cacheKey, Promise.all([shell.then(() => mark('reader-document', startedAt)), pdf.then(() => mark('pdf-data', startedAt))]).then(() => normalized))
    }
    return warmups.get(cacheKey)
  }
  const verifyEmpty = (sessionId, tab) => {
    const scope = identity(sessionId, tab)
    if (started.has(key(sessionId, tab.id)) || readBinding(scope)) throw new Error('阅读器尚未就绪，请保存后重试')
    // An orphaned/old iframe may still own drafts even without a registered held page.
    for (const frame of window.document.querySelectorAll('iframe[data-dpr-dock-frame],iframe[data-dpr-dock-tab]')) {
      const id = frame.getAttribute('data-dpr-dock-tab'), owner = frame.getAttribute('data-dpr-dock-session')
      if (!id || (id === tab.id && (!owner || owner === sessionId))) throw new Error('阅读页仍有活跃内容，请保存后重试')
    }
  }
  const allowEmpty = (sessionId, tab) => {
    const scope = identity(sessionId, tab), empty = emptyPages.get(key(sessionId, tab.id))
    if (!empty || empty.scope.contentId !== scope.contentId) throw new Error('阅读器尚未就绪，请等待空页确认')
    verifyEmpty(sessionId, tab)
  }
  const place = held => {
    if (!held.pageFrame) return
    const anchor = held.getAnchor?.(), rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null
    const shown = held.visible && sidebarRight.mounted.getSnapshot() === held.sessionId && rect?.width > 1 && rect?.height > 1
    const box = shown ? [rect.left,rect.top,rect.width,rect.height].map(Math.round) : null
    const panel = shown && anchor.closest?.('[data-sidebar-right-panel]')
    const full = panel && (panel.dataset.sidebarRightPanel === 'fullscreen' || panel.closest('[data-rightbar-fullscreen]'))
    const layer = full ? parseFloat(getComputedStyle(panel).getPropertyValue('--dsh-dockkit-dock-layer')) || 40 : 0
    const zIndex = String(Math.max(24, layer + 2))
    const stamp = box ? box.join(',') + ':' + zIndex : '-'
    if (held.stamp === stamp) return
    held.stamp = stamp
    Object.assign(held.pageFrame.style, box ? {zIndex,display:'block',left:box[0]+'px',top:box[1]+'px',width:box[2]+'px',height:box[3]+'px'} : {display:'none'})
  }
  const current = held => !disposed && mounted.get(held.key) === held
  const frameOf = held => { const frame = held.getFrame(); return { frame, window: frame?.contentWindow, bridge: frame?.contentWindow?.DprInk } }
  const sameFrame = (held, captured) => { const now = frameOf(held); return (!captured.emptyDoc || captured.emptyDoc===now.frame?.contentDocument) && current(held) && now.frame === captured.frame && now.window === captured.window && now.bridge === captured.bridge }
  const failure = error => { try { reportError(error?.message || String(error)) } catch { /* UI reporting is not admission. */ } }
  function flush(held) {
    if (held.saving) return held.saving
    let captured = frameOf(held), resumed = false
    held.saving = (async () => {
      const limit = Date.now() + 8000
      while (typeof captured.bridge?.beforeNavigate !== 'function') {
        if (!current(held) || held.getFrame() !== captured.frame) throw new Error('阅读页已变化，请重新确认')
        // Only a verified, never-initialized, empty HTTP error document can be discarded.
        if (held.blankDocument && captured.frame?.contentDocument === held.blankDocument
            && !held.wasReady && !captured.window?.dpr && (!held.blankDocument.body?.childElementCount || (held.errorBox?.parentNode === held.blankDocument.body && held.blankDocument.body.childElementCount === 1))) return {...captured,emptyDoc:held.blankDocument}
        if (Date.now() >= limit) throw new Error('未能确认墨迹保存状态，已保留阅读页，请检查阅读器后重试')
        await new Promise(resolve => setTimeout(resolve, 50))
        captured = frameOf(held)
      }
      if (!sameFrame(held,captured)) throw new Error('阅读页已变化，请重新确认')
      held.wasReady = true
      captured.window?.dpr?.savePosition?.()
      resumed = true
      await captured.bridge.beforeNavigate()
      if (!sameFrame(held, captured)) throw new Error('阅读页已变化，请重新确认')
      return captured
    })().finally(() => {
      held.saving = null
      if (resumed && sameFrame(held, captured)) captured.bridge.didNavigate?.()
    })
    return held.saving
  }
  const requestClose = (sessionId, tab, direct=false) => {
    const held = mounted.get(key(sessionId, tab.id))
    if (!held) { allowEmpty(sessionId, tab); return }
    if (held.scope && identity(sessionId, tab).contentId !== held.scope.contentId) throw new Error('阅读页身份已变化，请重新确认')
    if (held.permit && sameFrame(held, held.permit)) { held.permit = null; return }
    if (!held.closing) {
      held.closing = flush(held).then(captured => {
        if (!sameFrame(held, captured)) return
        if (held.scope) identity(sessionId, { id: tab.id, kind: 'dpr-dock-reader', contentId: held.scope.contentId })
        held.permit = captured
        try {
          sidebarRight.closeIn(sessionId, tab.id)
          if (current(held) && !held.permit) {
            held.pageFrame?.remove(); mounted.delete(held.key); started.delete(held.key); forget(held.scope, held.ref)
            if (!mounted.size && placementTimer!==null){window.clearInterval(placementTimer);placementTimer=null}
          }
        } finally { held.permit = null }
      }).catch(failure).finally(() => { held.closing = null })
    }
    if(!direct)throw new Error('批注正在保存，保存成功后关闭')
  }
  const unregister=sidebarRight.registerCloseHandler('dpr-dock-reader',(sessionId,tab)=>requestClose(sessionId,tab))
  // For a native close-button click, wait before asking the synchronous host to
  // commit. Keep its close hook for shortcuts, menus and programmatic closes.
  const clickClose=e=>{
    const button=e.target?.closest?.('button[data-dockkit-tab-close]')
    if(!button || button.disabled || e.defaultPrevented)return
    const tabId=button.getAttribute('data-dockkit-tab-close')
    const marker=button.closest('[role=tab]')?.querySelector('[data-sidebar-right-tab]')
    if(!marker || marker.getAttribute('data-sidebar-right-tab')!==tabId)return
    const sessionId=sidebarRight.mounted.getSnapshot()
    const held=mounted.get(key(sessionId,tabId))
    if(!held?.pageFrame)return
    const tab=sidebarRight.tabsIn(sessionId).find(x=>x.id===tabId && x.kind==='dpr-dock-reader')
    if(!tab || held.scope?.contentId!==tab.contentId)return
    e.preventDefault();e.stopPropagation()
    try{requestClose(sessionId,tab,true)}catch(err){failure(err)}
  }
  if(typeof window!=='undefined')window.document?.addEventListener?.('click',clickClose,true)
  return {
    resolve,
    restoreTabs,
    warmup,
    telemetry: { mark },
    mountEmpty(sessionId, tab) {
      const resolved = resolve(sessionId, tab)
      if (!resolved.empty || tab.navigation?.params !== undefined) throw new Error('阅读页含有效文献身份，需等待保存')
      verifyEmpty(sessionId, tab)
      const id = key(sessionId, tab.id), empty = { scope: resolved.scope }
      emptyPages.set(id, empty)
      return () => { if (emptyPages.get(id) === empty) emptyPages.delete(id) }
    },
    frame(sessionId, tabId) { return mounted.get(key(sessionId, tabId))?.getFrame() },
    mountPage(sessionId, tabId, ref, src, getAnchor, tab = sidebarRight.tabsIn(sessionId).find(row => row.id === tabId)) {
      if (disposed) throw new Error('阅读器已关闭')
      const scope = identity(sessionId, tab), resolved = resolve(sessionId, tab), id = key(sessionId, tabId)
      if (scope.tabId !== tabId || !resolved.ref || !sameRef(normalize(ref, sessionId), resolved.ref) || src !== resolved.src) throw new Error('阅读页文献绑定冲突')
      let held = mounted.get(id)
      if (held && (held.ref.paperId !== ref.paperId || held.scope?.contentId !== scope.contentId)) throw new Error('阅读页身份已变化')
      remember(scope, resolved.ref)
      if (!held) {
        const frame = window.document.createElement('iframe')
        frame.setAttribute('data-dpr-dock-frame', ''); frame.setAttribute('data-dpr-dock-tab', tabId); frame.setAttribute('data-dpr-dock-session', sessionId); frame.setAttribute('data-dpr-dock-content', scope.contentId); frame.setAttribute('title', '论文 PDF'); frame.src = src
        Object.assign(frame.style, { position: 'fixed', display: 'none', border: '0', minWidth: '0', minHeight: '0', zIndex: '24', background: 'var(--dsw-alias-bg-base,#fff)' })
        held = { key: id, sessionId, tabId, scope, ref: resolved.ref, getFrame: () => frame, pageFrame: frame, saving: null, closing: null, permit: null, visible: false }
        let retries = 0
        const retry = () => {
          if (!current(held) || held.wasReady || !held.blankDocument || frame.contentDocument !== held.blankDocument || frame.contentWindow?.DprInk || frame.contentWindow?.dpr) return
          held.blankDocument = null
          frame.src = src
        }
        frame.addEventListener('load', () => {
          if (!current(held)) return
          const doc = frame.contentDocument
          const ok = !!frame.contentWindow?.DprInk
          if (ok) held.wasReady = true
          if (doc && doc.URL !== 'about:blank' && !doc.body?.childElementCount && !doc.body?.textContent?.trim() && !frame.contentWindow?.dpr && !held.wasReady && !ok) {
            held.blankDocument = doc
            frame.style.display = 'none'
            held.stamp = null
            if (retries++ < 2) setTimeout(retry, retries * 900)
            else {
              const box = doc.createElement('div')
              box.style.cssText='font:14px system-ui;padding:32px;text-align:center;color:#686868'
              box.textContent='阅读服务未响应。请重试，或退出并重新打开 DSH。'
              const button=doc.createElement('button')
              button.textContent='重新加载'
              button.style.cssText='display:block;margin:16px auto;padding:6px 14px;cursor:pointer'
              button.onclick=retry
              box.append(button);doc.body.append(box)
              held.errorBox=box
            }
          }
          place(held)
        })
        mounted.set(id, held); started.add(id); window.document.body.appendChild(frame)
        mark('first-render', clock())
      }
      const binding = {}; held.binding = binding; held.getAnchor = getAnchor; place(held)
      if (placementTimer === null) placementTimer = window.setInterval(() => { for (const page of mounted.values()) place(page) }, 150)
      return () => {
        if (!current(held) || held.binding !== binding) return
        try { if (!held.closing && frameOf(held).bridge) Promise.resolve(flush(held)).catch(failure) } catch (error) { failure(error) }
        held.visible = false; held.getAnchor = null; place(held)
      }
    },
    mount(sessionId, tabId, ref, getFrame) {
      const id = key(sessionId, tabId), held = { key: id, sessionId, tabId, ref: { ...ref }, getFrame, saving: null, closing: null, permit: null, visible: false }
      mounted.set(id, held)
      return () => { if (mounted.get(id) === held) mounted.delete(id) }
    },
    async visible(sessionId, tabId, visible) {
      const held = mounted.get(key(sessionId, tabId)); if (!held) return
      const leaving = held.visible && !visible; held.visible = !!visible
      if (leaving && !held.closing && frameOf(held).bridge) { try { await flush(held) } catch (error) { failure(error) } }
      place(held)
    },
    async savePaper(sessionId,paperId) {
      const page=[...mounted.values()].find(row=>row.sessionId===sessionId && row.ref.paperId===paperId)
      if(page)await flush(page)
    },
    async save(sessionId, tabId, tab) {
      const held = mounted.get(key(sessionId, tabId))
      if (!held) { if (!tab || tab.id !== tabId) throw new Error('阅读页身份无法验证'); allowEmpty(sessionId, tab); return }
      if (held.scope && tab && identity(sessionId, tab).contentId !== held.scope.contentId) throw new Error('阅读页身份已变化')
      await flush(held)
    },
    async openPaper(ref, sessionId) {
      dprDockReaderSource(ref, sessionId)
      if (disposed || sidebarRight.mounted.getSnapshot() !== sessionId) throw new Error('当前会话已变化，请重新打开文献')
      const existing = [...mounted.values()].find(held => held.sessionId === sessionId && held.ref.paperId === ref.paperId)
      for (const held of mounted.values()) if (held !== existing && held.sessionId === sessionId && held.visible) await flush(held)
      if (disposed || sidebarRight.mounted.getSnapshot() !== sessionId) throw new Error('当前会话已变化，请重新打开文献')
      if (existing && current(existing)) {
        if (ref.variant) {
          const reader = frameOf(existing).window?.dpr
          if (typeof reader?.openPaper !== 'function') throw new Error('阅读器尚未就绪，请稍后重试')
          await reader.openPaper(ref.topic, ref.name, undefined, undefined, ref.paperId)
          if (!current(existing) || sidebarRight.mounted.getSnapshot() !== sessionId) return
        }
        sidebarRight.focus(existing.tabId); return
      }
      sidebarRight.openTab('dpr-dock-reader', { params: { paperId: ref.paperId, collectionId: ref.collectionId, name: ref.name, topic: ref.topic, variant: ref.variant || 'orig', workspaceSessionId: sessionId } })
    },
    dispose() { disposed = true; unregister(); if(typeof window!=='undefined')window.document?.removeEventListener?.('click',clickClose,true); if (placementTimer !== null) window.clearInterval(placementTimer); for (const held of mounted.values()) held.pageFrame?.remove(); mounted.clear() },
  }
}

function dprSessionPaper(sid) {
  const match = typeof sid === 'string' && sid.match(/^dpr-v2-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)$/i)
  return match ? { paperId: match[1], n: Number(match[2]) } : null
}

// Share one real snapshot/CAS flush across rapid requests; only the newest may commit.
function createDprReaderNavigation({ beforeNavigate, openInPlace, commit, onError = () => {}, needsNavigation = () => true, resume = () => {} }) {
  let token = 0, flushing = null, disposed = false
  return {
    async navigate(next) {
      const request = ++token
      try {
        let locked = !!flushing
        if (!flushing && needsNavigation(next)) {
          locked = true
          flushing = Promise.resolve(beforeNavigate()).finally(() => { flushing = null })
        }
        if (flushing) await flushing
        if (disposed || request !== token) return false
        // A → B(pending save) → A cancels B but must unlock the retained A editor.
        if (locked && !needsNavigation(next)) resume()
        if (typeof openInPlace === 'function' && needsNavigation(next)) {
          let opened = false
          try { opened = await openInPlace(next) } catch (error) {
            if (disposed || request !== token) return false
            try { commit(next, false); return true } catch (fallbackError) {
              onError(fallbackError)
              return false
            }
          }
          if (disposed || request !== token) return false
          commit(next, opened === true)
          return true
        }
        commit(next, false)
        return true
      } catch (error) {
        if (!disposed && request === token) onError(error)
        return false
      }
    },
    async afterDelete(next, isDeleted) {
      if (disposed || typeof isDeleted !== 'function' || !isDeleted()) return false
      const request = ++token
      // The committed Gate already saved this deleted identity; join any older save without starting another.
      if (flushing) await flushing.catch(() => {})
      if (disposed || request !== token || !isDeleted()) return false
      commit(next, false)
      return true
    },
    dispose() { disposed = true; token++ },
  }
}

// Layout ownership is local and reversible. Native-workbench's marker survives narrow
// mode, so its 1200px media contract is part of the ownership test.
function dprVisibleElement(el, win) {
  if (!el?.isConnected || !el.getClientRects().length) return false
  for (let node = el; node; node = node.parentElement) {
    const css = win.getComputedStyle(node)
    if (node.hidden || css.display === 'none' || css.visibility === 'hidden' || css.visibility === 'collapse' || css.opacity === '0') return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 && rect.left < win.innerWidth && rect.left + rect.width > 0 &&
    rect.top + rect.height > 0 && rect.top < (win.innerHeight || Infinity)
}

function dprConversationColumn(frame) {
  return frame && Array.from(frame.children).find(el => !el.hasAttribute('data-rightbar-col') &&
    (el.matches('[data-slot="main.conversation"]') || el.querySelector('[data-slot="main.conversation"]')))
}

function dprReaderAnchor(doc, win, sessionId, tabId) {
  return Array.from(doc.querySelectorAll('[data-dpr-tab]')).find(el =>
    el.getAttribute('data-dpr-visible') !== 'false' &&
    (!sessionId || el.getAttribute('data-dpr-session') === sessionId) &&
    (!tabId || el.getAttribute('data-dpr-tab-id') === tabId) && dprVisibleElement(el, win)) || null
}

function dprWorkbenchOwner(doc, win) {
  if (win.innerWidth < 1200) return false
  return Array.from(doc.querySelectorAll('[data-nwl-active]')).some(el => dprVisibleElement(el, win)) ||
    Array.from(doc.querySelectorAll('[data-dsh-workbench-frame]')).some(el => !el.hasAttribute('data-dsh-workbench-editor-collapsed') && dprVisibleElement(el, win))
}

// Desktop 0.2.2 exposes this single/session slot and the public sidebar screen/target APIs.
// Keep native pane navigation whenever another working tab exists; the iframe stays global.
// Retained mainView sessions are committed SDK navigation; sidebar list changes are not.
function createDprReadingContext(services, getPaper, isReaderSession = id => typeof id === 'string' && id.startsWith('dpr-')) {
  const snapshot = source => { try { return source?.getSnapshot?.() } catch { return undefined } }
  return {
    update() {
      const sessions = snapshot(services.uiWorkspace?.sessions?.list)
      const sessionId = sessions?.current !== undefined ? sessions.current :
        Object.values(sessions?.byId || {}).find(row => (row.retainedBy?.mainView || 0) > 0)?.id ?? snapshot(services.sidebarRight?.mounted) ?? services.sidebarRight?.binding?.sessionId
      const rows = snapshot(services.workspaces?.list || services.uiWorkspace?.workspaces?.list)?.items || []
      const workspaceId = rows.find(row => Array.isArray(row.sessionIds) && row.sessionIds.includes(sessionId))?.workspaceId
      const paper = getPaper(), enabled = !!paper && (!workspaceId || isReaderSession(sessionId))
      const paperKey = paper?.paperId || JSON.stringify([paper?.topic, paper?.name])
      return { enabled, sessionId, workspaceId, viewKey: enabled ? 'paper:' + paperKey : workspaceId ? 'workspace:' + workspaceId : null }
    },
    subscribe(callback) {
      const sources = new Set([services.uiWorkspace?.sessions?.list, services.workspaces?.list || services.uiWorkspace?.workspaces?.list, services.sidebarRight?.mounted])
      const disposers = []; for (const source of sources) if (typeof source?.subscribe === 'function') disposers.push(source.subscribe(callback))
      return () => { for (const dispose of disposers) if (typeof dispose === 'function') dispose() }
    },
  }
}

function createDprBareReaderSeat(doc, win, services, component) {
  let available = false, registration = null, stopped = false, last = { enabled: false }
  const release = () => { const dispose = registration; registration = null; dispose?.() }
  function update(options) {
    last = options
    let adopt = false
    if (!stopped && available && options.enabled && win.innerWidth >= 1200 && !dprWorkbenchOwner(doc, win) &&
      !Array.from(doc.querySelectorAll('[data-rightbar-fullscreen]')).some(el => dprVisibleElement(el, win))) {
      try {
        const sr = services.sidebarRight, screen = sr.screen(), target = sr.commandTarget(null)
        const tabs = sr.tabsIn(screen.sessionId).filter(tab => tab.kind !== 'guide')
        adopt = screen.surface.layout.expanded === true && screen.surface.layout.mode !== 'fullscreen' && target?.sessionId === screen.sessionId && target.host === 'dock' &&
          tabs.length === 1 && tabs[0].kind === 'dpr-reader' && tabs[0].id === target.tabId
      } catch { /* Unsupported/cold native seats retain the official pane. */ }
    }
    if (adopt && !registration) registration = services.slots.register({
      name: 'rightbar.session', id: 'dpr-bare-reader', priority: -1000,
      inject: () => ({ layoutService: services.layout, isReaderExpanded: sessionId => {
        try { const screen = services.sidebarRight.screen(); return screen?.sessionId === sessionId && screen.surface.layout.expanded === true && screen.surface.layout.mode !== 'fullscreen' } catch { return false }
      } }),
    }, component)
    else if (!adopt) release()
    return !!registration
  }
  const capable = typeof services.slots?.inject === 'function' && typeof services.slots?.register === 'function' &&
    typeof services.layout?.openRightbar === 'function' && ['screen', 'commandTarget', 'tabsIn'].every(key => typeof services.sidebarRight?.[key] === 'function')
  const detach = capable ? services.slots.inject('rightbar.session', () => {
    available = true; update(last)
    return () => { available = false; release() }
  }) : null
  return { update, dispose() { stopped = true; release(); if (typeof detach === 'function') detach() } }
}

function dprReaderControlsBottom(frame) {
  let bottom = 88
  try {
    for (const node of frame?.contentDocument?.querySelectorAll('#bar, #dpr-annotation-strip') || []) {
      const rect = node.getBoundingClientRect()
      if (rect.height > 0 && Number.isFinite(rect.bottom)) bottom = Math.max(bottom, Math.ceil(rect.bottom))
    }
  } catch { /* A loading/unavailable frame uses a conservative toolbar clearance. */ }
  return bottom
}

function createDprClientInteractions(doc, win, actions) {
  const frames = new Map()
  const keydown = e => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || String(e.key).toLowerCase() !== 'd') return
    e.preventDefault(); e.stopImmediatePropagation()
    if (e.repeat) return
    if (!actions.toggleChat()) actions.toggleDock()
  }
  const outside = e => actions.outside?.(e)
  const scan = () => {
    const current = new Set(doc.querySelectorAll('iframe'))
    for (const [frame, row] of frames) if (!current.has(frame)) { row.dispose(); frames.delete(frame) }
    for (const frame of current) if (!frames.has(frame)) {
      let inner
      const detach = () => { inner?.removeEventListener('keydown', keydown, true); inner?.removeEventListener('pointerdown', outside, true); inner?.removeEventListener('focusin', outside, true) }
      const load = () => {
        detach(); inner = null
        try { inner = frame.contentDocument; inner?.addEventListener('keydown', keydown, true); inner?.addEventListener('pointerdown', outside, true); inner?.addEventListener('focusin', outside, true) } catch { /* Cross-origin frames cannot be inspected. */ }
      }
      frames.set(frame, { dispose() { detach(); frame.removeEventListener('load', load) } })
      frame.addEventListener('load', load); load()
    }
  }
  doc.addEventListener('keydown', keydown, true); doc.addEventListener('pointerdown', outside, true); doc.addEventListener('focusin', outside, true)
  const observer = win.MutationObserver ? new win.MutationObserver(scan) : null
  observer?.observe(doc.documentElement, { childList: true, subtree: true }); scan()
  return () => {
    observer?.disconnect(); for (const row of frames.values()) row.dispose(); frames.clear()
    doc.removeEventListener('keydown', keydown, true); doc.removeEventListener('pointerdown', outside, true); doc.removeEventListener('focusin', outside, true)
  }
}

function createDprReadingLayout(doc, win, labels = {}) {
  let held = null, css = null, resizer = null, toggle = null, collapsed = false, createdResizer = false, width = 440, drag = null, disposed = false
  let lastOptions = {}, viewKey = null, storage
  const presentations = new Map(), presentationKey = 'dpr.reading.presentation.v1'
  try {
    storage = win.sessionStorage
    const raw = storage?.getItem(presentationKey)
    const saved = raw && raw.length <= 1048576 ? JSON.parse(raw) : null
    if (saved?.version === 1 && saved.views && typeof saved.views === 'object' && !Array.isArray(saved.views)) for (const [key, value] of Object.entries(saved.views).slice(-64)) {
      if (key.startsWith('paper:') && key.length <= 8192 && Number.isInteger(value?.width) && value.width >= 300 && value.width <= 800 && typeof value.collapsed === 'boolean') presentations.set(key, { width: value.width, collapsed: value.collapsed })
    }
  } catch { /* Opaque windows still retain state in this controller. */ }
  const savePresentation = () => {
    if (!viewKey?.startsWith('paper:')) return
    const prior = presentations.get(viewKey); if (prior?.width === width && prior.collapsed === collapsed) return
    presentations.delete(viewKey); presentations.set(viewKey, { width, collapsed }); if (presentations.size > 64) presentations.delete(presentations.keys().next().value)
    try { storage?.setItem(presentationKey, JSON.stringify({ version: 1, views: Object.fromEntries(presentations) })) } catch { /* UI preferences never block reading. */ }
  }
  const attributes = [], listeners = []
  const mark = (el, key, value = '') => {
    let entry = attributes.find(row => row.el === el && row.key === key)
    if (!entry) { entry = { el, key, old: el.getAttribute(key) }; attributes.push(entry) }
    entry.value = String(value); if (el.getAttribute(key) !== entry.value) el.setAttribute(key, entry.value)
  }
  const listen = (type, callback) => { resizer.addEventListener(type, callback, true); listeners.push([resizer, type, callback]) }
  const release = () => {
    savePresentation()
    if (drag !== null) { try { resizer?.releasePointerCapture?.(drag) } catch { /* Native capture may already have ended. */ } }
    for (const [el, type, callback] of listeners.splice(0)) el.removeEventListener(type, callback, true)
    for (const { el, key, old, value } of attributes.splice(0)) {
      if (el.getAttribute(key) !== value) continue
      if (old === null) el.removeAttribute(key); else el.setAttribute(key, old)
    }
    css?.remove(); toggle?.remove(); if (createdResizer) resizer?.remove()
    css = resizer = toggle = held = drag = null; createdResizer = false
  }
  const setWidth = value => { width = Math.max(300, Math.min(800, Math.round(value))); update(lastOptions) }
  function update(options) {
    lastOptions = options
    if (typeof options.viewKey === 'string' && options.viewKey !== viewKey) {
      savePresentation(); viewKey = options.viewKey
      const saved = presentations.get(viewKey); width = saved?.width ?? 440; collapsed = saved?.collapsed ?? viewKey.startsWith('paper:')
    }
    const anchor = dprReaderAnchor(doc, win, options.sessionId, options.tabId)
    const col = anchor?.closest('[data-rightbar-col]'), frame = col?.parentElement
    // Only direct semantic siblings form a supported frame; never guess by DOM order.
    const main = dprConversationColumn(frame)
    const panel = anchor?.hasAttribute('data-dpr-root') ? anchor : anchor?.closest('[data-sidebar-right-panel]')
    const native = dprWorkbenchOwner(doc, win)
    const owner = disposed || !options.enabled || win.innerWidth < 1200 || !frame || !main || !panel ||
      frame.hasAttribute('data-rightbar-fullscreen') || frame.hasAttribute('data-rightbar-collapsed') ? 'none' : native ? 'native' : 'reader'
    if (owner !== 'reader') { release(); return { owner, anchor, frame, panel } }
    if (held?.frame !== frame || held?.main !== main || held?.col !== col || held?.panel !== panel) {
      release(); held = { frame, main, col, panel }
      mark(frame, 'data-dpr-layout-frame'); mark(main, 'data-dpr-layout-chat')
      mark(col, 'data-dpr-layout-preview'); mark(panel, 'data-dpr-layout-panel')
      css = doc.createElement('style'); css.setAttribute('data-dpr-layout-style', ''); doc.head.appendChild(css)
      toggle = doc.createElement('button'); toggle.setAttribute('type', 'button'); toggle.setAttribute('data-dpr-chat-toggle', '')
      toggle.textContent = '◧'; toggle.addEventListener('click', () => { collapsed = !collapsed; update(lastOptions) })
      ;(frame.querySelector('[data-shell-overlay]') || frame).appendChild(toggle)
      resizer = frame.querySelector('[data-side="rightbar"]'); createdResizer = !resizer
      if (!resizer) { resizer = doc.createElement('div'); frame.appendChild(resizer) }
      mark(resizer, 'data-dpr-chat-resizer'); mark(resizer, 'role', 'separator'); mark(resizer, 'tabindex', '0')
      mark(resizer, 'aria-orientation', 'vertical'); mark(resizer, 'aria-label', labels.resize || '调整聊天侧栏宽度')
      listen('pointerdown', e => {
        if (e.button !== 0) return
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.(); drag = e.pointerId; resizer.setPointerCapture(e.pointerId)
      })
      listen('pointermove', e => {
        if (drag === e.pointerId) { e.stopPropagation(); e.stopImmediatePropagation?.(); setWidth(frame.getBoundingClientRect().right - e.clientX) }
      })
      const end = e => { if (drag === e.pointerId) { drag = null; resizer.releasePointerCapture?.(e.pointerId) } }
      listen('pointerup', end); listen('pointercancel', end)
      listen('lostpointercapture', () => { drag = null })
      listen('keydown', e => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
        e.preventDefault(); e.stopPropagation()
        setWidth(e.key === 'Home' ? 300 : e.key === 'End' ? 800 : width + (e.key === 'ArrowLeft' ? 20 : -20))
      })
    }
    const rect = frame.getBoundingClientRect()
    // Native inline tracks remain the source of sidebar geometry even while our CSS wins.
    const sidebar = parseFloat(frame.style.gridTemplateColumns || win.getComputedStyle(frame).gridTemplateColumns) || 0
    const chatWidth = Math.min(width, Math.round(rect.width * .42))
    const controlsBottom = Number.isFinite(options.controlsBottom) ? options.controlsBottom : 88
    const toggleTop = Math.max(8, Math.round(anchor.getBoundingClientRect().top - rect.top + controlsBottom + 8))
    const title = collapsed ? (labels.show || '展开聊天侧栏') : (labels.hide || '收起聊天侧栏')
    toggle.setAttribute('title', title); toggle.setAttribute('aria-label', title); toggle.setAttribute('aria-expanded', String(!collapsed))
    mark(resizer, 'aria-valuemin', '300'); mark(resizer, 'aria-valuemax', '800'); mark(resizer, 'aria-valuenow', String(width))
    const f = '[data-dpr-layout-frame]', p = f + ' > [data-dpr-layout-preview]', m = f + ' > [data-dpr-layout-chat]'
    const rules = `@media(min-width:1200px){
      ${f}{grid-template-columns:${sidebar}px minmax(0,1fr) ${collapsed ? '0px' : chatWidth + 'px'}!important;}
      ${m}{grid-column:3;grid-row:1;min-width:0;${collapsed ? 'display:none!important;' : ''}}
      ${p}{grid-column:${collapsed ? '2 / 4' : '2'};grid-row:1;position:relative!important;min-width:0;inset:auto!important;overflow:hidden;}
      ${p} [data-dpr-layout-panel]{position:absolute!important;inset:0!important;width:100%!important;max-width:100%!important;min-width:100%!important;height:100%!important;transition:none!important;}
      ${p} [data-dpr-layout-panel] > div,${p} [data-dockkit-host="dock"]{padding:0!important;margin:0!important;border-radius:0!important;box-shadow:none!important;}
      ${p} [data-dockkit-pane]{border-radius:0!important;box-shadow:none!important;}
      ${m} [data-dpr-pad="1"]{margin-left:80px!important;}
      ${f} [data-dpr-chat-toggle]{position:absolute;right:${collapsed ? 8 : chatWidth + 8}px;top:${toggleTop}px;z-index:45;width:28px;height:28px;padding:0;border:1px solid var(--dsw-alias-border-l1,#ccd2d8);border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#24292f);font-size:16px;cursor:pointer;pointer-events:auto;-webkit-app-region:no-drag;}
      ${f} [data-dpr-chat-toggle]:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#1677ff);outline-offset:2px;}
      ${f} > [data-dpr-chat-resizer]{position:absolute!important;left:${Math.round(rect.width - chatWidth - 3)}px!important;top:0!important;bottom:0!important;width:6px;z-index:44;touch-action:none;cursor:col-resize;${collapsed ? 'display:none!important;' : ''}}
      [data-dpr-chat-resizer]:hover,[data-dpr-chat-resizer]:focus-visible{background:var(--dsw-alias-brand-primary,#1677ff);outline:none;}
    }`
    if (css.textContent !== rules) css.textContent = rules
    savePresentation()
    return { owner, anchor, frame, panel }
  }
  return { update, toggleChat() { if (update(lastOptions).owner !== 'reader') return false; collapsed = !collapsed; update(lastOptions); return true }, dispose() { disposed = true; release() } }
}

window.__ModuleLoader__.load({
  // 必须等于 npm 包名：浏览器端 loader 按包名期待注册（改名时漏改这里 →
  // "loaded without registering" 整页插件加载失败，实测）
  id: '@fxz729/dsh-paper-workbench',
  factory: (require) => {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { useState, useEffect, useCallback } = React
    const h = React.createElement

    const NS = '@fxz729/dsh-paper-workbench'
    const zh = {
      library: '文献库', menuRefresh: '刷新', sessionLoading: '正在加载…',
      collectionNote: '库备注', paperDetails: '文献摘要', newChild: '新建子库', closeDetails: '关闭',
      renamePreview: '改名预览', renameApply: '确认改名', deletePlanMismatch: '删除预览与当前目标不匹配，请重新预览', deleteCommitUnknown: '删除结果待核实，请刷新文献库后重新预览',
      empty: '文献库为空', hint: '新建专题或上传 PDF 开始', newTopic: '新建专题',
      cancel: '取消', ok: '确定', defaultTopic: '默认专题', uploadBtn: '上传 PDF',
      uploadSummary: '上传完成：成功 {ok} 个，失败 {failed} 个', uploadFailedItem: '{name}：{reason}',
      newTopicFail: '新建专题失败',
      importFolder: '导入文件夹', importPreview: '文件夹导入预览', importTarget: '目标专题', importStart: '开始导入',
      importHint: '子目录 PDF 汇入同一专题；排除 -en/-zh/-dual 产物。仅复制上传，原目录不移动、不删除。',
      importCount: '{n} 个 PDF · 同名跳过 {conflicts} 个', importConflict: '同名，跳过', importReady: '待导入',
      importSummary: '导入完成：成功 {ok} 个，跳过 {skipped} 个，失败 {failed} 个', importBusy: '导入中…',
      importInvalid: '请输入有效的专题名（不能含路径或 ..）', importFail: '文件夹导入失败',
      importRestart: '当前后台尚未支持安全目录导入。请完全退出并重新打开 DSH 后再试；本次未上传任何文件。',
      revealFile: '定位文件', openFolder: '打开文件夹', copyPath: '复制路径', pathCopied: '路径已复制', copyPathHint: '无法自动复制，文本已选中，请按 Ctrl+C（Mac：⌘C）复制。',
      openOriginal: '打开原文', openTranslation: '打开译文', enqueuePaper: '加入翻译队列', enqueueTopic: '专题批量翻译', queueRequested: '已提交翻译队列请求', libraryActionFail: '文献库操作失败',
      rename: '重命名', renameTopic: '重命名专题', renamePaper: '重命名论文',
      renameFail: '重命名失败', delFail: '删除失败',
      upload: '上传 PDF 到此专题', newChat: '新建对话', session: '会话', pdfTab: '论文 PDF',
      history: '历史对话', openCompanion: '打开伴读对话',
      sync: '对话还停在另一篇文献的会话里，点击切到当前文献',
      showChat: '展开聊天侧栏', hideChat: '收起聊天侧栏', resizeChat: '调整聊天侧栏宽度',
      inkNavigationFail: '批注保存失败，已保留当前文献，请重试',
      mode: '文献工作台', modeEnterTip: '进入文献工作台：左侧变为文献库树', modeExitTip: '退出文献工作台：恢复官方工作区列表', returnWorkspace: '返回工作区',
      settings: '文献工作台',
      setRerankTitle: '检索重排（Jev）',
      setRerankDesc: 'search_paper 检索的语义重排：关键词先捞候选，Jev 逐个判断「这段能否回答这个问题」再排序——大白话提问也能命中论文里的术语段落。不配则退回纯关键词排序。',
      setEmbedTitle: '嵌入模型检索（可选）',
      setEmbedDesc: 'search_paper 的语义召回：分块文本会发送到该 OpenAI 兼容 /embeddings 端点，用向量把「关键词一个字都没命中」的语义相近片段也捞进候选（与关键词结果融合，不替代）。留空即关闭，检索行为与现在完全一致。注意：分块文本（论文正文）会发往该端点。',
      setTranslateTitle: '翻译端点',
      setTranslateDesc: '「生成中文版」（babeldoc）用的 OpenAI 兼容端点，三项必填。保存前会先测连接。',
      setBaseUrl: '端点 URL', setModel: '模型', setKey: 'API Key',
      setSave: '测试并保存', setSaving: '测试连接中…', setClear: '清除自填配置',
      setSaved: '已保存，立即生效', setCleared: '已清除，回落到部署方默认',
      setKeyKeep: '留空沿用已保存的 ', setOptional: '可选',
      setEmbedBatchSize: '批大小（每次请求的分块数，端点限制更小时调低，如百炼部分模型 10/20）',
      setSourceFile: '当前来源：设置页', setSourceProfile: '当前来源：配置文件（部署方默认）',
      setSourceEnv: '当前来源：环境变量', setSourceNone: '未配置',
      setMineruTitle: 'MinerU 解析后端',
      setMineruDesc: 'PDF 转录的 MinerU 后端：本地 MinerU API（127.0.0.1:8000，扫描件/OCR 友好）或 mineru.net v4 云端。默认关闭（走本地 pdf.js）。保存前会先测试连接。',
      setMineruMode: '模式', setMineruModeOff: '关闭', setMineruModeLocal: '本地', setMineruModeCloud: '云端',
      setMineruLocalUrl: '本地服务地址', setMineruLocalKey: '本地 API Key', setMineruBackend: '本地解析后端',
      setMineruEffort: 'hybrid effort', setMineruParseMethod: '本地解析方式', setMineruCloudKey: '云端 token',
      setMineruTestConnection: '测试连接', setMineruHealthOk: '连接正常', setMineruHealthFail: '连接失败',
      // 激活门槛人话（上游评审第 7 条）：普通用户不知道 MinerU 是什么。① 什么时候需要它
      // （扫描版读不了 / 公式点不了）；② 配置后入口出现在哪（阅读器公式面板的「用 MinerU 重新转录」）。
      setMineruWhy: '扫描版论文读不了？公式点不了？——在这里配置后就能解析：本地 MinerU 或 mineru.net 云端 token，二选一；保存后阅读器公式面板里会出现「用 MinerU 重新转录」。',
      setMineruWhyLocal: '本地模式需要你自己跑一个 MinerU 服务（127.0.0.1:8000），适合有显卡、论文不外传的场景。',
      setMineruWhyCloud: '云端模式只要一个 mineru.net token，无需本地显卡；论文会上传到 mineru.net 解析。',
      setMineruOffHint: '当前为「关闭」：转录走本地 pdf.js——有文本层的普通 PDF 完全够用；扫描版（没有文本层）与公式引用才需要 MinerU（选本地或云端）。',
      // 分屏「同步滚动」（模式 B 的全局偏好）：与阅读器分屏控件旁的那个开关是**同一个值**
      // （键 dpr.syncScroll，见文件顶层的纯函数），任一处改动另一处立即跟着变。
      setSyncScrollTitle: '分屏同步滚动',
      setSyncScrollDesc: '阅读器里「分屏」对照（模式 B：原文 PDF ↔ 中文版 PDF 两列）时，两列是否一起滚动。关闭后两列各自独立滚动（适合对照着看不同页）；重新打开会自动把两列对齐回当前页，不会停在两页上。全局偏好：所有论文共用一个值，不按篇记；默认开。模式 A（babeldoc 的中英对照 PDF）只有一个滚动条，不受此项影响。',
      setSyncScrollLabel: '分屏两列同步滚动',
      setSyncScrollOnHint: '当前：开 —— 两列一起滚动（默认）',
      setSyncScrollOffHint: '当前：关 —— 两列各自独立滚动；再打开时会自动对齐回当前页',
      // 文献管理（删除/重命名）：契约见 docs/reader-ux-requirements.md §2.9。
      // 去重说明：rename/renameTopic/renamePaper/renameFail/delFail 只保留上面上游那组
      // （JS 对象字面量重复 key 不报错、后者静默胜出 → 必须手工去重，否则文案悄悄取自另一份）。
      newName: '新名称', renameDone: '已重命名',
      renameDetached: '注意：{n} 个历史会话不会删除，但不再显示在列表里',
      renameTargetExists: '已存在同名文献或专题',
      delPaper: '删除文献', delTopic: '删除专题',
      delConfirmTitle: '确认删除', delToTrash: '移入回收站',
      delConfirmBody: '将移入回收站（可恢复）：共 {files} 个文件、{size}',
      delNotDeleted: '不会删除：伴读会话历史、共享翻译环境',
      delTopicTypeName: '请输入专题名「{name}」以确认',
      delDone: '已移入回收站（{files} 个文件）',
      delBusySession: '该文献有正在运行的会话，请先结束后再操作',
      delBusyTranslate: '正在生成译文，请等待完成后再操作',
      delTopicNotEmpty: '专题内还有 {n} 篇文献，需批量清空或先逐篇删除',
      delTopicClearTitle: '清空「{topic}」并删除',
      delTopicClearBody: '共 {papers} 篇文献、{files} 个文件（{size}）：确认后逐篇移入回收站（可恢复），然后删除专题目录。有运行中会话或正在翻译的文献会被服务端先拦下。',
      delTopicClearConfirm: '清空并删除',
      delTopicClearFiles: '{n} 个文件',
      delTopicClearBlocked: '注意：以下文献正在翻译或有运行中会话，会被服务端拦下（先处理再清空）：{names}',
      delTopicClearPlanFail: '无法获取清空清单',
      delTopicClearHidden: '隐藏条目 {names} 也会进回收站（不销毁）',
      clearDone: '已清空「{topic}」：{papers} 篇 / {files} 个文件 → 已移入回收站',
      delBusyFile: '文件被占用（可能正在阅读器或其他程序中打开），关闭后重试',
      // F-B/F-C：回滚失败必须把「哪些文件、在哪个回收站、怎么恢复」说清楚；未回滚时不得声称「库未改变」
      clearPartialFailText: '操作未完成：{n} 个文件未能回滚，仍在回收站里（文献树里可能已看不到）：{names}',
      clearRecoveryHint: '恢复方法：把 {where}/ 里列出的这些文件移回原专题目录即可',
      delPlanFail: '无法获取删除清单',
      delBusy: '同一篇文献的另一个删除/重命名操作正在进行，请稍后重试',
      delSessionUnknown: '暂时无法确认该文献的伴读会话状态，为避免误删已取消本次操作；请稍后重试',
      eqTitle: '公式', eqPanelEmpty: '本论文未解析出公式',
      eqNeedMineru: '需要 MinerU 解析产物才能点击引用公式',
      eqTranscribe: '用 MinerU 重新转录', eqBadArtifact: 'MinerU 产物损坏，已忽略',
      eqCopy: '复制 LaTeX', eqCopied: '已复制公式 LaTeX',
      eqChip: '第 {page} 页 · 公式 {k}',
      eqTranslatedView: '译文视图没有公式位置信息，切回原文可点击',
      eqNoPosition: '无位置信息',
    }
    const en = {
      library: 'Library', menuRefresh: 'Refresh', sessionLoading: 'Loading…',
      collectionNote: 'Collection note', paperDetails: 'Paper summary', newChild: 'New subcollection', closeDetails: 'Close',
      renamePreview: 'Rename preview', renameApply: 'Confirm rename', deletePlanMismatch: 'Deletion preview does not match the selected target; please preview again', deleteCommitUnknown: 'Deletion outcome needs verification; refresh the library before previewing again',
      empty: 'Library is empty', hint: 'Create a topic or upload a PDF to start', newTopic: 'New topic',
      cancel: 'Cancel', ok: 'OK', defaultTopic: 'Default', uploadBtn: 'Upload PDF',
      uploadSummary: 'Upload complete: {ok} succeeded, {failed} failed', uploadFailedItem: '{name}: {reason}',
      newTopicFail: 'Failed to create topic',
      importFolder: 'Import folder', importPreview: 'Folder import preview', importTarget: 'Target topic', importStart: 'Start import',
      importHint: 'Nested PDFs go into one topic; -en/-zh/-dual outputs are excluded. Copies only: original files are never moved or deleted.',
      importCount: '{n} PDFs · {conflicts} name conflicts skipped', importConflict: 'Name conflict, skip', importReady: 'Ready',
      importSummary: 'Import complete: {ok} succeeded, {skipped} skipped, {failed} failed', importBusy: 'Importing…',
      importInvalid: 'Enter a valid topic name (no paths or ..)', importFail: 'Folder import failed',
      importRestart: 'The backend does not yet support safe folder import. Fully quit and reopen DSH, then try again. No files were uploaded.',
      revealFile: 'Reveal file', openFolder: 'Open folder', copyPath: 'Copy path', pathCopied: 'Path copied', copyPathHint: 'Automatic copy was denied. Text is selected: press Ctrl+C (Mac: ⌘C) to copy.',
      openOriginal: 'Open original', openTranslation: 'Open translation', enqueuePaper: 'Add to translation queue', enqueueTopic: 'Translate topic', queueRequested: 'Translation queue request submitted', libraryActionFail: 'Library action failed',
      rename: 'Rename', renameTopic: 'Rename topic', renamePaper: 'Rename paper',
      renameFail: 'Rename failed', delFail: 'Delete failed',
      upload: 'Upload PDF into this topic', newChat: 'New chat', session: 'Session', pdfTab: 'Paper PDF',
      history: 'Chat history', openCompanion: 'Open companion chat',
      sync: 'Chat is still on another paper — click to switch to the current one',
      showChat: 'Show chat sidebar', hideChat: 'Collapse chat sidebar', resizeChat: 'Resize chat sidebar',
      inkNavigationFail: 'Ink save failed; current paper retained. Please retry',
      mode: 'Paper Reading', modeEnterTip: 'Enter paper-reading mode: sidebar becomes the library tree', modeExitTip: 'Exit paper-reading mode: restore the official workspace list', returnWorkspace: 'Back to workspaces',
      settings: 'Paper Reader',
      setRerankTitle: 'Search rerank (Jev)',
      setRerankDesc: 'Semantic rerank for search_paper: keyword search shortlists candidates, Jev judges "can this passage answer the question" and reorders — plain-language questions hit terminology passages. Without it, plain keyword ranking is used.',
      setEmbedTitle: 'Embedding search (optional)',
      setEmbedDesc: 'Semantic recall for search_paper: chunk texts are sent to this OpenAI-compatible /embeddings endpoint so passages that share no keywords but are semantically close still enter the candidate set (fused with keyword hits, never replacing them). Leave empty to keep it off — search behaviour stays exactly as today. Note: chunk texts (paper body) are sent to this endpoint.',
      setTranslateTitle: 'Translate endpoint',
      setTranslateDesc: 'OpenAI-compatible endpoint for "Generate Chinese version" (babeldoc). All three fields required. Connection is tested before saving.',
      setBaseUrl: 'Endpoint URL', setModel: 'Model', setKey: 'API Key',
      setSave: 'Test & save', setSaving: 'Testing…', setClear: 'Clear my config',
      setSaved: 'Saved, effective immediately', setCleared: 'Cleared, falling back to deployment defaults',
      setKeyKeep: 'Leave empty to keep saved ', setOptional: 'optional',
      setEmbedBatchSize: 'Batch size (chunks per request; lower it when the endpoint caps inputs, e.g. 10/20 on some Bailian models)',
      setSourceFile: 'Source: settings page', setSourceProfile: 'Source: config file (deployment default)',
      setSourceEnv: 'Source: environment variable', setSourceNone: 'Not configured',
      setMineruTitle: 'MinerU parser',
      setMineruDesc: 'MinerU backend for PDF transcription: local MinerU API (127.0.0.1:8000, scan/OCR friendly) or mineru.net v4 cloud. Off by default (local pdf.js). Connection is tested before saving.',
      setMineruMode: 'Mode', setMineruModeOff: 'Off', setMineruModeLocal: 'Local', setMineruModeCloud: 'Cloud',
      setMineruLocalUrl: 'Local service URL', setMineruLocalKey: 'Local API key', setMineruBackend: 'Local backend',
      setMineruEffort: 'hybrid effort', setMineruParseMethod: 'Parse method', setMineruCloudKey: 'Cloud token',
      setMineruTestConnection: 'Test connection', setMineruHealthOk: 'Connection OK', setMineruHealthFail: 'Connection failed',
      setMineruWhy: 'Scanned PDFs unreadable? Formulas not clickable? Configure a parser here: either a local MinerU API or a mineru.net cloud token. Once saved, the reader adds a "Re-parse with MinerU" button in the formula panel.',
      setMineruWhyLocal: 'Local mode expects your own MinerU service (127.0.0.1:8000) — for GPUs and papers that should stay on your machine.',
      setMineruWhyCloud: 'Cloud mode needs only a mineru.net token and no local GPU; the paper is uploaded to mineru.net for parsing.',
      setMineruOffHint: 'Currently Off: transcription uses local pdf.js — fine for PDFs that already have a text layer; scanned PDFs (no text layer) and formula citing need MinerU (local or cloud).',
      setSyncScrollTitle: 'Split-view sync scrolling',
      setSyncScrollDesc: 'In the reader split view (mode B: the original PDF next to the translated -zh.pdf) — should the two columns scroll together? Off: each column scrolls independently (handy to compare different pages); turning it back on realigns both columns to the current page instead of leaving them on different pages. Global preference: one value for every paper, never per paper; on by default. Mode A (babeldoc dual PDF) has a single scrollbar and is unaffected.',
      setSyncScrollLabel: 'Scroll the two split columns together',
      setSyncScrollOnHint: 'Currently: on — the two columns scroll together (default)',
      setSyncScrollOffHint: 'Currently: off — the two columns scroll independently; turning it on realigns them to the current page',
      newName: 'New name', renameDone: 'Renamed',
      renameDetached: 'Note: {n} past chats are kept but no longer listed',
      renameTargetExists: 'A paper or topic with that name already exists',
      delPaper: 'Delete paper', delTopic: 'Delete topic',
      delConfirmTitle: 'Confirm deletion', delToTrash: 'Move to trash',
      delConfirmBody: 'Will be moved to trash (recoverable): {files} files, {size}',
      delNotDeleted: 'Not deleted: chat history, shared translation venv',
      delTopicTypeName: 'Type the topic name "{name}" to confirm',
      delDone: 'Moved to trash ({files} files)',
      delBusySession: 'A session is still running — end it first',
      delBusyTranslate: 'Translation in progress — try again later',
      delTopicNotEmpty: 'Topic still has {n} papers — use bulk clear, or delete them one by one',
      delTopicClearTitle: 'Clear \u201c{topic}\u201d and delete',
      delTopicClearBody: '{papers} papers, {files} files ({size}): after confirmation each paper is moved to the trash (recoverable), then the topic folder is removed. Papers with a running chat or an in-progress translation are blocked first.',
      delTopicClearConfirm: 'Clear & delete',
      delTopicClearFiles: '{n} files',
      delTopicClearBlocked: 'Heads up: these papers are translating or have running chats and will be blocked by the server — handle them first: {names}',
      delTopicClearPlanFail: 'Could not fetch the clear plan',
      delTopicClearHidden: 'Hidden entries {names} are moved to the trash too (never destroyed)',
      clearDone: 'Cleared \u201c{topic}\u201d: {papers} papers / {files} files \u2192 moved to trash',
      delBusyFile: 'File is in use (open in the reader or another program) — close it and retry',
      clearPartialFailText: 'The operation did not finish: {n} file(s) could not be rolled back and are still in the trash (the paper may look gone in the tree): {names}',
      clearRecoveryHint: 'To recover: move those files from {where}/ back into the original topic folder',
      delPlanFail: 'Could not fetch the deletion manifest',
      delBusy: 'Another delete/rename on this paper is in progress — try again later',
      delSessionUnknown: 'Could not confirm chat status — cancelled to avoid accidental deletion; try again later',
      eqTitle: 'Formulas', eqPanelEmpty: 'No formulas parsed for this paper',
      eqNeedMineru: 'MinerU output required to click-cite formulas',
      eqTranscribe: 'Re-parse with MinerU', eqBadArtifact: 'MinerU output is corrupt — ignored',
      eqCopy: 'Copy LaTeX', eqCopied: 'Formula LaTeX copied',
      eqChip: 'p.{page} · formula {k}',
      eqTranslatedView: 'No positions in the translated view — switch back to the original',
      eqNoPosition: 'No position info',
    }

    let t = (k) => k
    const setT = (fn) => { t = fn }
    let dprLibraryPrefetchRuntime = null

    /* ---------- 共享状态桥（树 / PDF 页签 / 阅读器 iframe 三方同步） ---------- */
    const sessionKey = (topic, name) => `dpr.sessionN.${topic}/${name}`
    function setCurrentPaper(topic, name, n, ref = {}) {
      jumpRequest++
      const paper = { topic, name, n, paperId: ref.paperId, collectionId: ref.collectionId, locationRevision: ref.locationRevision }
      localStorage.setItem('dpr.last', JSON.stringify(paper))
      localStorage.setItem(sessionKey(topic, name), String(n))
      window.dispatchEvent(new CustomEvent('dpr:paper', { detail: paper }))
    }

    /* ---------- 会话消息里的阅读器跳转链接 ----------
       agent 引用页码时给 [文字](http://<host>/paper-reader/?topic=..&name=..&page=N)
       （dsh 渲染器对 http(s) 链接加 target=_blank，capture 拦截是应用内跳转的唯一窗口）。
       同论文 → 阅读器 iframe 原地跳页：不重载文档，用户正在看中文版就落在中文版该页；
       跨论文/iframe 未就绪 → setCurrentPaper 换论文，页码经 pendingJumpPage 挂上 src，
       阅读器 bootstrap 直达目标页。 */
    let readerIframeEl = null
    const readerSaves = createDprReaderSaveLease(() => readerIframeEl)
    const withSavedReader = readerSaves.run
    const committedDeleteNotices = new WeakSet()
    let jumpRequest = 0
    let pendingJump = null // { page, q }：跨论文/iframe 未就绪时挂上 src，由阅读器 bootstrap 消费
    async function jumpToPaperPage(topic, name, page, q, paperId) {
      const request = ++jumpRequest
      // 阅读器页签若关着尽量展开（seat 未绑定时静默失败，跳转本身仍生效）
      try { clientApi?.sidebarRight?.openTab('dpr-reader', { revealIfOpened: true }) } catch {}
      const cur = JSON.parse(localStorage.getItem('dpr.last') || 'null')
      let tp = topic || cur?.topic, nm = name || cur?.name, ref
      if (!paperId && (!tp || !nm)) return
      try {
        ref = await api('/paper?' + new URLSearchParams(paperId ? { paperId } : { topic: tp, name: nm }))
        if (request !== jumpRequest) return
        tp = ref.topic || ref.segments?.join('/') || tp; nm = ref.name || nm
      } catch (err) { if (request === jumpRequest) toast(t('libraryActionFail') + ': ' + err.message); return }
      const win = readerIframeEl?.contentWindow
      if (cur && dprSamePaper(cur, { ...ref, topic: tp, name: nm }) && win?.dpr?.jumpPage) {
        win.dpr.jumpPage(page, q || undefined)
        return
      }
      pendingJump = { page, q }
      setCurrentPaper(tp, nm, dprSamePaper(cur, { ...ref, topic: tp, name: nm }) ? cur?.n : 0, ref)
    }

    async function api(path, opts) {
      const listing=path==='/library'
      const r = await fetch('/paper-reader/api' + (listing?'/library?view=summary':path), listing?{...opts,signal:opts?.signal||AbortSignal.timeout(12000)}:opts)
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        const err = new Error(body.error || body.reason || (r.status === 404 ? '文献服务暂不可用，请重试。若仍未恢复，请从应用菜单退出并重开 DSH。' : 'HTTP ' + r.status))
        // 机器可读码挂到 Error 上：调用方按 code 分支（别去匹配中文文案）
        err.code = body.code
        err.status = r.status
        if (body.papers) err.papers = body.papers
        if (body.entries) err.entries = body.entries
        for (const key of ['rollbackFailed', 'trashRel', 'clearEndpoint']) if (body[key] !== undefined) err[key] = body[key]
        throw err
      }
      return r.json()
    }

    /* ---------- 改名搬家：论文粒度的本地记忆键跟随新身份 ----------
       dpr.variant.<topic>/<name>（语言版本记忆）、dpr.sessionN.<topic>/<name>（会话序号）、
       dpr.last（上次打开）。论文改名精确搬单键；专题改名把该专题前缀的键整体搬。 */
    function migrateLsKeys(oldTopic, newTopic, oldName, newName) {
      try {
        if (oldName != null) {
          for (const base of ['dpr.variant.', 'dpr.sessionN.']) {
            const from = base + oldTopic + '/' + oldName
            const to = base + newTopic + '/' + newName
            const v = localStorage.getItem(from)
            if (v != null) { localStorage.setItem(to, v); localStorage.removeItem(from) }
          }
        } else {
          for (const base of ['dpr.variant.', 'dpr.sessionN.']) {
            const pre = base + oldTopic + '/'
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const k = localStorage.key(i)
              if (k && k.startsWith(pre)) {
                localStorage.setItem(base + newTopic + '/' + k.slice(pre.length), localStorage.getItem(k))
                localStorage.removeItem(k)
              }
            }
          }
        }
        const last = JSON.parse(localStorage.getItem('dpr.last') || 'null')
        if (last && last.topic === oldTopic && (oldName == null || last.name === oldName)) {
          localStorage.setItem('dpr.last', JSON.stringify({ ...last, topic: newTopic, ...(oldName != null ? { name: newName } : {}) }))
        }
      } catch { /* 隐私模式等写不了就算了 */ }
    }

    /* 当前在屏（主视图）会话 id：0.1.x 是会话列表快照的 .current 字段；
       0.2.0 起快照没有该字段，官方以 retainedBy.mainView>0 标记主视图保留的会话
       （dsh-client-ui-workspace 自己的 current() 就是这么读的）—— 两代都取到。 */
    function currentSessionOf(snap) {
      if (!snap) return null
      if (snap.current !== undefined) return snap.current
      try {
        return Object.values(snap.byId ?? {}).find((row) => (row.retainedBy?.mainView ?? 0) > 0)?.id ?? null
      } catch { return null }
    }

    /* ---------- 轻提示（DOM 直挂，不进 React 树） ----------
       window.alert 桌面端（Electron）虽可用但阻塞且各壳表现不一，一律换掉。 */
    function toast(msg, document = window.document) {
      const el = document.createElement('div')
      el.setAttribute('data-dpr-toast', '')
      el.textContent = msg
      Object.assign(el.style, {
        position: 'fixed', left: '50%', bottom: '30px', transform: 'translateX(-50%)',
        zIndex: 80, maxWidth: '76vw', padding: '8px 14px', borderRadius: '8px',
        fontSize: '12px', lineHeight: 1.6, whiteSpace: 'pre-wrap', textAlign: 'center',
        background: 'var(--dsw-alias-bg-inverse, #24292f)', color: 'var(--dsw-alias-label-inverse, #f6f8fa)',
        boxShadow: '0 4px 16px rgba(0,0,0,.25)',
      })
      document.body.appendChild(el)
      setTimeout(() => el.remove(), 4000)
    }

    /* 会话切换只为 iframe 几何提供短暂提示；布局服务与原生汇报始终保持原样。 */
    const SWITCH_GUARD_MS = 1500
    let switching = false
    let switchTimer = 0
    let readingLayout = null
    function beginSwitchGuard() {
      switching = true
      clearTimeout(switchTimer)
      switchTimer = setTimeout(() => { switching = false }, SWITCH_GUARD_MS)
    }

    /* ---------- 阅读器悬浮层：一个跨会话永不重建的 iframe ----------
       rightbar 页签内容跟随会话 seat 重绑整体重建（TabSlot 以 tab.id 为 key，
       新会话的 rightbar 布局里没有旧 tab）——iframe 每次重载，滚动/缩放全丢
       （"新建对话整页都动"）。改为：PdfTab 只渲染占位锚点；真正的 iframe 由
       ReaderOverlay 常驻渲染（挂在 LibraryTree 下，不随会话变），fixed 覆盖在锚点矩形上，
       200ms 轮询跟随；锚点消失（关页签/收右栏/全屏）时隐藏但 iframe 存活。 */
    function ReaderOverlay() {
      const [cur, setCur] = useState(() => {try{return JSON.parse(localStorage.getItem('dpr.last')||'null')}catch{return null}})
      const [geo, setGeo] = useState({ visible: false, left: 0, top: 0, width: 0, height: 0 })
      const lastShownRef = React.useRef(0)
      const frameSource = React.useRef(dprReaderSource(cur))
      const displayedPaper = React.useRef(cur)
      useEffect(() => {
        let current = JSON.parse(localStorage.getItem('dpr.last') || 'null')
        const navigation = createDprReaderNavigation({
          beforeNavigate: () => readerSaves.beforeNavigate(),
          needsNavigation: next => dprReaderNeedsNavigation(current, next),
          resume: () => readerIframeEl?.contentWindow?.DprInk?.didNavigate?.(),
          openInPlace: async next => {
            const previous = current
            const openPaper = readerIframeEl?.contentWindow?.dpr?.openPaper
            if (!next || !readerIframeEl?.contentWindow || typeof openPaper !== 'function' || !dprReaderNeedsNavigation(previous, next)) return false
            current = next
            try {
              await openPaper(next.topic, next.name, next.page, next.q, next.paperId)
              return true
            } catch (error) {
              current = previous
              return false
            }
          },
          commit: (next, inPlace = false) => {
            const reload = dprReaderNeedsNavigation(current, next)
            if (reload && !inPlace) frameSource.current = dprReaderSource(next)
            else dprSyncReaderIdentity(readerIframeEl, next, window.location?.origin)
            current = next
            displayedPaper.current = next
            try {
              if (next) localStorage.setItem('dpr.last', JSON.stringify(next))
              else localStorage.removeItem('dpr.last')
            } catch { /* 隐私模式 */ }
            setCur(next)
            window.dispatchEvent(new CustomEvent('dpr:paper-displayed', { detail: { paper: next } }))
          },
          onError: error => {
            // setCurrentPaper has already published its preference; roll back only that key.
            try {
              if (current) localStorage.setItem('dpr.last', JSON.stringify(current))
              else localStorage.removeItem('dpr.last')
            } catch { /* 隐私模式 */ }
            window.dispatchEvent(new CustomEvent('dpr:paper-displayed', { detail: { paper: current, failed: true } }))
            toast(t('inkNavigationFail') + '：' + String(error?.message || error))
          },
        })
        const on = e => {
          const j = pendingJump
          pendingJump = null
          const detail = e.detail
          void navigation.navigate(detail.empty ? null : { topic: detail.topic, name: detail.name, n: detail.n, paperId: detail.paperId, collectionId: detail.collectionId, locationRevision: detail.locationRevision,
            page: detail.identityOnly ? current?.page : j?.page, q: detail.identityOnly ? current?.q : j?.q })
        }
        const canonical = e => {
          const data = e.data, ref = data?.ref
          if (e.origin !== window.location.origin || e.source !== readerIframeEl?.contentWindow || data?.type !== 'dpr:reader-canonical' || !ref?.paperId || ref.paperId !== data.paperId || !dprSamePaper(current, ref)) return
          if (typeof ref.topic !== 'string' || typeof ref.name !== 'string') return
          if (current.paperId === ref.paperId && current.topic === ref.topic && current.name === ref.name && current.locationRevision === ref.locationRevision) return
          void navigation.navigate({ ...current, paperId: ref.paperId, collectionId: ref.collectionId, topic: ref.topic, name: ref.name, locationRevision: ref.locationRevision })
          window.dispatchEvent(new Event('dpr:library-updated'))
        }
        const deleted = e => {
          const notice = e.detail
          if (!notice || !committedDeleteNotices.has(notice)) return
          committedDeleteNotices.delete(notice)
          const isDeleted = () => !!current?.paperId && notice.paperIds.includes(current.paperId) && dprDeleteAffects(current, notice.target)
          void navigation.afterDelete(notice.next, isDeleted)
        }
        window.addEventListener('dpr:paper', on)
        window.addEventListener('dpr:delete-committed', deleted)
        window.addEventListener('message', canonical)
        return () => { navigation.dispose(); window.removeEventListener('dpr:paper', on); window.removeEventListener('dpr:delete-committed', deleted); window.removeEventListener('message', canonical) }
      }, [])
      useEffect(() => {
        let alive = true
        const layout = createDprReadingLayout(document, window, {
          show: t('showChat'), hide: t('hideChat'), resize: t('resizeChat'),
        })
        readingLayout = layout
        const readingContext = createDprReadingContext(clientApi || {}, () => displayedPaper.current, id => !!parseDprSession(id))
        const tick = () => {
          if (!alive) return
          const reading = readingContext.update(), { sessionId } = reading
          clientApi?.readerSeat?.update({ enabled: reading.enabled })
          const result = layout.update({ ...reading, controlsBottom: dprReaderControlsBottom(readerIframeEl) })
          // The iframe survives all ownership and tab changes; only visible anchors position it.
          const anchor = result.anchor
          const frozen = result.owner === 'reader' && !!anchor && switching && lastShownRef.current && Date.now() - lastShownRef.current < 5000
          if (!frozen) {
            let next = null
            if (anchor) {
              const r = anchor.getBoundingClientRect()
              if (r.width > 50 && r.height > 50) next = { visible: true, left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
            }
            setGeo(prev => {
              if (next) {
                lastShownRef.current = Date.now()
                return prev.visible && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height ? prev : next
              }
              return prev.visible ? { ...prev, visible: false } : prev
            })
          }
          // Fullscreen stacking belongs only to our iframe; native frame/panel styles stay untouched.
          if (readerIframeEl) {
            const layer = result.panel ? parseFloat(getComputedStyle(result.panel).getPropertyValue('--dsh-dockkit-dock-layer')) || 10 : 10
            const z = result.frame?.hasAttribute('data-rightbar-fullscreen') ? String(layer + 2) : '10'
            if (readerIframeEl.style.zIndex !== z) readerIframeEl.style.zIndex = z
          }
        }
        const stopContext = readingContext.subscribe(tick)
        tick()
        const timer = setInterval(tick, 200)
        window.addEventListener('resize', tick)
        window.addEventListener('dpr:layout', tick)
        document.addEventListener('fullscreenchange', tick)
        const observer = new MutationObserver(tick)
        observer.observe(document.body, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['data-nwl-active', 'data-dsh-workbench-frame', 'data-dsh-workbench-editor-collapsed', 'data-rightbar-fullscreen', 'data-rightbar-collapsed', 'data-sidebar-collapsed', 'data-dpr-visible', 'hidden', 'style', 'class'] })
        return () => {
          alive = false; stopContext(); clearInterval(timer); observer.disconnect(); layout.dispose()
          window.removeEventListener('resize', tick); window.removeEventListener('dpr:layout', tick)
          document.removeEventListener('fullscreenchange', tick)
          if (readingLayout === layout) readingLayout = null
        }
      }, [])
      if (!cur) return null
      const src = frameSource.current
      return createPortal(
        h('iframe', {
          ref: (el) => { readerIframeEl = el },
          onLoad: () => dprSyncReaderIdentity(readerIframeEl, displayedPaper.current, window.location.origin),
          src, title: t('pdfTab'),
          'data-dsh-plugin': '@fxz729/dsh-paper-workbench', 'data-dsh-surface': 'reader-overlay',
          style: {
            position: 'fixed', left: geo.left + 'px', top: geo.top + 'px',
            width: geo.width + 'px', height: geo.height + 'px', border: 'none',
            // 不用 display:none（布局归零会把 iframe 内滚动位置清零）；visibility 保留布局
            visibility: geo.visible ? 'visible' : 'hidden',
            pointerEvents: geo.visible ? 'auto' : 'none',
            // z-index 低于 overlayLayer(20) 与按钮组(45)：不挡拖拽手柄和弹层
            zIndex: 10, background: 'var(--dsw-alias-bg-layer-1, #f6f7f9)',
          },
        }),
        document.body,
      )
    }

    /* ---------- rightbar PDF 页签（只剩占位锚点 + 布局换位） ---------- */
    // Independent native rightbar pages. No companion session creation or global reader events.
    const desktopWindowAvailable = typeof window.__DSH_PAPER_WORKBENCH_WINDOW__ === 'function'
    const desktopWindowName = 'dsh-paper-workbench'
    const desktopWindowPath = '/paper-reader-desktop-window.html'
    const desktopResumeKey = 'dpr.desktop-window.last-paper'
    const desktopWindowLabel = desktopWindowAvailable ? '在独立窗口打开' : '打开专注阅读'
    // The desktop child allows inline CSS only. Copy already-loaded, same-origin
    // CSS rules, including CSS-in-JS sheets, without changing its security policy.
    function mirrorReaderStyles(doc) {
      const copies = new Map()
      // Native icons are SVG symbols referenced by fragment, scoped to one document.
      const sprite=doc.createElementNS('http://www.w3.org/2000/svg','svg')
      sprite.setAttribute('aria-hidden','true')
      sprite.style.cssText='width:0;height:0;position:absolute;pointer-events:none;overflow:hidden'
      const symbols=new Set()
      doc.body.append(sprite)
      const syncIcons=()=>{
        for(const symbol of document.querySelectorAll('svg symbol[id]')) {
          if(symbols.has(symbol.id) || symbol.closest('[data-conversation-content]'))continue
          const copy=doc.importNode(symbol,true)
          for(const el of copy.querySelectorAll('script,foreignObject,image'))el.remove()
          for(const el of [copy,...copy.querySelectorAll('*')]){
            for(const attr of [...el.attributes])if(/^on/i.test(attr.name)||(/href$/i.test(attr.name)&&!attr.value.startsWith('#')))el.removeAttribute(attr.name)
          }
          sprite.append(copy);symbols.add(symbol.id)
        }
      }
      syncIcons()
      for(const face of document.fonts)if(face.status==='loaded')try{doc.fonts.add(face)}catch{}
      const themeAttr=name=>/^data-(?:ds-(?:dark-theme|theme-source)|dsh-claude-(?:style|palette|palette-card|typeface|brand|composer-active|composer-layout|theme|font|density|motion|status-motion|chat-follow|chat-fold|chat-reveal|context-numbers|context-display|effort-accent|custom-palette|custom-edges|brand-ink))$/.test(name)
      const syncAttributes=()=>{
        for(const [from,to] of [[document.documentElement,doc.documentElement],[document.body,doc.body]]){
          for(const name of new Set([...from.getAttributeNames(),...to.getAttributeNames()]))if(themeAttr(name)){
            if(from.hasAttribute(name))to.setAttribute(name,from.getAttribute(name))
            else to.removeAttribute(name)
          }
        }
      }
      syncAttributes()
      const themes=new MutationObserver(records=>{if(records.some(r=>themeAttr(r.attributeName)))syncAttributes()})
      for(const node of [document.documentElement,document.body])themes.observe(node,{attributes:true})
      const sync = () => {
        const seen = new Set()
        for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) {
          if (sheet.disabled || (sheet.href && new URL(sheet.href).origin !== window.location.origin)) continue
          let rules
          try { rules=Array.from(sheet.cssRules).filter(rule=>rule.type!==CSSRule.FONT_FACE_RULE && rule.type!==CSSRule.IMPORT_RULE).map(rule=>rule.cssText.replace(/url\(["']?data:image[^)]*\)/gi,'none')).join('\n') } catch { continue }
          if (!rules) continue
          seen.add(sheet)
          let node = copies.get(sheet)
          if (!node) { node=doc.createElement('style');copies.set(sheet,node);doc.head.append(node) }
          if (node.textContent !== rules) node.textContent=rules
          node.media=sheet.media?.mediaText || ''
        }
        for (const [sheet,node] of copies) if (!seen.has(sheet)) { node.remove();copies.delete(sheet) }
        for(const [from,to] of [[document.documentElement,doc.documentElement],[document.body,doc.body]]){
          for(const attr of ['class','lang','dir','data-theme','data-color-scheme','data-appearance','data-platform']){
            if(from.hasAttribute(attr))to.setAttribute(attr,from.getAttribute(attr))
            else to.removeAttribute(attr)
          }
          for(const name of from.style) if(name.startsWith('--'))to.style.setProperty(name,from.style.getPropertyValue(name))
        }
      }
      sync()
      let timer
      const observer=new MutationObserver(()=>{clearTimeout(timer);timer=setTimeout(sync,100)})
      observer.observe(document.head,{childList:true,subtree:true,characterData:true})
      observer.observe(document.body,{attributes:true,attributeFilter:['class','data-theme']})
      observer.observe(document.documentElement,{attributes:true,attributeFilter:['class','data-theme','data-color-scheme']})
      return ()=>{clearTimeout(timer);observer.disconnect();themes.disconnect()}
    }
    const workbenchCSS = `[data-dpr-desktop-window]{background:var(--dsw-alias-bg-layer-1,#fafbf9);color:var(--dsw-alias-label-primary,#252824);font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif}
    [data-dpr-native-chat] .dsh-claude-home-panel{display:none!important}
    [data-dpr-native-chat] .dsh-mem-popover{max-height:var(--dpr-memory-room,38vh)!important;overflow-y:auto!important;overscroll-behavior:contain;box-sizing:border-box;scrollbar-width:thin}
    [data-dpr-native-chat] [data-slot="conversation.composer.bar"]{min-width:0}
    [data-dpr-native-chat] [data-conversation-scroll]{overscroll-behavior:contain}
    [data-dpr-native-chat] [data-conversation-content] pre{max-width:100%;overflow:auto}
    [data-dpr-native-chat] [data-conversation-content] img{max-width:100%;height:auto}
    [data-dpr-native-chat] [data-composer-seat]{min-width:0}
    [data-dpr-native-chat] [data-slot="conversation.composer.bar"]>div:not([data-slot]){max-width:100%;min-width:0}
    [data-dpr-native-chat] [data-conversation-content] [contenteditable=true]{min-height:68px;line-height:1.65;overflow-wrap:anywhere}
    [data-dpr-native-chat] [data-slot="conversation.input.left"]>*{flex-shrink:0}
    [data-dpr-native-chat] [data-conversation-content] [data-slot="conversation.hero.frame"]{min-width:0}
    [data-dpr-native-chat] [data-slot="conversation.composer.bar"]>div:first-child{border:none!important;box-shadow:none!important;background:transparent!important}
    [data-dpr-native-chat] [data-dsh-claude-part="composer-card-box"]{border:1px solid var(--dsw-alias-border-l1,#ddd)!important;border-radius:14px!important;background:var(--dsw-alias-bg-layer-1,#fff)!important;box-shadow:0 2px 10px #00000008!important}
    [data-dpr-native-chat] [data-dsh-claude-part="composer-card-box"]:focus-within{border-color:var(--dsw-alias-label-tertiary,#aaa)!important}
    [data-dpr-native-chat] [data-dsh-claude-part="input-scroll"]{box-shadow:none!important;border:none!important;background:transparent!important}
    [data-dpr-desktop-window]>header button,[data-dpr-chat-tools] button,[data-dpr-chat-tools] select{font:inherit;font-size:13px;white-space:nowrap;cursor:pointer;color:inherit;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:8px;padding:5px 10px;background:transparent}
    [data-dpr-desktop-window]>header button:hover,[data-dpr-chat-tools] button:hover,[data-dpr-desktop-window]>header button[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,#e9eee9)}
    [data-dpr-native-chat]{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;position:relative;background:var(--dsw-alias-bg-base,#fff)}
    [data-dpr-chat-tools]{box-sizing:border-box;display:flex;gap:8px;align-items:center;justify-content:flex-start;padding:7px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#ddd)}
    [data-dpr-chat-tools] select{min-width:65px;max-width:52%;background:var(--dsw-alias-bg-base,#fff)}
    [data-dpr-split]{cursor:col-resize;width:7px;flex:none;touch-action:none;background:linear-gradient(to right,transparent 3px,var(--dsw-alias-border-l1,#ddd) 3px 4px,transparent 4px)}
    [data-dpr-split]:is(:hover,:focus-visible,:active){background:var(--dsw-alias-interactive-bg-active,#dfebe5)}
    [data-dpr-split]:after{content:"";display:block;height:32px;width:3px;border-radius:3px;margin:0 auto;position:relative;top:46%;background:var(--dsw-alias-label-secondary,#777);opacity:.42}
    [data-dpr-desktop-window] [data-dsh-surface=sidebar]{max-width:960px;margin:auto}
    [data-dpr-desktop-window] [data-dpr-actions]{position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-layer-1,#fafbf9);padding-block:12px}
    [data-dpr-desktop-window] [data-dpr-library-kind=paper]{min-height:38px;border-bottom:1px solid var(--dsw-alias-border-l1,#eee)}
    [data-dpr-desktop-window] [data-dpr-library-kind=topic]{min-height:36px}
    [data-dpr-desktop-window] [data-dpr-actions]>span:nth-of-type(2){display:none}
    [data-dpr-desktop-window] [data-dpr-actions] input{width:100%;margin:6px 0 0!important;padding:10px 12px!important;font-size:14px!important}
    @media(min-width:760px){[data-dpr-desktop-window] [data-dpr-actions] .dpr-tool-caption{display:inline;margin-left:4px;font-weight:500}[data-dpr-desktop-window] [data-dpr-actions] button:first-of-type>span:first-child{display:none}}
    [data-dpr-desktop-window] [data-dpr-actions] button{border:1px solid var(--dsw-alias-border-l1,#ddd)!important;opacity:1!important}
    [data-dpr-desktop-window] [data-dpr-actions] button:hover{background:var(--dsw-alias-interactive-bg-hover,#eee)!important}
    [data-dpr-desktop-window] [data-dpr-actions] button{padding:4px 10px!important}
    [data-dpr-desktop-window] [data-dpr-actions]>span:first-child{font-size:17px!important}
    [data-dpr-desktop-window] [data-dpr-native-chat] [data-conversation-content]{min-width:0;min-height:0;flex:1}
    @media(max-width:760px){[data-dpr-split]{display:none}[data-dpr-native-chat]{position:absolute;inset:0 0 0 auto;z-index:3;width:min(100%,440px)!important;box-shadow:0 0 28px #0002}
    [data-dpr-desktop-window]>header{gap:4px!important;padding-inline:6px!important}[data-dpr-desktop-window]>header button{padding:4px 6px}}
    `
    let desktopWindow = null
    let notifyDesktopWindow = () => {}

    function desktopSessionId() {
      const workspace = clientApi?.uiWorkspace
      return currentSessionOf(workspace?.sessions?.list?.getSnapshot?.()) || clientApi?.sidebarRight?.mounted?.getSnapshot?.()
    }

    function openDesktopWindow(sessionId, paper, saveSource, focusOnly=false, wantChat=false) {
      const request = { sessionId: sessionId || desktopSessionId(), paper, saveSource, wantChat }
      try {
        if (desktopWindow && !desktopWindow.popup.closed && !!desktopWindow.embedded !== (focusOnly || !desktopWindowAvailable)) {
          toast('请先关闭当前阅读窗口，再切换打开方式')
          if(!desktopWindow.embedded)desktopWindow.popup.focus()
          return
        }
        if (!desktopWindow || desktopWindow.popup.closed) {
          if (!desktopWindowAvailable || focusOnly) {
            const body=document.createElement('section')
            body.setAttribute('data-dpr-focus','')
            Object.assign(body.style,{position:'fixed',inset:'40px 0 0',zIndex:51})
            document.body.append(body)
            desktopWindow={popup:window,body,request,embedded:true}
            notifyDesktopWindow(desktopWindow)
            return
          }
          if (!window.__DSH_PAPER_WORKBENCH_WINDOW__()) throw new Error('当前 DSH 未能授权独立窗口')
          const popup = window.open(desktopWindowPath, desktopWindowName)
          if (!popup) throw new Error('当前 DSH 未能打开独立窗口')
          const seat = { popup, request }
          desktopWindow = seat
          const loaded = () => {
            if (desktopWindow !== seat || popup.closed || popup.location.pathname !== desktopWindowPath || !popup.document.body) return
            if (seat.body) return
            seat.body = popup.document.body
            seat.releaseStyles=mirrorReaderStyles(popup.document)
            const fallback=popup.document.createElement('style')
            fallback.textContent=`.aag-menu .aag-discovery-avatar{display:none!important}
            .aag-menu button:has(>.aag-discovery-avatar)::before{content:'';display:inline-block;flex:none;width:22px;height:22px;border-radius:50%;background:radial-gradient(circle at 50% 37%,currentColor 0 19%,transparent 21%),radial-gradient(ellipse 54% 48% at 50% 100%,currentColor 0 64%,transparent 66%),color-mix(in srgb,currentColor 12%,transparent);color:light-dark(#556d8c,#b7c8df)}
            .aag-menu{overflow:auto!important;overscroll-behavior:contain;scrollbar-width:thin}`
            popup.document.head.append(fallback)
            Object.assign(seat.body.style,{margin:'0',height:'100vh',overflow:'hidden'})
            popup.document.documentElement.style.height='100%'
            popup.addEventListener('pagehide',seat.releaseStyles,{once:true})
            notifyDesktopWindow(seat)
          }
          const start = performance.now()
          const mount = () => {
            if (desktopWindow !== seat || popup.closed) return
            try { loaded() } catch (error) { if (error.name !== 'SecurityError') { popup.close(); toast(error.message); return } }
            if (seat.body) return
            if (performance.now() - start < 8000) setTimeout(mount, 25)
            else { popup.close(); toast('独立窗口加载超时，请重试') }
          }
          mount()
        } else {
          desktopWindow.request = request
          desktopWindow.apply?.(request)
          desktopWindow.popup.focus()
        }
      } catch (error) { toast(error.message) }
    }

    function DesktopWorkbenchSlot(runtime) {
      const [seat, setSeat] = useState(() => desktopWindow?.body ? desktopWindow : null)
      useEffect(() => {
        notifyDesktopWindow = setSeat
        if (desktopWindow?.body && !desktopWindow.popup.closed) setSeat(desktopWindow)
        return () => { notifyDesktopWindow = () => {}; if(desktopWindow?.embedded)desktopWindow.body.remove();else desktopWindow?.popup.close() }
      }, [])
      return seat && !seat.popup.closed ? createPortal(h(DesktopWorkbench, { seat,runtime }), seat.body) : null
    }

    // DSH menus and third-party dialogs call createPortal(..., document.body)
    // even when their trigger belongs to another window. Route only overlay
    // elements in the paper conversation subtree, before React mounts them.
    // MenuSurface moves its own backing in a layout effect. Leave that node alone.
    // Shared visual language for large and small library surfaces.
    const glyphs={
      library:'M4 4h4v16H4z M10 4h3v16h-3z M15 6l3-1 4 14-3 1z',
      folder:'M3 7V5a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
      paper:'M5 4a2 2 0 0 1 2-2h7l5 5v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z M13 2v6h6 M8 12h8 M8 16h6',
      info:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 11v5 M12 7.6v.4',
      back:'M14 6l-6 6 6 6',
      more:'M5 12h.5 M12 12h.5 M19 12h.5',
      star:'M12 3l2.85 5.85 6.45.93-4.66 4.55 1.1 6.42L12 17.72l-5.74 3.03 1.1-6.42L2.7 9.78l6.45-.93z',
      chat:'M4 4h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6 4V5a1 1 0 0 1 1-1z M7 9h10 M7 13h5',
      hide:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z M14 4v16 M8 9l3 3-3 3',
      settings:'M4 7h5m4 0h7M4 17h9m4 0h3M9 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
      plus:'M12 4v16 M4 12h16',
      upload:'M12 16V3 M7 8l5-5 5 5 M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
      translate:'M3 5h12 M9 2v3 M12 5c-1 5-4 9-9 11 M5 8c1 3 3 5 6 7 M13 21l4-11 4 11 M15 17h4',
      refresh:'M3 10a9 9 0 0 1 16-3l2 3 M21 5v5h-5 M21 14a9 9 0 0 1-16 3l-2-3 M3 19v-5h5',
      exit:'M10 4H4v16h6 M9 12h12 M16 7l5 5-5 5',
      check:'M4 12l5 5L20 6',
      down:'M6 9l6 6 6-6',
      clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 6v6l4 2'
    }
    function icon(name,size=16,filled=false) {
      return h('svg',{width:size,height:size,viewBox:'0 0 24 24','aria-hidden':'true',focusable:false,fill:filled?'currentColor':'none',stroke:'currentColor',strokeWidth:name==='more'?3:1.75,strokeLinecap:'round',strokeLinejoin:'round',style:{flex:'none',display:'inline-block',verticalAlign:'middle'}},h('path',{d:glyphs[name]}))
    }
    const uiKeys={recent:'dpr.recent.v1',starred:'dpr.favorites.v1'}
    function getIds(key) {
      try{const ids=JSON.parse(localStorage.getItem(key));return Array.isArray(ids)?ids.filter(id=>typeof id==='string'):[]}catch{return []}
    }
    function useShelf() {
      const read=()=>({recent:getIds(uiKeys.recent),starred:getIds(uiKeys.starred)})
      const [lists,set]=useState(read)
      useEffect(()=>{
        const refresh=e=>{if(!e.key||Object.values(uiKeys).includes(e.key))set(read())}
        window.addEventListener('storage',refresh);window.addEventListener('dpr:lists',refresh)
        return ()=>{window.removeEventListener('storage',refresh);window.removeEventListener('dpr:lists',refresh)}
      },[])
      return lists
    }
    function updateList(key,id,doc) {
      if(!id)return
      try{
        const ids=getIds(key), next=ids.filter(item=>item!==id)
        if(!ids.includes(id) || key===uiKeys.recent)next.unshift(id)
        localStorage.setItem(key,JSON.stringify(key===uiKeys.recent?next.slice(0,32):next))
        window.dispatchEvent(new Event('dpr:lists'))
      }catch{toast('本机偏好无法保存',doc)}
    }
    function usePaperUi() {
      const themes={slate:['#495e77','#b7c8df'],pine:['#3e655d','#aacfc1'],iris:['#645879','#d0c0e3'],clay:['#865643','#dfbaa7'],ink:['#53565c','#c7cbd0']}
      const tint=()=>{const pair=themes[localStorage.getItem('dpr.ui.theme')]||themes.slate;return 'light-dark('+pair.join(',')+')'}
      const prefs=()=>({tint:tint(),font:[13,14,16].includes(Number(localStorage.getItem('dpr.ui.font')))?Number(localStorage.getItem('dpr.ui.font')):14,density:localStorage.getItem('dpr.ui.density')==='compact'?'compact':'regular'})
      const [ui,change]=useState(prefs)
      useEffect(()=>{
        const update=e=>{if(!e.key || e.key.startsWith('dpr.ui.'))change(prefs())}
        window.addEventListener('storage',update)
        return ()=>window.removeEventListener('storage',update)
      },[])
      return ui
    }
    // A normal DSH workspace change transfers the current draft to an ordinary
    // session. Keep the chip, and provide a picker for paper-bound sessions here.
    function PaperPicker({seat,anchor,paper,pick,close}){
      const [model,set]=useState(null),[failed,fail]=useState(false),[q,search]=useState('')
      const root=React.useRef(null),doc=anchor.ownerDocument,win=doc.defaultView
      const place=()=>{
        const el=root.current
        if(!el)return
        const r=anchor.getBoundingClientRect(),w=Math.min(win.innerWidth-20,392),up=r.top>win.innerHeight-r.bottom
        Object.assign(el.style,{width:w+'px',maxHeight:Math.max(140,(up?r.top:win.innerHeight-r.bottom)-16)+'px',
          top:up?'auto':(r.bottom+6)+'px',bottom:up?(win.innerHeight-r.top+6)+'px':'auto',
          left:Math.min(win.innerWidth-w-10,Math.max(10,r.left))+'px'})
      }
      React.useLayoutEffect(()=>{
        place()
        anchor.setAttribute('aria-expanded','true')
        root.current?.querySelector('input')?.focus()
        const outside=e=>{if(!anchor.contains(e.target)&&!root.current?.contains(e.target))close()}
        const blur=()=>{if(doc.activeElement?.tagName==='IFRAME')close()}
        doc.addEventListener('pointerdown',outside,true);win.addEventListener('resize',place);win.addEventListener('blur',blur)
        return ()=>{anchor.setAttribute('aria-expanded','false');doc.removeEventListener('pointerdown',outside,true);win.removeEventListener('resize',place);win.removeEventListener('blur',blur)}
      },[anchor])
      useEffect(()=>{
        const abort=new AbortController()
        api('/library/tree',{signal:abort.signal}).then(tree=>{if(!abort.signal.aborted)set(dprLibraryModel(tree))}).catch(()=>{if(!abort.signal.aborted)fail(true)})
        return ()=>abort.abort()
      },[])
      const browse=()=>{close();pick(null)}
      const items=(model?.papers||[]).filter(item=>item.paperId && (item.name+' '+item.topic).toLowerCase().includes(q.toLowerCase().trim()))
        .sort((a,b)=>Number(b.paperId===paper.paperId)-Number(a.paperId===paper.paperId)||Number(b.topic===paper.topic)-Number(a.topic===paper.topic)||a.topic.localeCompare(b.topic))
      function keyboard(e){
        const rows=[...root.current.querySelectorAll('input,button')]
        if(e.key==='Escape'){e.preventDefault();close();anchor.focus()}
        if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();rows[(rows.indexOf(e.target)+rows.length+(e.key==='ArrowDown'?1:-1))%rows.length].focus()}
        if(e.key==='Enter'&&e.target.tagName==='INPUT'&&!e.nativeEvent.isComposing&&items.length){e.preventDefault();rows[1]?.click()}
      }
      return createPortal(h('section',{role:'dialog','data-dpr-picker':'','aria-label':'切换文献',ref:root,onKeyDown:keyboard},
        h('div',{},h('strong',null,'切换文献'),h('small',null,'每篇单独保存对话与草稿')),
        h('input',{type:'search',placeholder:'搜索标题或专题','aria-label':'在文献中搜索',value:q,onChange:e=>search(e.target.value)}),
        h('div',{className:'dpr-picker-list'},!items.length && h('p',null,failed?'读取文献失败，请返回文献库重试':model?'没有匹配的文献':'加载中…'),
          items.map(item=>h('button',{type:'button',key:item.paperId,title:item.name,'aria-current':item.paperId===paper.paperId?'true':undefined,
            onClick:()=>{close();if(item.paperId!==paper.paperId)pick(item)}},
            icon('paper'),h('span',null,h('b',null,item.name),h('small',null,item.topic)),item.paperId===paper.paperId&&icon('check')))),
        h('button',{onClick:browse},icon('library'),'打开文献库')),doc.body)
    }


    const PortalHost=React.createContext(null)
    function PaperOverlay({portal}) {
      const owner=React.useContext(PortalHost)
      return owner?.isConnected ? createPortal(portal.children,owner,portal.key) : portal
    }
    function usePaperPortals(body) {
      React.useLayoutEffect(()=>{
        if(!body || body===document.body)return
        const mod=require('react-dom'), adapter=mod.default
        const supported=adapter && adapter.createPortal===mod.createPortal &&
          Object.getOwnPropertyDescriptor(adapter,'createPortal')?.writable
        if(!supported){
          toast('当前 DSH 版本的浮层接口不可用。请退出独立窗口并选择专注阅读。',body.ownerDocument)
          return
        }
        const original=mod.createPortal
        const routed=(children,container,key)=>{
          const portal=original(children,container,key), props=children?.props
          // Desktop 0.3 uses a per-overlay layer instead of document.body.
          // Keep host menus unchanged unless React resolves our companion's context.
          if(container?.hasAttribute?.('data-document-portal')){
            return h(PaperOverlay,{key:portal.key,portal})
          }
          if(container!==document.body || !props || props['data-menu-backing']!=null)return portal
          if(!['menu','group','dialog','listbox','presentation','tooltip','alertdialog'].includes(props.role) &&
             !props['data-anchor-side'] && !props.style?.positionAnchor && !props.className?.includes?.('aag-menu'))return portal
          return h(PaperOverlay,{key:portal.key,portal})
        }
        adapter.createPortal=routed
        const win=body.ownerDocument.defaultView, doc=body.ownerDocument
        const openMenus=()=>[...body.querySelectorAll(':scope > [role="menu"],:scope > .aag-menu,:scope > [data-menu-material]')].filter(el=>el.getAttribute('aria-hidden')!=='true' && el.getClientRects().length)
        function trigger(el){
          const anchor=el.style.getPropertyValue('position-anchor')
          if(anchor && /^--[\w-]+$/.test(anchor)){
            const ref=[...body.querySelectorAll('[style*="anchor-name"]')].find(node=>node.style.getPropertyValue('anchor-name')===anchor)
            if(ref)return ref.matches('button')?ref:ref.querySelector('button')
          }
          if(el.id)return [...body.querySelectorAll('button[aria-controls]')].find(b=>b.getAttribute('aria-controls')===el.id)
        }
        // The expert plugin calculates coordinates in the main viewport.
        // Use the actual trigger and available space of the reader instead.
        function position(){
          for(const menu of body.querySelectorAll(':scope > .aag-menu')){
            const btn=trigger(menu)
            if(!btn)continue
            const rect=btn.getBoundingClientRect(),r={left:Math.round(rect.left),top:Math.round(rect.top),bottom:Math.round(rect.bottom)}
            const above=r.top-16, below=win.innerHeight-r.bottom-16, up=above>=Math.min(300,below)
            const w=Math.min(348,win.innerWidth-20)
            const values={left:Math.min(Math.max(10,r.left),win.innerWidth-w-10)+'px',top:up?'auto':r.bottom+6+'px',bottom:up?win.innerHeight-r.top+6+'px':'auto',width:w+'px','max-height':Math.max(80,up?above:below)+'px'}
            for(const [name,value] of Object.entries(values))if(menu.style.getPropertyValue(name)!==value||menu.style.getPropertyPriority(name)!=='important')menu.style.setProperty(name,value,'important')
          }
        }
        let placement
        const roots=new MutationObserver(()=>{
          placement?.disconnect()
          const expert=body.querySelector(':scope > .aag-menu')
          if(expert){
            position()
            placement=new MutationObserver(position)
            placement.observe(expert,{attributes:true,attributeFilter:['style']})
          }
        })
        roots.observe(body,{childList:true})
        const resize=new ResizeObserver(position)
        resize.observe(body)
        const outside=e=>{
          const menus=openMenus()
          if(!menus.length || menus.some(menu=>menu.contains(e?.target)))return
          const btn=trigger(menus[0])
          if(btn?.isConnected && !btn.contains(e?.target) && btn.getAttribute('aria-expanded')!=='false')btn.click()
        }
        const onBlur=()=>{if(doc.activeElement?.tagName==='IFRAME')outside()}
        const onKey=e=>{
          if(e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey)return
          const menu=openMenus().at(-1)
          if(!menu || !menu.contains(e.target) && !body.contains(e.target))return
          const btn=trigger(menu)
          if(!btn)return
          if(e.key==='Escape'){
            e.preventDefault()
            e.stopPropagation()
            if(!e.repeat){btn.click();btn.focus({preventScroll:true})}
            return
          }
          if(menu.getAttribute('role')!=='menu' || !['ArrowDown','ArrowUp','Home','End'].includes(e.key))return
          const rows=[...menu.querySelectorAll('button:not(:disabled)')].filter(item=>item.getClientRects().length)
          if(!rows.length)return
          e.preventDefault()
          const index=rows.indexOf(doc.activeElement)
          const next=e.key==='Home'?0:e.key==='End'?rows.length-1:e.key==='ArrowDown'?(index+1)%rows.length:index<1?rows.length-1:index-1
          rows[next].focus()
        }
        doc.addEventListener('pointerdown',outside,true)
        doc.addEventListener('keydown',onKey,true)
        win.addEventListener('blur',onBlur)
        win.addEventListener('resize',position)
        return ()=>{
          roots.disconnect();placement?.disconnect();resize.disconnect()
          doc.removeEventListener('pointerdown',outside,true)
          doc.removeEventListener('keydown',onKey,true)
          win.removeEventListener('blur',onBlur);win.removeEventListener('resize',position)
          if(adapter.createPortal===routed)adapter.createPortal=original
        }
      },[body])
    }

    function DesktopWorkbench({ seat,runtime }) {
      const { popup, body } = seat
      const popupDocument = body.ownerDocument
      const frame = React.useRef(null)
      const active = React.useRef(null)
      const busy = React.useRef(false)
      const session = React.useRef(seat.request.sessionId)
      const [paper, setPaper] = useState(null)
      const [status, setStatus] = useState('')
      const [moving, setMoving] = useState(false)
      const ui=usePaperUi()
      const [picker,setPicker]=useState(null)
      const [chatOpen,setChatOpen] = useState(()=>{
        const mode=localStorage.getItem('dpr.chat.start')
        return seat.request.wantChat || mode==='chat' || (mode!=='pdf' && localStorage.getItem('dpr.chat.open')==='1')
      })
      useEffect(()=>{
        const changed=e=>{if(e.key==='dpr.chat.width')setWidth(Math.max(30,Math.min(64,Number(e.newValue)||40)))}
        window.addEventListener('storage',changed)
        return ()=>window.removeEventListener('storage',changed)
      },[])
      const [visited,setVisited] = useState(chatOpen)
      usePaperPortals(seat.embedded||!paper||!visited?null:body)
      const chatState=React.useRef(chatOpen);chatState.current=chatOpen
      const [width,setWidth] = useState(()=>Math.max(30,Math.min(64,Number(localStorage.getItem('dpr.chat.width'))||40)))
      const [loading,setLoading]=useState(false)
      const [failed,setFailed]=useState(false)
      const [retry,setRetry]=useState(0)
      const adjust = value => {
        const size=Math.max(30,Math.min(64,Math.round(value)))
        setWidth(size)
        try{localStorage.setItem('dpr.chat.width',String(size))}catch{}
      }
      const showChat = value => {
        if(value)setVisited(true);else setPicker(null)
        chatState.current=value
        setChatOpen(value)
        try{localStorage.setItem('dpr.chat.open',value?'1':'0')}catch{}
      }
      const [resume, setResume] = useState(() => {
        try { return JSON.parse(localStorage.getItem(desktopResumeKey)) } catch { return null }
      })
      const flush = async () => {
        const target=frame.current
        if(!target)return
        const reader = target.contentWindow
        if (reader?.dpr && !reader.DprInk) {
          for(let i=0;i<80 && !reader.DprInk;i++)await new Promise(r=>setTimeout(r,50))
          if(!reader.DprInk)throw new Error('无法确认批注保存状态，请等待阅读器加载完成')
        }
        reader?.dpr?.savePosition?.()
        return reader?.DprInk?.flush?.()
      }
      const report = error => setStatus(error?.message || String(error))
      const transition = async request => {
        if (busy.current) throw new Error('文献工作台正在保存，请稍后再试')
        const targetSession = request.sessionId || session.current || desktopSessionId()
        const ref = request.paper
        setPicker(null)
        if(request.wantChat && ref)showChat(true)
        const src = ref ? dprDesktopReaderSource(ref, targetSession) : null
        if (ref && request.saveSource && active.current?.paperId === ref.paperId && targetSession === session.current) return
        session.current = targetSession
        setStatus('')
        if (src === active.current?.src && !ref?.variant) { await request.saveSource?.(); return }
        busy.current = true; setMoving(true)
        try {
          await request.saveSource?.()
          if (src !== active.current?.src || ref?.variant) await flush()
          if (popup.closed) return
          if (ref) {
            updateList(uiKeys.recent,ref.paperId,popupDocument)
            const refForResume = { paperId: ref.paperId, name: ref.name, topic: ref.topic }
            setResume(refForResume)
            try { localStorage.setItem(desktopResumeKey, JSON.stringify(refForResume)) } catch { /* Resume is optional if storage is blocked. */ }
          }
          const next = ref ? { ...ref, src, revision: (active.current?.revision || 0) + 1 } : null
          active.current = next
          setFailed(false);setLoading(!!next);setVisited(chatState.current)
          setPaper(next)
          if (!seat.embedded) popupDocument.title = next ? next.name + ' · 文献工作台' : '文献工作台'
        } finally { busy.current = false; if (!popup.closed) setMoving(false) }
      }
      useEffect(() => {
        const update = request => void transition(request).catch(report)
        seat.apply = update
        const syncTheme = () => {
          const computed = getComputedStyle(document.documentElement)
          body.style.colorScheme = computed.colorScheme
          for (const token of ['bg-layer-1', 'bg-layer-2', 'bg-base', 'label-primary', 'label-secondary', 'border-l1', 'interactive-bg-hover', 'interactive-bg-active', 'state-success-primary', 'brand-primary', 'button-primary-fill', 'label-primary-foreground']) {
            const name = '--dsw-alias-' + token
            const value = computed.getPropertyValue(name)
            if (value) body.style.setProperty(name, value)
          }
        }
        if(!seat.embedded)syncTheme()
        const theme = new MutationObserver(syncTheme)
        if(!seat.embedded)theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'] })
        const outside = event => { for (const close of [...transientClosers]) close(event) }
        const saveWindow = async () => {
          if (busy.current) { const error = new Error('正在保存，请稍后关闭窗口'); report(error); throw error }
          busy.current = true; setMoving(true)
          try { await flush() }
          catch (error) { report(error); throw error }
          finally { busy.current = false; setMoving(false) }
        }
        seat.save = saveWindow
        if(!seat.embedded)popup.__dprSaveWindow = saveWindow
        const onAsk=e=>{
          if(e.origin!==window.location.origin || e.source!==frame.current?.contentWindow || e.data?.type!=='dpr:companion-sent' || e.data.paperId!==active.current?.paperId)return
          showChat(true)
        }
        const jump=e=>{
          const a=e.target?.closest?.('[data-dpr-native-chat] a[href*="/paper-reader/"]')
          if(!a || !body.contains(a))return
          const params=new URL(a.href).searchParams,page=Number(params.get('page'))
          if(!Number.isInteger(page)||page<1)return
          e.preventDefault();e.stopImmediatePropagation()
          const ref=active.current
          if(!ref || (params.get('paperId') ? params.get('paperId')!==ref.paperId : params.get('name')!==ref.name || params.get('topic')!==ref.topic))return report(new Error('引用属于另一篇文献，请在文献库中打开'))
          frame.current?.contentWindow?.dpr?.jumpPage(page,params.get('q')||'')
          if (popup.innerWidth<=760)showChat(false)
        }
        const canonical=e=>{
          const ref=e.data?.ref
          if(e.origin!==window.location.origin || e.source!==frame.current?.contentWindow || e.data?.type!=='dpr:reader-canonical' || !ref?.paperId || ref.paperId!==active.current?.paperId || typeof ref.name!=='string'||typeof ref.topic!=='string')return
          const changed={paperId:ref.paperId,name:ref.name,topic:ref.topic}
          active.current={...active.current,...changed}
          setPaper(value=>value?.paperId===ref.paperId?{...value,...changed}:value)
          setResume(changed)
          if(!seat.embedded)popupDocument.title=ref.name+' · 文献工作台'
          try{localStorage.setItem(desktopResumeKey,JSON.stringify(changed))}catch{}
        }
        popup.addEventListener('message',canonical)
        const settings = e=>{
          if(e.origin!==window.location.origin || e.source!==frame.current?.contentWindow || !['dpr:open-translation-settings','dpr:open-settings'].includes(e.data?.type))return
          openBatchDialog({target:e.data.target==='data'?'data':'translation'},popupDocument)
        }
        popup.addEventListener('message',settings)
        popup.addEventListener('message',onAsk)
        popup.addEventListener('click',jump,true)
        const closed = () => {
          if (desktopWindow === seat) { desktopWindow = null; notifyDesktopWindow(null) }
        }
        popupDocument.addEventListener('pointerdown', outside, true)
        popupDocument.addEventListener('focusin', outside, true)
        popup.addEventListener('pagehide', closed, { once: true })
        update(seat.request)
        return () => {
          popup.removeEventListener('message',canonical)
          popup.removeEventListener('message',settings)
          popup.removeEventListener('message',onAsk)
          popup.removeEventListener('click',jump,true)

          seat.apply = null; theme.disconnect()
          popupDocument.removeEventListener('pointerdown', outside, true)
          popupDocument.removeEventListener('focusin', outside, true)
          if (!popup.closed && popup.__dprSaveWindow === saveWindow) delete popup.__dprSaveWindow
          popup.removeEventListener('pagehide', closed)
        }
      }, [seat])

      const back = async () => {
        if(!seat.embedded)return window.__DSH_PAPER_WORKBENCH_WINDOW__('focus')
        try{await seat.save();desktopWindow=null;notifyDesktopWindow(null);body.remove()}catch(error){report(error)}
      }
      const retryReader = async () => {
        if(frame.current?.contentWindow?.dpr){setLoading(false);setFailed(false);return}
        try{await flush();setLoading(true);setFailed(false);setRetry(n=>n+1)}catch(error){report(error)}
      }
      useEffect(()=>{
        if(!loading || !paper)return
        const timer=setTimeout(()=>{if(!frame.current?.contentWindow?.dpr){setLoading(false);setFailed(true)}},15000)
        return ()=>clearTimeout(timer)
      },[loading,paper,retry])
      const togglePicker=e=>{
        const trigger=e.target?.closest?.('button[aria-label="选择工作区"],button[aria-label="Choose workspace"],button[aria-label="Select workspace"]')
        if(!trigger)return
        e.preventDefault();e.stopPropagation()
        setPicker(node=>node===trigger?null:trigger)
      }
      const [progress,setProgress]=useState('')
      useEffect(()=>{
        setProgress('')
        if(!paper)return
        let listen
        const attach=()=>{
          listen?.disconnect()
          const doc=frame.current?.contentDocument
          if(!doc)return
          const update=()=>{
            const input=doc.querySelector('#page-input,#page-num,input[type=number]')
            const total=doc.getElementById('page-total')?.textContent?.match(/[0-9]+/)?.[0]
            const page=Number(input?.value||input?.textContent)
            if(page&&total)setProgress(page+' / '+total+' 页')
          }
          update()
          listen=new MutationObserver(update)
          const bar=doc.getElementById('page-total')?.parentElement
          if(bar)listen.observe(bar,{childList:true,subtree:true,characterData:true})
          return update
        }
        const target=frame.current
        let read=attach()
        const onload=()=>{read=attach()}
        target?.addEventListener('load',onload)
        const timer=setInterval(()=>{if(!target?.ownerDocument.hidden)read?.()},750)
        return ()=>{clearInterval(timer);listen?.disconnect();target?.removeEventListener('load',onload)}
      },[paper?.paperId,retry])
      const label=chatOpen?'收起对话':'论文对话'
      const exit=seat.embedded?'退出专注':'返回聊天'
      return h('main', { 'data-dpr-desktop-window': '',style:{width:'100%',height:'100%',display:'flex',flexDirection:'column',minHeight:0,'--dpr-font':ui.font+'px','--paper-accent':ui.tint}} ,
        h('style',null,workbenchCSS),
        h('header',{style:{display:'flex',alignItems:'center',gap:10,minHeight:48,padding:'0 14px',borderBottom:'1px solid var(--dsw-alias-border-l1,#ddd)'}},
          paper ? h('button',{type:'button',title:t('library'),'aria-label':t('library'),disabled:moving,onClick:()=>void transition({}).catch(report)},icon('back'),h('span',{className:'dpr-optional'},t('library'))) : icon('library',21),
          h(paper?'button':'div',{'data-dpr-doc-title':'',...(paper?{type:'button','aria-label':'切换文献',title:paper.name+' · 点击切换文献','aria-haspopup':'dialog',onClick:e=>{const trigger=e.currentTarget;setPicker(node=>node===trigger?null:trigger)}}:{})},
            h('strong',{title:paper?.name},paper?.name||'文献工作台'),
            paper&&icon('down',14)),
          h('div',{'data-dpr-doc-meta':''},paper?.topic&&h('span',{title:paper.topic},paper.topic),progress&&h('span',null,progress)),
          !paper && resume?.paperId && h('button',{type:'button','data-major':'',disabled:moving,title:resume.name,onClick:()=>void transition({paper:resume}).catch(report)},icon('clock'),'继续上次阅读'),
          paper && h('button',{type:'button','data-major':'',title:label,'aria-label':label,'aria-expanded':chatOpen,onClick:()=>showChat(!chatOpen)},icon(chatOpen?'hide':'chat'),h('span',null,label)),
          paper && h('button',{type:'button',title:'工作台设置','aria-label':'工作台设置',onClick:()=>{
            let binding
            try{binding=JSON.parse(frame.current?.dataset.dprSession)}catch{}
            openBatchDialog({target:'reading',...(binding?.paperId===paper.paperId?{paperId:paper.paperId,chatSession:binding.sessionId}:{})},popupDocument)
          }},icon('settings')),
          h('button',{type:'button',title:exit,'aria-label':exit,onClick:back},icon('exit'),h('span',{className:'dpr-optional'},exit))),
        picker && paper && h(PaperPicker,{seat,anchor:picker,paper,pick:next=>void transition({paper:next}).catch(report),close:()=>setPicker(null)}),
        status && h('div',{role:'alert',style:{padding:'6px 12px',color:'#ab513c'}},status),
        paper ? h('div',{style:{display:'flex',position:'relative',flex:1,minHeight:0}},
          h('div',{style:{flex:1,minWidth:0,position:'relative'}},
            h('iframe',{key:paper.revision+'-'+retry,ref:frame,src:paper.src,title:t('pdfTab'),'data-dpr-desktop-reader':'',style:{display:'block',width:'100%',height:'100%',border:0},
              onLoad:e=>{const target=e.currentTarget;if(target!==frame.current)return;setLoading(false);setFailed(!target.contentWindow?.dpr && !target.contentWindow?.DprInk)}}),
            (loading||failed) && h('div',{role:'status',style:{position:'absolute',inset:0,display:'grid',placeContent:'center',gap:12,background:'var(--dsw-alias-bg-layer-1,#fafbf9)'}},failed?'阅读器未能加载':'正在打开文献…',failed && h('button',{onClick:retryReader,style:S.btnGhost},'重新加载'))),
          chatOpen && h('div',{'data-dpr-split':'',role:'separator',tabIndex:0,'aria-orientation':'vertical','aria-label':'调整聊天栏宽度','aria-valuenow':width,'aria-valuemin':30,'aria-valuemax':64,
            onPointerDown:e=>e.currentTarget.setPointerCapture(e.pointerId),
            onPointerMove:e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)){const rect=e.currentTarget.parentNode.getBoundingClientRect();adjust(100*(rect.right-e.clientX)/rect.width)}},
            onDoubleClick:()=>adjust(40),onKeyDown:e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();adjust(width+(e.key==='ArrowLeft'?2:-2))}}}),
          visited && h('aside',{'data-dpr-native-chat':'',onClickCapture:togglePicker,style:{width:'clamp(345px,'+width+'%,calc(100% - 310px))',display:chatOpen?'flex':'none'}},
            h(PortalHost.Provider,{value:body},h(PaperChat,{key:paper.paperId,paper,runtime,frame}))))
          : h('div',{style:{flex:'1 1 auto',minHeight:0}},h(LibraryTree,{...clientApi,wide:true,surfaceDocument:body.ownerDocument,dockOpen:ref=>transition({paper:ref})})))
    }

    function NativePaperConversation({sessionId,useSession,useSessions,useConversation,renderFactorySlot}) {
      const session=useSession(value=>value)
      const conversation=useConversation(value=>value)
      const blank=useSessions(state=>state.byId[sessionId]?.blank)
      const active=conversation.activeTargets.size>0 || (!session.blank && !session.awaitingFirstTurn) || session.running
      const settling=!active && !session.promptAttempted && session.openState==='loading' && blank!==true
      const hero=!active && !session.promptAttempted && (session.openState==='open' || blank===true)
      return renderFactorySlot('conversation.content',{variant:'embedded',phase:settling?'settling':hero?'hero':'active',hero},{
        slots:{views:PaperChatView}
      })
    }
    function PaperChatView({renderSlot}) { return renderSlot('conversation.session',{view:'chat'}) }
    // DSH renders the conversation in a portal. The style plugin's observer in
    // the opener cannot see the child document, but its CSS and preferences can
    // be shared. Highlight ranges never replace or wrap React-owned text.
    function watchPaperMotion(panel,prefs={}) {
      const doc=panel.ownerDocument, win=doc.defaultView
      const reduce=win.matchMedia('(prefers-reduced-motion: reduce)')
      const enabled=()=>doc.body.hasAttribute('data-dsh-claude-style') &&
        doc.body.dataset.dshClaudeMotion!=='reduced' && !reduce.matches && !doc.hidden
      const reveal=()=>prefs.reveal!==false && enabled() && doc.body.hasAttribute('data-dsh-claude-chat-reveal')
      const registry=win.CSS?.highlights, buckets=[], pending=[], lengths=new WeakMap(), marked=new Set()
      let raf=0, timer=0
      function stop(){
        win.cancelAnimationFrame(raf);raf=0
        pending.length=0
        for(const [key,bucket] of buckets)if(registry?.get(key)===bucket)registry.delete(key)
        buckets.length=0
        for(const node of marked)node.removeAttribute('data-dsh-claude-message-enter')
        marked.clear()
      }
      function tick(time){
        raf=0
        if(!reveal()){stop();return}
        for(let i=pending.length-1;i>=0;i--){
          const entry=pending[i],age=Math.floor((time-entry.start)/32)
          if(!entry.range.startContainer.isConnected || age>=7){
            entry.bucket?.delete(entry.range);pending.splice(i,1);continue
          }
          const target=buckets[Math.max(0,age)][1]
          if(target!==entry.bucket){
            entry.bucket?.delete(entry.range)
            target.add(entry.range);entry.bucket=target
          }
        }
        if(pending.length)raf=win.requestAnimationFrame(tick)
      }
      const fade=text=>{
        if(!text.length || !registry || !win.Highlight || !reveal())return
        if(!text.parentElement?.closest('[data-streaming]') || text.parentElement.closest('code,pre,math,svg'))return
        const start=lengths.get(text)||0
        lengths.set(text,text.length)
        if(text.length<=start || text.length-start>800)return
        if(!buckets.length){
          for(let n=0;n<7;n++){
            const key='dpr-reveal-'+n,bucket=new win.Highlight()
            buckets.push([key,bucket]);registry.set(key,bucket)
          }
        }
        const range=doc.createRange()
        range.setStart(text,start);range.setEnd(text,text.length)
        pending.push({range,start:win.performance.now()})
        if(!raf)raf=win.requestAnimationFrame(tick)
      }
      const enter=bubble=>{
        if(!enabled()||prefs.send===false||bubble.hasAttribute('data-dsh-claude-message-enter'))return
        const composer=panel.querySelector('[data-composer-card]')
        if(prefs.flight&&composer&&bubble.animate){
          const source=composer.getBoundingClientRect(),to=bubble.getBoundingClientRect()
          const dy=Math.min(panel.clientHeight*.8,source.top-to.top)
          if(dy>16){
            bubble.animate([{transform:'translateY('+dy+'px) scale(.92)',opacity:.26},{transform:'none',opacity:1}],
              {duration:310,easing:'cubic-bezier(.2,.78,.23,1)'}).id='dpr-paper-flight'
            return
          }
        }
        marked.add(bubble);bubble.setAttribute('data-dsh-claude-message-enter','')
        // Some Claude Style releases only insert their keyframes after a send in
        // the main document. Fall back locally if that sheet is still missing.
        if(win.getComputedStyle(bubble).animationName==='none'&&bubble.animate){
          bubble.animate([{opacity:.5,transform:'translateY(5px) scale(.98)'},{opacity:1,transform:'none'}],
            {duration:240,easing:'cubic-bezier(.22,.75,.25,1)'})
        }
        win.clearTimeout(timer)
        timer=win.setTimeout(()=>{
          for(const node of marked)node.removeAttribute('data-dsh-claude-message-enter')
          marked.clear()
        },600)
      }
      const observer=new win.MutationObserver(changes=>{
        if(!enabled())return
        for(const change of changes){
          if(change.type==='characterData'){fade(change.target);continue}
          for(const node of change.addedNodes){
            if(node.nodeType===3){fade(node);continue}
            if(node.nodeType!==1||!node.isConnected)continue
            const bubble=node.matches('[data-message-bubble]')?node:node.querySelector('[data-message-bubble]')
            if(bubble && bubble.closest('[data-chat-flow-kind="user"]'))enter(bubble)
            if(!node.closest('[data-streaming]')&&!node.querySelector('[data-streaming]'))continue
            const walker=doc.createTreeWalker(node,4)
            let text
            while((text=walker.nextNode()))fade(text)
          }
        }
      })
      observer.observe(panel,{subtree:true,childList:true,characterData:true})
      return ()=>{observer.disconnect();win.clearTimeout(timer);stop()}
    }
    function PaperChat({paper,runtime,frame}) {
      const [items,setItems]=useState([])
      const toolsRef=React.useRef(null)
      useEffect(()=>{
        const source=clientApi.uiWorkspace.sessions.list
        if(!source?.subscribe)return
        const onChange=()=>{
          const index=source.getSnapshot().byId
          setItems(previous=>{
            let touched=false
            const updated=previous.map(row=>{
              const live=index[row.sessionId]
              if(!live)return row
              const title=typeof live.title==='string'?live.title:row.title
              const running=live.running??row.running,blank=live.blank??row.blank
              if(row.title===title&&row.running===running&&row.blank===blank)return row
              touched=true
              return {...row,title,running,blank}
            })
            return touched?updated:previous
          })
        }
        return source.subscribe(onChange)
      },[])
      useEffect(()=>{
        const panel=toolsRef.current?.parentElement
        if(!panel)return
        const owner=panel.ownerDocument.defaultView
        const fitMenu=()=>{
          const trigger=panel.querySelector('.dsh-mem-pill-hit')
          if(!trigger)return
          const top=toolsRef.current?.getBoundingClientRect().bottom||panel.getBoundingClientRect().top
          const room=Math.max(80,Math.floor(trigger.getBoundingClientRect().top-top-20))
          panel.style.setProperty('--dpr-memory-room',room+'px')
        }
        const size=new ResizeObserver(fitMenu)
        size.observe(panel)
        owner.addEventListener('resize',fitMenu)
        panel.addEventListener('pointerdown',fitMenu,true)
        const update=()=>{
          fitMenu()
          const chip=panel.querySelector('button[aria-label="选择工作区"],button[aria-label="Choose workspace"],button[aria-label="Select workspace"]')
          if(chip){chip.title='切换文献，保留本篇聊天和草稿';chip.setAttribute('aria-haspopup','dialog')}
          if(panel.ownerDocument===document || !document.documentElement.hasAttribute('data-dsh-claude-style'))return
          const composer=panel.querySelector('[data-slot="conversation.composer.bar"]')
          if(!composer)return
          // Mirror presentation markers only. Never copy session data, editable contents or commands.
          const original=document.querySelector('[data-slot="main.conversation"] [data-slot="conversation.composer.bar"]')
          const tokens=new Map()
          for(const source of original?.parentElement?.querySelectorAll('[data-dsh-claude-part]')||[]){
            for(const cls of source.classList)if(cls.includes('_'))tokens.set(cls,source.getAttribute('data-dsh-claude-part'))
          }
          for(const node of composer.querySelectorAll('[class]')){
            const part=[...node.classList].map(k=>tokens.get(k)).find(Boolean)
            if(part && /composer|input|toolbar|send-button|model-button/.test(part) && !node.hasAttribute('data-dsh-claude-part'))node.setAttribute('data-dsh-claude-part',part)
          }
          composer.setAttribute('data-dsh-claude-holds','composer-card')
          composer.parentElement?.setAttribute('data-dsh-claude-part','composer-stack')
          composer.closest('[data-composer-seat]')?.setAttribute('data-dsh-claude-part','composer-seat')
        }
        let scheduled
        const observer=new MutationObserver(()=>{if(!scheduled)scheduled=setTimeout(()=>{scheduled=null;update()},60)})
        observer.observe(panel,{childList:true,subtree:true})
        update()
        return ()=>{observer.disconnect();size.disconnect();owner.removeEventListener('resize',fitMenu);panel.removeEventListener('pointerdown',fitMenu,true);clearTimeout(scheduled)}
      },[])
      const sessionKey='dpr.companion.v2.'+paper.paperId
      const [choice,choose]=useState(()=>{try{return JSON.parse(localStorage.getItem(sessionKey))?.sessionId||''}catch{return ''}})
      const [attempt,again]=useState(0)
      const [modes,setModes]=useState([])
      const [mode,setMode]=useState('')
      const [contextMode,showContextMode]=useState('')
      const contextLabels={paper:'本篇检索',quote:'只读选文',custom:'自定义',workflow:'跟随 DSH'}
      useEffect(()=>{
        const doc=toolsRef.current.ownerDocument,win=doc.defaultView
        const changed=e=>{
          if(e.origin!==win.location.origin||e.source!==doc.querySelector('#dpr-batch-dialog iframe')?.contentWindow)return
          if(e.data?.type==='dpr:chat-context'&&e.data.sessionId===actualId.current)showContextMode(e.data.mode)
        }
        win.addEventListener('message',changed)
        return ()=>win.removeEventListener('message',changed)
      },[])
      const [locked,setLocked]=useState(false)
      const actualId=React.useRef('')
      const desired=React.useRef('')
      const reopen=(id,preset='')=>{
        setLocked(false);desired.current=preset
        setReference(null);choose(id);again(n=>n+1)
      }
      const [reference,setReference]=useState(null)
      const [error,setError]=useState('')
      const [phase,setPhase]=useState('正在打开论文伴读…')
      useEffect(()=>{
        if(!reference)return
        const panel=toolsRef.current?.parentElement
        if(panel)return watchPaperMotion(panel,reference.motion)
      },[reference])
      React.useLayoutEffect(()=>{
        if(frame.current)frame.current.dataset.dprSession=reference?JSON.stringify({paperId:paper.paperId,sessionId:reference.chosen.sessionId,n:reference.chosen.n}):'pending'
      },[paper.revision,reference])

      useEffect(()=>{
        const abort=new AbortController()
        let held,unmounted=false
        async function bind(){
          const list=await api('/sessions/open',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({paperId:paper.paperId,newConversation:choice==='new',preferredId:choice==='new'?undefined:choice,agentPreset:desired.current||undefined}),signal:abort.signal})
          abort.signal.throwIfAborted()
          const chosen=(choice==='new'?null:list.sessions.find(x=>x.sessionId===choice)) || list.sessions.at(-1)
          if(chosen?.sessionId?.startsWith('dpr-v2-') && !chosen.sessionId.startsWith('dpr-v2-'+paper.paperId+'-'))throw Error('该会话不属于本篇文献，请重新加载')
          if(!chosen?.sessionId)throw Error('未找到可用的论文会话，请重试')
          desired.current=''
          setItems(list.sessions)
          showContextMode(list.contextMode||'')
          setModes(list.presets||[]);setMode(list.agentPreset||list.defaultPreset||'')
          actualId.current=chosen.sessionId;setLocked(Boolean(list.unavailablePreset))
          if(list.unavailablePreset){
            throw Error('此会话使用的模式「'+list.unavailablePreset+'」已停用。原记录仍在，重新启用该模式后可继续。也可以新建本篇对话。')
          }
          if(list.switched)void clientApi.uiWorkspace.sessions.refreshList?.()?.catch?.(()=>{})
          setPhase('正在同步会话…')
          const sessions=clientApi.uiWorkspace.sessions
          for(let i=0;i<150;i++){
            abort.signal.throwIfAborted()
            if(sessions.list.getSnapshot().byId[chosen.sessionId])break
            if(i===0 || i===50)void sessions.refreshList?.()?.catch?.(()=>{})
            await new Promise(resolve=>setTimeout(resolve,100))
          }
          abort.signal.throwIfAborted()
          if(!sessions.list.getSnapshot().byId[chosen.sessionId])throw Error('论文会话未同步，请重试')
          setPhase('正在载入对话…')
          // DSH 0.3 only subscribes the native transcript while a conversation facet is held.
          // The composer alone can still send messages when the transcript is detached.
          held=sessions.retain(chosen.sessionId,{source:'sidebarChat',facets:{conversation:true},signal:abort.signal})
          let timeout
          try {await Promise.race([held.ready,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('会话连接超时，请重试')),30000)})])}
          finally{clearTimeout(timeout)}
          if(!unmounted && !abort.signal.aborted){
            const index=sessions.list.getSnapshot().byId
            setItems(list.sessions.map(item=>({...item,title:index[item.sessionId]?.title})))
            try{localStorage.setItem(sessionKey,JSON.stringify({paperId:paper.paperId,sessionId:chosen.sessionId,n:chosen.n}))}catch{}
            setReference({held,chosen,motion:list.chatMotion})
            if(frame.current)frame.current.dataset.dprSession=JSON.stringify({paperId:paper.paperId,sessionId:chosen.sessionId,n:chosen.n})
          }
        }
        setReference(null);setError('');setPhase('正在打开论文伴读…')
        const target=frame.current
        if(target)target.dataset.dprSession='pending'
        bind().catch(reason=>{if(!abort.signal.aborted)setError(reason.message)})
        return ()=>{
          unmounted=true
          if(target)delete target.dataset.dprSession
          // The provider flushes drafts in its own unmount effects. Release only afterwards.
          const ref=held
          if(!ref)abort.abort()
          else setTimeout(()=>{abort.abort();ref.release()},0)
        }
      },[paper.paperId,choice,attempt])
      return h(React.Fragment,null,
        h('div',{ref:toolsRef,'data-dpr-chat-tools':'','data-process-motion':reference?.motion?.wait!==false&&items.some(i=>i.sessionId===reference?.chosen.sessionId&&i.running)?'active':undefined},
          h('strong',{title:'历史仅显示当前文献的会话'},'本篇对话'),
          items.length>0 && h('select',{'aria-label':'论文会话',value:reference?.chosen.sessionId||actualId.current||choice,title:'选择本篇历史会话',onChange:e=>reopen(e.target.value)},
            items.map(row=>h('option',{key:row.sessionId,value:row.sessionId},'会话 '+row.n+(typeof row.title==='string'&&row.title&&!row.blank?' · '+row.title.slice(0,54):'')+(row.running?' · 生成中':'')))),
          modes.length>0 && reference && h('select',{'aria-label':'对话模式','data-dpr-preset':'',value:mode,disabled:!items.find(x=>x.sessionId===reference.chosen.sessionId&&x.blank&&!x.running),title:contextMode&&contextMode!=='workflow'?'会话隔离搭配标准模式使用。请先改为「跟随 DSH」再切换预设。':'仅在首次发送前可以切换模式',onChange:e=>reopen(reference.chosen.sessionId,e.target.value)},
            modes.map(row=>h('option',{key:row.id,value:row.id,disabled:!!contextMode&&contextMode!=='workflow'&&row.id!=='standard',title:row.id==='standard'?'':'切换其他预设前请先使用「跟随 DSH」'},({standard:'标准',chat:'聊天',ptc:'PTC',minimal:'精简',cordis:'Cordis'})[row.id]||row.label||row.id))),
          reference && contextMode && h('button',{type:'button','data-dpr-context':contextMode,'aria-label':'会话隔离 · '+contextLabels[contextMode],title:'设置本会话的提示词、插件上下文和工具',onClick:e=>openBatchDialog({target:'context',chatSession:reference.chosen.sessionId,paperId:paper.paperId},e.currentTarget.ownerDocument)},contextLabels[contextMode],icon('down',13)),
          h('button',{disabled:!reference&&!error,title:'为本篇文献开启对话。未发送的空会话会继续使用。',onClick:()=>reopen('new')},icon('plus',15),'新对话')),
        reference ? h(runtime.SessionProvider,{session:reference.held},runtime.renderSlot('dpr.paper.conversation',{}))
          : h('div',{role:'status',style:{padding:20}},error||phase,locked && h('div',{style:{marginTop:12}},h('button',{style:S.btnGhost,onClick:()=>reopen('new')},'用可用模式新建本篇对话')),error && h('div',{style:{marginTop:10}},h('button',{style:S.btnGhost,onClick:()=>reopen(actualId.current||choice)},'重新检查'))))
    }

    function windowChoices(sessionId,paper,saveSource) {
      const items=[{label:'专注阅读（应用内）',run:()=>openDesktopWindow(sessionId,paper,saveSource,true)}]
      if(desktopWindowAvailable)items.unshift({label:desktopWindowLabel,run:()=>openDesktopWindow(sessionId,paper,saveSource)})
      items.push({label:desktopWindowAvailable?'配置独立窗口与安装位置…':'配置独立窗口…',run:()=>openBatchDialog({target:'window'})})
      return items
    }
    function DesktopWindowButton({ sessionId, paper, saveSource, style }) {

      return h('button', { type: 'button', 'data-dpr-popup-open': paper ? 'reader' : 'library',
        style: { ...style, flex: 'none' }, title: desktopWindowLabel, 'aria-label': desktopWindowLabel,
        onClick: e => openDesktopWindow(sessionId, paper, saveSource,e.shiftKey),
        onContextMenu: e => showLibraryMenu(e,windowChoices(sessionId,paper,saveSource)) },
      h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M14 4h6v6M20 4l-8 8M11 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-6' })))
    }

    function DockLibraryTab(props) {
      const open = useCallback(paper => clientApi.dockReading.openPaper(paper, props.sessionId), [props.sessionId])
      return h(LibraryTree, { ...clientApi, wide: true, dockOpen: open, popupSessionId: props.sessionId })
    }

    function DockReaderTab(props) {
      const info = props.useTabInfo(), params = info.tab.navigation?.params, workspaceSessionId = props.sessionId
      const occurrence = JSON.stringify([workspaceSessionId, info.tab.id, info.tab.contentId, info.tab.navigation?.address])
      const frameRef = React.useRef(null), anchorRef = React.useRef(null), initial = React.useRef(null), [error, setError] = useState(''), [canonical, setCanonical] = useState(null)
      if (!initial.current || initial.current.occurrence !== occurrence || (initial.current.empty && params !== undefined)) {
        try { initial.current = { ...clientApi.dockReading.resolve(workspaceSessionId, info.tab), occurrence } }
        catch (cause) { initial.current = { error: cause.message, occurrence } }
      }
      useEffect(() => {
        if (initial.current.empty) return clientApi.dockReading.mountEmpty(workspaceSessionId, info.tab)
        if (initial.current.error) return
        void clientApi.dockReading.warmup(workspaceSessionId, initial.current.ref)
        const detach = clientApi.dockReading.mountPage(workspaceSessionId, info.tab.id, initial.current.ref, initial.current.src, () => anchorRef.current, info.tab)
        frameRef.current = clientApi.dockReading.frame(workspaceSessionId, info.tab.id)
        return () => { detach(); frameRef.current = null }
      }, [workspaceSessionId, info.tab.id, occurrence, initial.current.src, initial.current.empty])
      useEffect(() => { void clientApi.dockReading.visible(workspaceSessionId, info.tab.id, info.tab.visible) }, [workspaceSessionId, info.tab.id, info.tab.visible])
      useEffect(() => {
        const message = event => {
          const data = event.data, ref = data?.ref
          if (event.origin !== window.location.origin || event.source !== frameRef.current?.contentWindow || data?.type !== 'dpr:reader-canonical' || !ref?.paperId || ref.paperId !== initial.current.ref?.paperId || data.paperId !== ref.paperId) return
          if (typeof ref.name === 'string' && typeof ref.topic === 'string') setCanonical({ name: ref.name, topic: ref.topic })
        }
        window.addEventListener('message', message); return () => window.removeEventListener('message', message)
      }, [])
      const companion=()=>{
        const ref=initial.current.ref
        if(!ref)return
        const paper={...ref,...(frameRef.current?.contentWindow?.dpr?.current?.()||{}),...(canonical||{})}
        openDesktopWindow(workspaceSessionId,paper,async()=>{
          frameRef.current?.contentWindow?.dpr?.savePosition?.(true)
          await clientApi.dockReading.save(workspaceSessionId,info.tab.id)
        },!!desktopWindow?.embedded,true)
      }
      useEffect(()=>{
        const receive=e=>{
          if(e.origin!==window.location.origin || e.source!==frameRef.current?.contentWindow || e.data?.type!=='dpr:companion-sent' || !initial.current.ref?.paperId || e.data.paperId!==initial.current.ref.paperId)return
          if(frameRef.current?.getClientRects().length)companion()
        }
        window.addEventListener('message',receive)
        return ()=>window.removeEventListener('message',receive)
      },[canonical,workspaceSessionId,info.tab.id])
      const back = async () => {
        setError('')
        try { await clientApi.dockReading.save(workspaceSessionId, info.tab.id, info.tab); info.tab.actions.openTab('dpr-library', { revealIfOpened: true }) } catch (cause) { setError(cause.message || String(cause)) }
      }
      return h('section', { 'data-dpr-dock-reader': '', style: { width: '100%', height: '100%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
        h('div', { style: { flex: 'none', display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', fontSize: 12 } }, h('button', { type: 'button', onClick: () => void back() }, '‹ ', t('library')), h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, canonical?.name || initial.current.ref?.name || t('pdfTab')),
          initial.current.ref && h('button',{type:'button',title:'与这篇文献单独对话，保留工作区聊天','aria-label':'本篇对话',onClick:companion},icon('chat',14),h('span',null,'本篇对话')),
          initial.current.ref && h(DesktopWindowButton, {
            sessionId: workspaceSessionId, paper: { ...(frameRef.current?.contentWindow?.dpr?.current?.() || initial.current.ref), ...(canonical || {}) },
            saveSource: async () => {
              frameRef.current?.contentWindow?.dpr?.savePosition?.(true)
              await clientApi.dockReading.save(workspaceSessionId, info.tab.id)
            },
            style: { border: '1px solid var(--dsw-alias-border-l1,#dbe4d8)', borderRadius: 5, padding: '3px 5px', color: 'inherit', background: 'transparent', cursor: 'pointer' },
          })),
        (error || initial.current.error) && h('p', { role: 'status' }, error || initial.current.error),
        !initial.current.error && h('div', { ref: anchorRef, 'data-dpr-dock-anchor': '', style: { flex: '1 1 auto', minHeight: 0, minWidth: 0, width: '100%' } }))
    }

    function BarePdfRoot(props) {
      const active = props.active !== false && props.canShow !== false
      useEffect(() => {
        if (active && props.isReaderExpanded?.(props.sessionId) === true) props.layoutService.openRightbar(true, false)
        // The official seat reports its own presentation when this override is released.
      }, [active, props.sessionId, props.layoutService])
      return h('div', {
        'data-dpr-root': '', 'data-dpr-tab': '1', 'data-dpr-session': props.sessionId,
        'data-dpr-visible': active ? 'true' : 'false', 'data-dsh-surface': 'rightbar-root-anchor',
        style: { position: 'absolute', inset: 0, width: '100%', height: '100%', minWidth: 0, minHeight: 0,
          margin: 0, padding: 0, border: 0, borderRadius: 0, overflow: 'hidden' },
      })
    }

    function PdfTab(props) {
      // Native identity plus actual DOM visibility distinguish keepMounted background tabs.
      const info = props.useTabInfo?.()
      const hasPaper = !!localStorage.getItem('dpr.last')
      return h('div', {
        'data-dsh-surface': 'rightbar-tab-anchor',
        'data-dpr-tab': '1',
        'data-dpr-session': props.sessionId,
        'data-dpr-tab-id': info?.tab?.id,
        'data-dpr-visible': info?.tab?.visible === false ? 'false' : 'true',
        style: { width: '100%', height: '100%' },
      }, hasPaper ? null : h('div', { style: { padding: '16px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, #656d76)' } }, '← 从文献库选择一篇论文'))
    }

    /* ---------- 对话列头部的 [🕐历史 / ＋新建] 浮动按钮组 ----------
       官方 header.actions 是 session 作用域 slot，动态包（ModuleLoader）注册的条目
       不被渲染（实测：register 成功但零渲染）——退化为 fixed 浮动组，portal 到 body，
       200ms 轮询对齐对话列头部右侧原生按钮的左缘；仅当前会话是伴读会话（dpr-）时显示。
       历史点开下拉：该论文全部会话（真实标题+日期），点哪条进哪条。 */
    function parseDprSession(sid) {
      const stable = dprSessionPaper(sid)
      if (stable) return stable
      if (typeof sid !== 'string' || !sid.startsWith('dpr-')) return null
      try {
        const body = sid.slice(4)
        const m = body.match(/-(\d+)$/)
        const n = m ? +m[1] : 1
        const b64 = (m ? body.slice(0, -m[0].length) : body).replaceAll('-', '+').replaceAll('_', '/')
        const bin = atob(b64)
        const decoded = decodeURIComponent([...bin].map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''))
        const sep = decoded.indexOf('/')
        if (sep <= 0 || sep === decoded.length - 1) return null
        return { topic: decoded.slice(0, sep), name: decoded.slice(sep + 1), n }
      } catch { return null }
    }

    function SessionActions(props) {
      const { uiWorkspace } = props
      const [curSid, setCurSid] = useState(null)
      const [anchor, setAnchor] = useState(null) // {top, right} | null
      const [open, setOpen] = useState(false)
      const [list, setList] = useState(null)
      const btnRef = React.useRef(null)
      const popRef = React.useRef(null)
      const [popPos, setPopPos] = useState(null)

      // 轮询：当前会话 + 对话列头部锚点（跟随换位/拖拽/折叠/会话切换）
      useEffect(() => {
        let alive = true, padded = null, oldPad = null
        const clearPadding = () => {
          if (padded?.getAttribute('data-dpr-pad') === '1') {
            if (oldPad === null) padded.removeAttribute('data-dpr-pad'); else padded.setAttribute('data-dpr-pad', oldPad)
          }
          padded = null
        }
        const tick = () => {
          if (!alive) return
          let next = null
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const cur = currentSessionOf(snap)
            setCurSid((prev) => (prev === cur ? prev : cur))
            const col = Array.from(document.querySelectorAll('[data-rightbar-col]'))
              .map(el => dprConversationColumn(el.parentElement)).find(el => dprVisibleElement(el, window))
            const conv = col?.querySelector('[data-phase]')
            if (col && conv && typeof cur === 'string' && cur.startsWith('dpr-')) {
              const r = col.getBoundingClientRect()
              if (r.width > 200) {
                // 贴头部右端：preset 徽标之右、系统控件（utilities/corner，哪个可见用哪个）之左；
                // Only our local stylesheet reserves header space; native owner keeps its chrome.
                const visibleDock = selector => Array.from(col.querySelectorAll(selector)).find(el => dprVisibleElement(el, window))
                const dock = visibleDock('[class*="headerUtilities"]') || visibleDock('[class*="headerCorner"]')
                const localDock = col.closest('[data-dpr-layout-frame]') ? dock : null
                if (padded !== localDock) {
                  clearPadding()
                  if (localDock) { padded = localDock; oldPad = padded.getAttribute('data-dpr-pad'); padded.setAttribute('data-dpr-pad', '1') }
                }
                const leftEdge = dock ? dock.getBoundingClientRect().left : r.right - 12
                next = { top: Math.round(r.top + 10), right: Math.round(window.innerWidth - leftEdge + 6) }
              }
            }
            if (!next) clearPadding()
          } catch { /* 目录未就绪 */ }
          setAnchor((prev) => (prev && next && prev.top === next.top && prev.right === next.right) || (!prev && !next) ? prev : next)
        }
        tick()
        const timer = setInterval(tick, 200)
        window.addEventListener('dpr:layout', tick)
        return () => {
          alive = false
          clearInterval(timer); clearPadding()
          window.removeEventListener('dpr:layout', tick)
        }
      }, [uiWorkspace])

      // 阅读器当前文献（dpr.last 恢复 + 保存后实际 display commit）。侧栏点论文只保证阅读器切换，
      // 会话列切换是尽力而为（activateSession 轮询 6s 后静默放弃）——两者可能脱钩：
      // 此时「历史/新建」若跟着会话列走，会在用户正看的另一篇论文上建会话（实测踩坑）。
      // 这里以「正在看的文献」为准；脱钩时给 ⚠ 一键对齐入口（把会话列切回当前文献）。
      const [viewed, setViewed] = useState(() => {
        try { return JSON.parse(localStorage.getItem('dpr.last') || 'null') } catch { return null }
      })
      useEffect(() => {
        const on = e => setViewed(e.detail.paper)
        window.addEventListener('dpr:paper-displayed', on)
        return () => window.removeEventListener('dpr:paper-displayed', on)
      }, [])

      const chatPaper = parseDprSession(curSid)
      const paper = viewed || chatPaper
      const mismatch = !!(curSid && viewed && !(list?.some(s => s.sessionId === curSid) || dprSamePaper(chatPaper, viewed)))

      // 下拉打开时拉该论文的会话列表；点外面关闭
      useEffect(() => {
        if (!open || !paper) return undefined
        setList(null)
        api('/sessions?' + new URLSearchParams(paper.paperId ? { paperId: paper.paperId } : { topic: paper.topic, name: paper.name }))
          .then((d) => setList(d.sessions)).catch(() => setList([]))
        const onDown = (e) => {
          if (popRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        transientClosers.add(onDown)
        return () => { transientClosers.delete(onDown); document.removeEventListener('mousedown', onDown) }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [open, paper?.topic, paper?.name])

      if (!paper || !anchor) return null

      let titles = {}
      try {
        const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
        for (const s of list ?? []) {
          const title = snap?.byId?.[s.sessionId]?.title
          if (title) titles[s.sessionId] = title
        }
      } catch { /* 标题不可读时用 会话N */ }

      const iconBtn = {
        width: '28px', height: '28px', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '14px',
        display: 'grid', placeItems: 'center',
        color: 'var(--dsw-alias-label-tertiary, #656d76)',
        background: 'var(--dsw-alias-bg-base, #fff)',
      }

      return createPortal(
        h('div', {
          'data-dsh-plugin': '@fxz729/dsh-paper-workbench', 'data-dsh-surface': 'session-actions',
          style: { position: 'fixed', top: anchor.top + 'px', right: anchor.right + 'px', display: 'flex', gap: '2px', zIndex: 45 },
        },
          viewed?.paperId && h(DesktopWindowButton, {
            sessionId: curSid, paper: viewed, style: iconBtn,
            saveSource: async () => {
              const reader = readerIframeEl?.contentWindow
              reader?.dpr?.savePosition?.(true)
              await reader?.DprInk?.flush?.()
            },
          }),
          mismatch && h('button', {
            style: { ...iconBtn, color: 'var(--dsw-alias-state-warn, #d29922)' },
            title: t('sync'),
            onClick: () => window.dispatchEvent(new CustomEvent('dpr:enter', { detail: { topic: viewed.topic, name: viewed.name, paperId: viewed.paperId } })),
          }, '⚠'),
          h('button', {
            ref: btnRef, style: iconBtn, title: t('history'),
            onClick: () => {
              if (!open && btnRef.current) {
                const r = btnRef.current.getBoundingClientRect()
                setPopPos({ top: Math.round(r.bottom + 6), right: Math.round(window.innerWidth - r.right) })
              }
              setOpen(!open)
            },
          }, '🕐'),
          h('button', {
            style: iconBtn, title: t('newChat'),
            onClick: () => window.dispatchEvent(new CustomEvent('dpr:newchat', { detail: { topic: paper.topic, name: paper.name, paperId: paper.paperId } })),
          }, '＋'),
          open && createPortal(
            h('div', {
              ref: popRef,
              'data-dsh-plugin': '@fxz729/dsh-paper-workbench', 'data-dsh-surface': 'session-history',
              style: {
                position: 'fixed', top: (popPos?.top ?? 40) + 'px', right: (popPos?.right ?? 20) + 'px',
                minWidth: '220px', maxWidth: '320px', maxHeight: '50vh', overflowY: 'auto', zIndex: 90,
                background: 'var(--dsw-alias-bg-base, #fff)', border: '.5px solid var(--dsw-alias-border-l3, #e2e5ea)',
                borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.14)', padding: '4px',
              },
            },
              list === null
                ? h('div', { style: { padding: '10px 12px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #656d76)' } }, '…')
                : list.map((s) => {
                    const active = s.sessionId === curSid
                    return h('div', {
                      key: s.sessionId,
                      onClick: () => {
                        setOpen(false)
                        if (!active) window.dispatchEvent(new CustomEvent('dpr:enter', { detail: { topic: paper.topic, name: paper.name, n: s.n, paperId: paper.paperId, sessionId: s.sessionId } }))
                      },
                      style: {
                        padding: '7px 10px', borderRadius: '7px', cursor: 'pointer', fontSize: '13px',
                        color: active ? 'var(--dsw-alias-state-business-primary, #0969da)' : 'var(--dsw-alias-label-primary, #24292f)',
                        background: active ? 'var(--dsw-alias-bg-active, rgba(9,105,218,.10))' : 'none',
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      },
                    },
                      (s.running ? '● ' : '') + (titles[s.sessionId] || `${t('session')} ${s.n}`),
                      h('span', { style: { float: 'right', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #656d76)', marginLeft: '12px' } },
                        s.updatedAt ? new Date(s.updatedAt).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }) : ''),
                    )
                  }),
            ),
            document.body,
          ),
        ),
        document.body,
      )
    }

    /* ---------- 侧栏文献库树（接管 sidebar.workspaces） ---------- */
    const S = {
      root: { padding: '4px 0 12px', fontSize: '13px', color: 'var(--dsw-alias-label-primary, #24292f)' },
      head: { display: 'flex', alignItems: 'center', gap: '4px', padding: '8px 10px 6px', fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #656d76)' },
      iconBtn: { cursor: 'pointer', border: 'none', background: 'none', color: 'inherit', padding: '0 4px', fontSize: '13px', opacity: .75 },
      // 页内弹窗（Electron 无 window.prompt）与空库入口按钮
      btnPrimary: { fontSize: '13px', padding: '5px 14px', borderRadius: '6px', border: 'none', cursor: 'pointer', background: 'var(--dsw-alias-button-primary-fill, #1f6feb)', color: 'var(--dsw-alias-button-primary-foreground, #fff)' },
      btnGhost: { fontSize: '13px', padding: '5px 14px', borderRadius: '6px', cursor: 'pointer', background: 'none', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      linkBtn: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', padding: '4px 10px', borderRadius: '6px', cursor: 'pointer', background: 'none', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', color: 'var(--dsw-alias-label-action-primary, #0969da)' },
      topicHead: { display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 8px', margin: '1px 6px 0', borderRadius: '6px', cursor: 'pointer', fontWeight: 600, userSelect: 'none' },
      caret: { fontSize: '10px', color: 'var(--dsw-alias-label-secondary, #656d76)', transition: 'transform .12s', display: 'inline-block' },
      items: { marginLeft: '14px' },
      item: { display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 8px', margin: '0 6px', borderRadius: '6px', cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      active: { background: 'var(--dsw-alias-bg-active, rgba(9,105,218,.12))', color: 'var(--dsw-alias-label-action-primary, #0969da)', fontWeight: 600 },
      sessionItem: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      empty: { padding: '10px 12px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)', lineHeight: 1.6 },
      running: { color: 'var(--dsw-alias-state-success-primary, #1a7f37)', fontSize: '9px' },
      // 收起态（rail）：官方 rail 的控件是 36×36 圆形按钮、左对齐
      rail: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' },
      railBtn: { width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'none', borderRadius: '50%', color: 'var(--dsw-alias-label-primary, #24292f)', cursor: 'pointer', fontSize: '17px', padding: '0' },
    }

    /* ---------- 页内文本输入弹窗：Electron 渲染进程不实现 window.prompt
       （实测同版本 Electron 调用即抛 "prompt() is not supported"，桌面端点「＋」
       曾因此毫无反应），一律走 createPortal 挂 document.body，避免被侧栏 overflow 裁剪。 ---------- */
    const transientClosers = new Set()
    function useTransientClose(close, enabled = true) {
      const ref = React.useRef(null), latest = React.useRef(close)
      latest.current = close
      useEffect(() => {
        if (!enabled) return
        const outside = event => { if (ref.current && ref.current.ownerDocument === event.target?.ownerDocument && !ref.current.contains(event.target)) latest.current() }
        transientClosers.add(outside)
        return () => transientClosers.delete(outside)
      }, [enabled])
      return ref
    }
    function AskText(props) {
      const { title, confirmText, cancelText, onConfirm, onCancel, initial } = props
      const [v, setV] = useState(() => initial ?? '')   // 上游写法：惰性初值（避免每次渲染重算）
      const ref = React.useRef(null)
      const panel = React.useRef(null) // Editable working window: keep drafts across focus changes.
      useEffect(() => {
        ref.current?.focus()
        if (ref.current && initial) ref.current.select() // 重命名场景：默认选中旧名，直接覆盖输入
      }, [])
      const submit = () => { const s = v.trim(); if (s) onConfirm(s) }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', font: 'inherit' },
      },
        h('div', {
          ref: panel,
          style: { width: '320px', maxWidth: '90vw', padding: '16px', borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.3)', background: 'var(--dsw-alias-bg-layer-1, #ffffff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '13px', fontWeight: 600, margin: '0 0 10px' } }, title),
          h('input', {
            ref, value: v, type: 'text',
            style: { width: '100%', boxSizing: 'border-box', fontSize: '13px', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', color: 'inherit', outline: 'none' },
            onChange: (e) => setV(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); else if (e.key === 'Escape') onCancel() },
          }),
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', margin: '12px 0 0' } },
            h('button', { type: 'button', style: S.btnGhost, onClick: onCancel }, cancelText),
            h('button', { type: 'button', style: S.btnPrimary, onClick: submit }, confirmText))))
    }

    /* ---------- 破坏性操作确认弹窗（删除专用）----------
       与 AskText 同一套 portal + 页内弹窗约定：Electron 渲染进程不支持 window.confirm/prompt。
       契约要求：文案必须**逐条列出将删除的内容**，且清单来自服务端 dry-run（delete-plan），
       不允许前端自己拼。专题删除额外要求输入专题名（type-to-confirm）。 */
    function ConfirmDelete(props) {
      const { title, body, detail, notDeleted, confirmText, cancelText, requireText, onConfirm, onCancel } = props
      const panel = useTransientClose(() => { if (!props.busy) onCancel() })
      const [typed, setTyped] = useState('')
      const ok = !props.busy && (!requireText || typed.trim() === requireText)
      return h('div', {
        role: props.dialogLabel ? 'dialog' : undefined, 'aria-label': props.dialogLabel,
        style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', font: 'inherit' },
        onClick: () => { if (!props.busy) onCancel() },
      },
        h('div', {
          style: { width: '380px', maxWidth: '92vw', maxHeight: '86vh', overflow: 'auto', padding: '16px', borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.3)', background: 'var(--dsw-alias-bg-layer-1, #ffffff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
          ref: panel, onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '13px', fontWeight: 600, margin: '0 0 8px' } }, title),
          body ? h('div', { style: { fontSize: '12.5px', lineHeight: 1.6 } }, body) : null,
          detail ? h('div', {
            style: { margin: '8px 0 0', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', fontSize: '11.5px', lineHeight: 1.7, maxHeight: '32vh', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
          }, detail) : null,
          notDeleted ? h('div', { style: { marginTop: '8px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary, #656d76)', lineHeight: 1.6 } }, notDeleted) : null,
          props.error ? h('div', { role: 'alert', style: { marginTop: '8px', whiteSpace: 'pre-wrap' } }, props.error) : null,
          requireText ? h('input', {
            value: typed, type: 'text', placeholder: requireText, 'aria-label': requireText, disabled: !!props.busy,
            style: { width: '100%', boxSizing: 'border-box', marginTop: '10px', fontSize: '13px', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', color: 'inherit', outline: 'none' },
            onChange: (e) => setTyped(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && ok) onConfirm(); else if (e.key === 'Escape' && !props.busy) onCancel() },
          }) : null,
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', margin: '12px 0 0' } },
            h('button', { type: 'button', style: S.btnGhost, disabled: !!props.busy, onClick: onCancel }, cancelText),
            h('button', {
              type: 'button',
              style: { ...S.btnPrimary, ...(ok ? {} : { opacity: .5, cursor: 'default' }) },
              disabled: !ok,
              onClick: () => { if (ok) onConfirm() },
            }, confirmText))))
    }

    function openBatchDialog(settings = false, document = window.document) {
      const settingsTarget = settings && typeof settings === 'object' && ['data', 'translation','reading','zotero','enrichment','parser','context','window'].includes(settings.target) ? settings.target : (settings === true ? 'translation' : null)
      const openRef=settings
      settings = settingsTarget !== null // React passes a click event when used as a button handler.
      const existing = document.getElementById('dpr-batch-dialog')
      if (existing) {
        if (!existing.open) existing.showModal()
        if (settings) {
          const frame = existing.querySelector('iframe')
          const notify = () => frame?.contentWindow?.postMessage({ type: settingsTarget === 'translation' ? 'dpr:open-translation-settings' : 'dpr:open-settings', target: settingsTarget }, window.location.origin)
          if (frame && !frame.hasAttribute('data-dpr-batch-ready')) frame.addEventListener('load', notify, { once: true })
          notify()
        }
        return
      }
      const dialog = document.createElement('dialog')
      dialog.id = 'dpr-batch-dialog'
      dialog.setAttribute('aria-label', '文献工作台 · 批量翻译')
      Object.assign(dialog.style, { width: 'min(1160px,96vw)', height: 'min(900px,94vh)', maxWidth: '96vw', maxHeight: '94vh', padding: '0', overflow: 'hidden', boxSizing: 'border-box', border: '1px solid var(--dsw-alias-border-l1, #cbd8d1)', borderRadius: '18px', boxShadow: '0 24px 100px #10291f40', background: 'var(--dsw-alias-bg-layer-1, #f7f9f6)' })
      const close = document.createElement('button')
      close.type = 'button'; close.textContent = '关闭面板  ×'
      close.setAttribute('aria-label','关闭工作台面板')
      Object.assign(close.style, { position: 'absolute', right: '14px', top: '10px', zIndex: 2, cursor: 'pointer', font: 'inherit', fontSize: '12px', border: '1px solid var(--dsw-alias-border-l1, #cbd8d1)', color: 'var(--dsw-alias-label-secondary, #486252)', background: 'var(--dsw-alias-bg-layer-1, #f7f9f6)', borderRadius: '8px', padding: '5px 10px' })
      close.onclick = async () => {
          if(frame.contentDocument?.querySelector('#endpoint-dialog[open]')){
            const hint=frame.contentDocument.getElementById('cfg-status')
            if(hint)hint.textContent='请先保存或取消端点编辑，再关闭面板'
            hint?.scrollIntoView({block:'nearest'});return
          }
          if(frame.contentWindow?.confirmChatChanges&&!await frame.contentWindow.confirmChatChanges())return
          dialog.close()
        }
      const frame = document.createElement('iframe')
      // settings=translation remains the legacy deep-link for compatibility.
      const query=new URLSearchParams()
      if(settings)query.set('settings',settingsTarget)
      if(desktopWindowAvailable)query.set('windowReady','1')
      if(openRef?.paperId)query.set('paperId',openRef.paperId)
      if(openRef?.collectionId)query.set('collectionId',openRef.collectionId)
      if(openRef?.chatSession)query.set('chatSession',openRef.chatSession)
      frame.src = '/paper-reader/batch' + (query.size?'?'+query:''); frame.title = '文献工作台 · 批量翻译'
      frame.addEventListener('load', () => frame.setAttribute('data-dpr-batch-ready', ''))
      Object.assign(frame.style, { width: '100%', height: '100%', border: '0', paddingTop: '46px', boxSizing: 'border-box', display: 'block' })
      const title=document.createElement('strong')
        title.textContent='文献工作台'
        title.style.cssText='position:absolute;top:13px;left:22px;font:600 14px "Segoe UI","Microsoft YaHei UI",sans-serif;color:var(--dsw-alias-label-primary,#23333c)'
        dialog.append(title,close, frame); document.body.appendChild(dialog)
      // This is a working window, not a transient menu. Focus changes and Escape must
      // never tear down its iframe (and an endpoint form being filled by copy/paste).
      dialog.addEventListener('cancel', event => event.preventDefault())
      dialog.addEventListener('close', () => {
        window.dispatchEvent(new Event('dpr:library-updated'))
        dialog.remove()
      }, { once: true })
      dialog.showModal()
    }

    // Directory input supplies File objects, never a server-side directory path.
    const safeImportPart = value => !!value && value !== '.' && value !== '..' && !/[\\/\\\\:\u0000-\u001f]/.test(value)
    function directoryPdfs(files) {
      return files.filter(file => {
        const parts = (file.webkitRelativePath || '').split('/')
        return parts.length > 1 && parts.every(safeImportPart) && parts.at(-1) === file.name
          && /\.pdf$/i.test(file.name) && !/-(en|zh|dual)\.pdf$/i.test(file.name)
      })
    }
    function directoryPlan(files, topic, papers) {
      const key = name => name.normalize('NFC').toLowerCase()
      const seen = new Set(papers.filter(p => p.topic.normalize('NFC').toLowerCase() === topic.normalize('NFC').toLowerCase()).map(p => key(p.name)))
      return files.map(file => {
        const name = key(file.name.replace(/\.pdf$/i, '')), conflict = seen.has(name)
        seen.add(name)
        return { file, conflict }
      })
    }

    // One transient menu; its listeners are disposed on dismiss or tree unmount.
    const libraryMenus = new WeakMap()
    function showLibraryMenu(event, items) {
      event.preventDefault(); event.stopPropagation()
      const document = event.currentTarget.ownerDocument, window = document.defaultView
      libraryMenus.get(document)?.()
      const menu = document.createElement('div'), previousFocus = document.activeElement
      menu.setAttribute('data-dpr-command-menu','');menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', t('library'))
      Object.assign(menu.style, { position: 'fixed', zIndex: 100000, minWidth: '180px', maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', overflow: 'auto', padding: '5px', borderRadius: '8px', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)', boxShadow: '0 6px 24px #0004', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)' })
      const close = () => {
        transientClosers.delete(outside)
        menu.remove(); document.removeEventListener('pointerdown', outside, true); document.removeEventListener('click', outside, true)
        document.removeEventListener('keydown', keydown, true); window.removeEventListener('resize', close); window.removeEventListener('blur', close)
        if (libraryMenus.get(document) === close) libraryMenus.delete(document)
        if (previousFocus?.isConnected) previousFocus.focus?.()
      }
      const outside = e => { if (!menu.contains(e.target)) close() }
      const keydown = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const buttons = [...menu.querySelectorAll('button:not(:disabled)')], i = buttons.indexOf(document.activeElement)
          buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
        }
      }
      for (const item of items) {
        const button = document.createElement('button')
        button.type = 'button'; button.setAttribute('role', 'menuitem'); button.textContent = item.label; button.disabled = !!item.disabled
        Object.assign(button.style, { display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', border: 0, borderRadius: '4px', background: 'transparent', color: 'inherit', font: 'inherit', cursor: item.disabled ? 'default' : 'pointer', opacity: item.disabled ? '.45' : '1' })
        button.onmouseenter = () => { button.style.background = 'var(--dsw-alias-interactive-bg-hover, #eee)' }
        button.onmouseleave = () => { button.style.background = 'transparent' }
        button.onclick = () => { close(); Promise.resolve().then(item.run).catch(err => toast(t('libraryActionFail') + ': ' + err.message, document)) }
        menu.appendChild(button)
      }
      document.body.appendChild(menu)
      const r = menu.getBoundingClientRect(), target=event.currentTarget.getBoundingClientRect()
      menu.style.left = Math.max(8, Math.min(event.clientX||target.left, window.innerWidth - r.width - 8)) + 'px'
      menu.style.top = Math.max(8, Math.min(event.clientY||target.bottom, window.innerHeight - r.height - 8)) + 'px'
      document.addEventListener('pointerdown', outside, true); document.addEventListener('click', outside, true)
      document.addEventListener('keydown', keydown, true); window.addEventListener('resize', close); window.addEventListener('blur', close)
      libraryMenus.set(document, close)
      menu.querySelector('button:not(:disabled)')?.focus()
      transientClosers.add(outside)
    }

    async function copyLibraryPath(path, document = window.document) {
      try { await document.defaultView.navigator.clipboard.writeText(path); toast(t('pathCopied'), document); return } catch { /* permission denied / insecure context */ }
      const dialog = document.createElement('dialog'), hint = document.createElement('p'), text = document.createElement('textarea'), close = document.createElement('button')
      dialog.setAttribute('aria-label', t('copyPath'))
      Object.assign(dialog.style, { width: 'min(520px,85vw)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)' })
      hint.textContent = t('copyPathHint'); text.value = path; text.readOnly = true; text.setAttribute('aria-label', t('copyPath'))
      Object.assign(text.style, { width: '100%', height: '90px', boxSizing: 'border-box' })
      close.type = 'button'; close.textContent = t('ok'); close.onclick = () => dialog.close()
      dialog.append(hint, text, close); dialog.addEventListener('close', () => dialog.remove(), { once: true })
      document.body.appendChild(dialog); dialog.showModal(); text.focus(); text.select()
    }

    const libraryDetails = new WeakMap()
    function openPaperDetails(ref, document = window.document) {
      const view = document.defaultView
      const key = ref.paperId ? 'paperId' : 'collectionId', id = ref[key]
      if (!id) return
      if (document.getElementById('dpr-paper-details-dialog')) return
      const dialog = document.createElement('dialog'), frame = document.createElement('iframe')
      dialog.id = 'dpr-paper-details-dialog'; dialog.setAttribute('aria-label', t(ref.paperId ? 'paperDetails' : 'collectionNote'))
      Object.assign(dialog.style, { width: 'min(960px,94vw)', height: 'min(820px,90vh)', boxSizing: 'border-box', padding: 0, border: 0, outline: 0, overflow: 'hidden', borderRadius: '12px', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)' })
      frame.src = '/paper-reader/paper-details.html?' + key + '=' + encodeURIComponent(id)
      frame.title = t(ref.paperId ? 'paperDetails' : 'collectionNote')
      Object.assign(frame.style, { width: '100%', height: '100%', border: 0, display: 'block' })
      const requestClose = () => frame.contentWindow?.postMessage({ type: 'dpr:paper-details-request-close', [key]: id }, window.location.origin)
      dialog.addEventListener('cancel', event => { event.preventDefault(); requestClose() })
      const otherKey = key === 'paperId' ? 'collectionId' : 'paperId'
      const onMessage = e => {
        if (e.origin !== window.location.origin || e.source !== frame.contentWindow || e.data?.[key] !== id || Object.hasOwn(e.data, otherKey)) return
        if (e.data?.type === 'dpr:paper-details-close') dialog.close()
        if (e.data?.type === 'dpr:paper-details-updated' && e.data[key] === id) window.dispatchEvent(new Event('dpr:library-updated'))
      }
      const dispose = () => { view.removeEventListener('message', onMessage); dialog.remove(); if (libraryDetails.get(document) === dispose) libraryDetails.delete(document) }
      view.addEventListener('message', onMessage); dialog.addEventListener('close', dispose, { once: true })
      libraryDetails.set(document, dispose)
      dialog.append(frame); document.body.appendChild(dialog); dialog.showModal()
    }

    function LibraryTree(props) {
      const { layout, uiWorkspace, sidebarRight, wide, expandSidebar } = props
      const surfaceDocument = props.surfaceDocument || document
      const notify = message => toast(message, surfaceDocument)
      const [lib, setLib] = useState(null)
      const [filter,setFilter] = useState('')
      const [problem,setProblem] = useState('')
      const ui=usePaperUi(), shelf=useShelf()
      const [section,browse]=useState('all')
      const toolsLabel=(name,label)=>h(React.Fragment,null,icon(name,16),h('span',{className:'dpr-tool-caption'},label))
      const starred=paper=>shelf.starred.includes(paper.paperId)
      const toggleStar=paper=>updateList(uiKeys.starred,paper.paperId,surfaceDocument)
      const paperTag=p=>{
        const tr=p.translation
        if(!tr)return null
        const lang={zh:'中',en:'英',ja:'日',ko:'韩',fr:'法',de:'德',es:'西'}
        const code=tr.sourceLang || ({chinese:'zh',english:'en'})[tr.sourceLanguage]
        const state=tr.targets?.length?(lang[code]||'原')+' → '+tr.targets.map(x=>lang[x]||x).join(' / '):lang[code]&&code!=='zh'&&code!=='en'?lang[code]+'文原文':tr.state==='checking'?'核对中':tr.sourceLanguage==='chinese'?'中文原文':tr.state==='translated'?(tr.dual?'双语对照':'已翻译'):tr.state==='missing'&&tr.sourceLanguage==='english'?'英文原文':'待核对'
        return h('span',{className:'dpr-tag','data-ready':tr.state==='translated'||tr.sourceLanguage==='chinese'},state)
      }
      const needle = filter.trim().toLocaleLowerCase()
      const [closed, setClosed] = useState(() => { try{return JSON.parse(localStorage.getItem('dpr.treeClosed')||'{}')||{}}catch{return {}} })
      const [sessions, setSessions] = useState({}) // `${topic}/${name}` → [{n, sessionId, running}]
      const [cur, setCur] = useState(() => JSON.parse(localStorage.getItem('dpr.last') || 'null'))
      const fileInput = React.useRef(null)
      const uploadTopic = React.useRef('')
      const uploadCollection = React.useRef(null)
      const folderInput = React.useRef(null)
      const [folder, setFolder] = useState(null)
      const importing = React.useRef(false)
      const folderPanel = React.useRef(null)
      const libraryRef = React.useRef(null)
      const [dragState, setDragState] = useState(null)
      const [orderBusy, setOrderBusy] = useState(false)
      const [orderMarker, setOrderMarker] = useState(null)
      const refreshVersion = React.useRef(0)
      useEffect(() => () => { libraryMenus.get(surfaceDocument)?.(); libraryDetails.get(surfaceDocument)?.() }, [])
      useEffect(() => {
        const on = e => setCur(e.detail.paper)
        window.addEventListener('dpr:paper-displayed', on)
        return () => window.removeEventListener('dpr:paper-displayed', on)
      }, [])

      const scanTimer=React.useRef()
      const refresh = useCallback(async (force = true) => {
        clearTimeout(scanTimer.current)
        const version = ++refreshVersion.current
        try {
          if (!dprLibraryPrefetchRuntime) return null
          const request = force ? dprLibraryPrefetchRuntime.refresh() : dprLibraryPrefetchRuntime.start()
          if(!libraryRef.current)void dprLibraryPrefetchRuntime.tree().then(snapshot=>{
            if(snapshot && !libraryRef.current && version===refreshVersion.current){
              libraryRef.current=snapshot;setLib(snapshot)
            }
          }).catch(()=>{})
          const model = await request
          if (version !== refreshVersion.current) return model
          libraryRef.current = model; setLib(model); setProblem('')
          if(model.checkingCount>0)scanTimer.current=setTimeout(()=>{if(!surfaceDocument.hidden)void refresh(true)},1800)
          if (props.dockOpen) return model
          let current
          try{current=JSON.parse(localStorage.getItem('dpr.last')||'null')}catch{return model}
          // Legacy aliases can have multiple historical owners: only the catalog resolver may supply their ID.
          const resolved = current && !current.paperId ? await api('/paper?' + new URLSearchParams({ topic: current.topic, name: current.name })) : current
          if (version !== refreshVersion.current) return model
          const displayed = JSON.parse(localStorage.getItem('dpr.last') || 'null')
          if (!dprSamePaper(current, displayed) || current?.paperId !== displayed?.paperId) return model
          const canonical = resolved?.paperId && model.papers?.find(p => p.paperId === resolved.paperId)
          if (canonical?.paperId && (current.paperId !== canonical.paperId || current.name !== canonical.name || current.topic !== canonical.topic || current.locationRevision !== canonical.locationRevision)) {
            window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { ...canonical, n: current.n, identityOnly: true } }))
          }
          return model
        } catch (err) { if (version === refreshVersion.current) setProblem(err.message) }
      }, [])
      useEffect(() => {
        void refresh(false)
        const timer = setInterval(() => { if (!surfaceDocument.hidden) void refresh(true) }, 60000)
        const onFocus = () => { void refresh(true) }
        const onLibraryUpdated = () => { void refresh(true) }
        window.addEventListener('focus', onFocus); window.addEventListener('dpr:library-updated', onLibraryUpdated)
        return () => { clearInterval(timer); clearTimeout(scanTimer.current);refreshVersion.current++; window.removeEventListener('focus', onFocus); window.removeEventListener('dpr:library-updated', onLibraryUpdated) }
      }, [refresh])

      const persistOrder = useCallback(async (kind, parentId, collectionId, orderedIds) => {
        if (orderBusy || !Array.isArray(orderedIds)) return
        setOrderBusy(true)
        try {
          const body = kind === 'collection'
            ? { kind, parentId: parentId || null, orderedIds, expectedRevision: libraryRef.current?.catalogRevision, operationId: crypto.randomUUID() }
            : { kind: 'paper', collectionId, orderedIds, expectedRevision: libraryRef.current?.catalogRevision, operationId: crypto.randomUUID() }
          await api('/library/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
          await refresh()
        } catch (err) {
          if (err.status === 409) { await refresh(); notify('排序冲突，文献树已刷新，请再次确认操作') }
          else notify(t('libraryActionFail') + ': ' + err.message)
        } finally { setOrderBusy(false); setOrderMarker(null) }
      }, [orderBusy, refresh])
      const moveSibling = useCallback(async (kind, id, parentId, collectionId, direction, orderedIds) => {
        if (!Array.isArray(orderedIds)) return
        const index = orderedIds.indexOf(id), next = index + direction
        if (index < 0 || next < 0 || next >= orderedIds.length) return
        const nextIds = [...orderedIds]; [nextIds[index], nextIds[next]] = [nextIds[next], nextIds[index]]
        await persistOrder(kind, parentId, collectionId, nextIds)
      }, [persistOrder])

      const paperFor = (topic, name, paperId) => libraryRef.current?.papers?.find(p => paperId ? p.paperId === paperId : p.topic === topic && p.name === name) || { topic, name, ...(paperId ? { paperId } : {}) }
      const paperIdentity = ref => ref.paperId ? { paperId: ref.paperId } : { topic: ref.topic, name: ref.name }
      const resolvePaper = async (topic, name, paperId) => {
        if (paperId) {
          const known = paperFor(topic, name, paperId)
          if (known.topic && known.name) return known
        }
        const ref = await api('/paper?' + new URLSearchParams(paperId ? { paperId } : { topic, name }))
        return { ...ref, topic: ref.topic || ref.segments?.join('/') || topic, name: ref.name || name }
      }
      const paperQuery = ref => new URLSearchParams(paperIdentity(ref)).toString()
      const loadSessions = useCallback((topic, name, paperId) => {
        api('/sessions?' + paperQuery(paperId ? paperFor(topic, name, paperId) : { topic, name }))
          .then((d) => setSessions((m) => ({ ...m, [`${topic}/${name}`]: d.sessions })))
          .catch(() => {})
      }, [])

      // 打开 PDF 页签：等 rightbar seat 绑定到目标会话后只调一次 openTab（成功即停，
      // 不再轮询——否则用户关页签会被后续 tick 重开，「关很多次才能关掉」）。
      // 「在屏会话」的读法两代不同：0.1.x 是 sidebarRight.binding.sessionId，
      // 0.2.0 起没有 binding，换成 mounted store（快照=在屏 sessionId）——
      // 只认旧的会把新版的页签轮询 30 次全部耗尽，PDF 永远开不出来（issue #1 实测）。
      const onScreenSession = (sr) => sr.binding?.sessionId ?? sr.mounted?.getSnapshot?.()
      const openPdfTab = useCallback((sessionId) => {
        let tries = 30
        const tick = () => {
          try {
            if (onScreenSession(sidebarRight) !== sessionId) throw new Error('seat-not-bound')
            sidebarRight.openTab('dpr-reader', { revealIfOpened: true })
          } catch {
            // 快轮询：seat 重绑一完成就开页签，把"面板空白"窗口压到最短
            if (--tries > 0) setTimeout(tick, 100)
          }
        }
        tick()
      }, [sidebarRight])

      // 激活会话：客户端会话目录（catalog）感知到新会话有时延，轮询到「已列出」再
      // openSession，并以 current === sessionId 为成功标准（否则原生对话区不切换）。
      // ⚠️ 仅凭 catalog 的 current 判断不够（用户实测「点插件页后再点论文没反应」）：
      // 插件页等非对话视图占着主视图时，目录里 cur 仍是目标会话，但视图并不在对话——
      // 提前返回会让主视图永远停在插件页、PDF 锚点不回来。补一个可见事实作成功标准：
      // PDF 页签锚点回来（对话视图已恢复）；没回来就持续 openSession 往回推。
      const activateSession = useCallback((sessionId) => {
        let tries = 20
        const tick = () => {
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const anchorBack = !!dprReaderAnchor(document, window, sessionId)
            if (currentSessionOf(snap) === sessionId && anchorBack) return // 会话已切 + 视图已回
            const listed = !!(snap && (snap.byId?.[sessionId] || snap.ids?.includes(sessionId)))
            if (listed) uiWorkspace.openSession(sessionId)
            if (--tries > 0) setTimeout(tick, 300)
          } catch {
            if (--tries > 0) setTimeout(tick, 300)
          }
        }
        tick()
      }, [uiWorkspace])

      // 预开 PDF 页签到目标会话的 rightbar（在切换前）：先等客户端目录收录该会话
      // （否则 openTabIn 对未收编 store 静默 no-op），收录后 openTabIn 成功再切会话。
      // 不做这步的话，新会话的 rightbar 初始为空 → 列折叠 → openTab 再撑开
      // = PDF 消失又出现（实测逐帧确认）。
      const preOpenPdfTab = useCallback((sessionId, done) => {
        let tries = 30
        const tick = () => {
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const listed = !!(snap && (snap.byId?.[sessionId] || snap.ids?.includes(sessionId)))
            if (listed) {
              // 对目录里早已存在的会话这步能真正预开（store 已 adopt）；
              // 对刚创建的会话恒 no-op —— 靠切换护栏兜底（见 beginSwitchGuard）。
              // ⚠️ openTabIn 失败不能堵住 done()（用户实测「点插件页后再点论文没反应」）：
              // 插件页等非对话视图占着主视图时，目标会话在右栏没有 seat，openTabIn 每次都抛——
              // 若当可重试错误轮询，done() 永远不执行 → activateSession（openSession 切回对话
              // 视图）不被调用 → 主视图停在插件页、PDF 锚点永不回来。预开只是优化，失败就
              // 直接放行，切换护栏 + openPdfTab 轮询兜底。
              try {
                sidebarRight.openTabIn(sessionId, 'dpr-reader', { revealIfOpened: true })
              } catch { /* 无 seat（插件页/会话未收编）——切换后由 openPdfTab 补开 */ }
              done?.()
              return
            }
          } catch { /* 目录未就绪 */ }
          if (--tries > 0) setTimeout(tick, 150)
          else done?.() // 兜底：超时也照常切（护栏 + openPdfTab 兜底路径）
        }
        tick()
      }, [sidebarRight, uiWorkspace])

      // 激活某个具体会话（原生对话区 + PDF 页签 + 阅读器同步）。纯函数式操作，不碰列表状态。
      const activate = useCallback((topic, name, target, ref = {}) => {
        if(ref.paperId&&target.sessionId){
          try{localStorage.setItem('dpr.companion.v2.'+ref.paperId,JSON.stringify({paperId:ref.paperId,sessionId:target.sessionId,n:target.n}))}catch{}
        }
        setCur({ topic, name, n: target.n, paperId: ref.paperId, collectionId: ref.collectionId, locationRevision: ref.locationRevision })
        setCurrentPaper(topic, name, target.n, ref)
        // 切换护栏：冻结右栏轨道/阅读器几何/面板过渡，只有对话区换内容（见 beginSwitchGuard）
        beginSwitchGuard()
        preOpenPdfTab(target.sessionId, () => activateSession(target.sessionId))
        openPdfTab(target.sessionId)         // 兜底：seat 重绑后立即开页签（幂等 reveal）
      }, [activateSession, loadSessions, openPdfTab, preOpenPdfTab, uiWorkspace])

      // 进入伴读：永远拉最新会话列表（缓存的 sessions 可能过期）。
      // 只在「未指定会话且一个都没有」时才创建会话1；指定了 n 就绝不擅自新建（避免重复创建）。
      const enter = useCallback(async (topic, name, n, paperId, sessionId) => {
        let ref
        try { ref = await resolvePaper(topic, name, paperId) } catch (err) { notify(t('libraryActionFail') + ': ' + err.message); return }
        let list = []
        try {
          const d = await api('/sessions?' + paperQuery(ref))
          list = d.sessions
          setSessions((m) => ({ ...m, [`${topic}/${name}`]: d.sessions }))
        } catch (err) { notify(t('libraryActionFail') + ': ' + err.message); return }
        let preferred
        try{preferred=JSON.parse(localStorage.getItem('dpr.companion.v2.'+ref.paperId))?.sessionId}catch{}
        let target = sessionId ? list.find(s => s.sessionId === sessionId) : n ? list.find((s) => s.n === n) : list.find(s=>s.sessionId===preferred)||list[list.length - 1]
        if (!target) {
          if (n || sessionId) return // 指定的会话不存在，不做
          target = await api('/sessions/new', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(paperIdentity(ref)),
          })
          setSessions((m) => ({ ...m, [`${topic}/${name}`]: [...(m[`${topic}/${name}`] || []), target] }))
        }
        activate(ref.topic, ref.name, target, ref)
      }, [activate])

      // 新建对话：host 建好后直接激活它（不进 enter 的查找路径，杜绝二次创建）
      const newChat = useCallback(async (topic, name, paperId) => {
        let ref
        try { ref = await resolvePaper(topic, name, paperId) } catch (err) { notify(t('libraryActionFail') + ': ' + err.message); return }
        const created = await api('/sessions/new', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(paperIdentity(ref)),
        })
        const key = `${topic}/${name}`
        setSessions((m) => ({ ...m, [key]: [...(m[key] || []), created] }))
        activate(ref.topic, ref.name, created, ref)
        loadSessions(topic, name, ref.paperId) // 后台对账：让 host 的空白过滤把被顶替的旧空白会话收掉
      }, [activate, loadSessions])

      const [askTopic, setAskTopic] = useState(false)
      const createTopic = useCallback(async (raw, parentId = null) => {
        const name = raw?.trim()
        if (!name) return
        await api(lib?.hasTree ? '/library/collections' : '/library/topic', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(lib?.hasTree ? { parentId, name, operationId: crypto.randomUUID() } : { name }),
        })
        await refresh(true)
      }, [refresh, lib])
      // 新建专题：window.prompt 在 Electron 渲染进程不可用（抛 "prompt() is not
      // supported"，点击无任何反应），改为 AskText 页内弹窗（见 LibraryTree return）。
      const newTopic = useCallback(() => setAskTopic({ parentId: null }), [])

      /* ---------- 库管理：改名/删除（用户反馈补齐） ----------
         已知代价（README 明示）：sessionId 编码旧 topic/name，改名后历史伴读会话从树上
         消失（会话本体仍在 dsh 全局列表）；study.json/译文/转录缓存随文件改名全部保留。 */
      const [renaming, setRenaming] = useState(null) // {kind:'topic'|'paper', topic, name}
      const [renamePlan, setRenamePlan] = useState(null)
      const renameApplying = React.useRef(false)

      const doRename = useCallback(async (kind, topic, name, to) => {
        const entity = kind === 'paper' ? paperFor(topic, name) : libraryRef.current?.collections?.find(c => c.topic === topic)
        if (entity?.paperId || entity?.collectionId) {
          try {
            const result = await api('/library/changes/plan', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...(kind === 'paper' ? { paperId: entity.paperId } : { collectionId: entity.collectionId }), name: to, expectedLocationRevision: kind === 'paper' ? entity.locationRevision : entity.revision }),
            })
            if (result.plan.conflicts?.length) { notify(t('renameTargetExists')); return }
            setRenamePlan(result.plan)
          } catch (err) { notify(t('renameFail') + ': ' + err.message) }
          return
        }
        const newTopicName = kind === 'topic' ? to : topic
        const newName = kind === 'paper' ? to : cur?.name ?? name
        try {
          await withSavedReader(async () => {
            const r = await api(`/library/rename-${kind}`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify(kind === 'topic' ? { topic, to } : { topic, name, to }),
            })
            // 会话 id 内嵌旧身份；改名后保留会话本体并提示脱离树的历史。
            if (r && r.detachedSessions) notify(t('renameDone') + ' · ' + t('renameDetached').replace('{n}', String(r.detachedSessions)), 6000)
            migrateLsKeys(topic, newTopicName, kind === 'paper' ? name : null, kind === 'paper' ? newName : null)
            setSessions((m) => { const c = { ...m }; delete c[`${topic}/${name}`]; return c })
            if (kind === 'topic') setClosed((c) => {
              if (!(topic in c)) return c
              const n = { ...c }; n[to] = c[topic]; delete n[topic]
              try { localStorage.setItem('dpr.treeClosed', JSON.stringify(n)) } catch {}
              return n
            })
            if (cur && (kind === 'topic' ? cur.topic === topic : (cur.topic === topic && cur.name === name))) {
              setCur((c) => ({ ...c, topic: newTopicName, name: newName }))
              window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic: newTopicName, name: newName } }))
            }
            refresh()
          })
        } catch (err) {
          const f = clearFailureText(err, t)
          notify(t('renameFail') + ': ' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 6000)
        }
      }, [cur, refresh])

      const applyRename = async () => {
        if (!renamePlan || renameApplying.current) return
        renameApplying.current = true
        try {
          // The service ReaderGate performs the real snapshot/flush; retain the mounted editor here.
          await api('/library/changes/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId: renamePlan.planId, operationId: crypto.randomUUID() }) })
          setRenamePlan(null)
          window.dispatchEvent(new Event('dpr:library-updated'))
        } catch (err) { notify(t('renameFail') + ': ' + err.message) }
        finally { renameApplying.current = false }
      }

      // 删除不走上游的「同一按钮点两次（3s arm）」：改用我们的「服务端删除计划 + 页内确认框」
      // （文献列清单/总字节，专题要手输专题名）。语义上严格包含上游的两段式——第二击之前
      // 还多一次带清单的确认，且底层是移入回收站（可恢复）而不是 rmSync。

      const upload = useCallback((topic) => {
        uploadTopic.current = topic
        uploadCollection.current = libraryRef.current?.collections?.find(c => c.topic === topic)?.collectionId || null
        fileInput.current?.click()
      }, [])

      const onFile = useCallback(async (e) => {
        // 清空 input 前快照全部文件和目标专题；上传期间切换专题不会误投后续文件。
        const files = Array.from(e.target.files || [])
        const topic = uploadTopic.current
        const collectionId = uploadCollection.current
        e.target.value = ''
        if (!files.length) return
        let ok = 0
        const failed = []
        for (const file of files) {
          try {
            const r = await fetch('/paper-reader/api/library/upload', {
              method: 'POST',
              // header 值只允许 ISO-8859-1：中文专题名/文件名必须先编码
              headers: { 'x-dpr-topic': encodeURIComponent(topic), 'x-dpr-name': encodeURIComponent(file.name), ...(collectionId ? { 'x-dpr-collection-id': collectionId } : {}), 'content-type': 'application/pdf' },
              body: file,
            })
            if (!r.ok) {
              const body = await r.json().catch(() => ({}))
              throw new Error(body.error || body.reason || ('HTTP ' + r.status))
            }
            ok++
          } catch (err) {
            failed.push(t('uploadFailedItem').replace('{name}', file.name).replace('{reason}', err.message || String(err)))
          }
        }
        refresh()
        notify(t('uploadSummary').replace('{ok}', String(ok)).replace('{failed}', String(failed.length)) + (failed.length ? '\n' + failed.join('\n') : ''))
      }, [refresh])

      const topics = lib?.topics ?? []
      const papers = lib?.papers ?? []
      const collections = lib?.collections ?? []

      const onFolder = useCallback(async e => {
        const files = directoryPdfs(Array.from(e.target.files || []))
        e.target.value = ''
        if (!files.length) { notify(t('importCount').replace('{n}', '0').replace('{conflicts}', '0')); return }
        try {
          await refresh()
          setFolder({ files, topic: files[0].webkitRelativePath.split('/')[0], busy: false })
        } catch (err) { notify(t('importFail') + ': ' + err.message) }
      }, [])
      const folderRows = folder ? directoryPlan(folder.files, folder.topic.trim(), papers) : []
      const importFolder = useCallback(async () => {
        if (!folder || importing.current) return
        const topic = folder.topic.trim()
        if (!safeImportPart(topic)) { notify(t('importInvalid')); return }
        importing.current = true
        setFolder(f => ({ ...f, busy: true }))
        let ok = 0, skipped = 0
        const failed = []
        try {
          const latest = await api('/library')
          if (latest.capabilities?.safeImport !== true) throw new Error(t('importRestart'))
          const rows = directoryPlan(folder.files, topic, latest.papers || [])
          if (!(latest.topics || []).some(name => name.normalize('NFC').toLowerCase() === topic.normalize('NFC').toLowerCase())) {
            await api('/library/topic', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: topic }) })
          }
          for (const { file, conflict } of rows) {
            if (conflict) { skipped++; continue }
            try {
              const r = await fetch('/paper-reader/api/library/upload', {
                method: 'POST', headers: { 'x-dpr-topic': encodeURIComponent(topic), 'x-dpr-name': encodeURIComponent(file.name), 'content-type': 'application/pdf' }, body: file,
              })
              if (r.status === 409) { skipped++; continue } // raced since preview: exclusive create, never overwrite
              if (!r.ok) {
                const body = await r.json().catch(() => ({}))
                throw new Error(body.error || body.reason || ('HTTP ' + r.status))
              }
              ok++
            } catch (err) { failed.push(t('uploadFailedItem').replace('{name}', file.name).replace('{reason}', err.message)) }
          }
          setFolder(null)
          notify(t('importSummary').replace('{ok}', String(ok)).replace('{skipped}', String(skipped)).replace('{failed}', String(failed.length)) + (failed.length ? '\n' + failed.join('\n') : ''))
        } catch (err) {
          setFolder(f => f && ({ ...f, busy: false }))
          notify(t('importFail') + ': ' + err.message)
        } finally { importing.current = false; refresh() }
      }, [folder, refresh])

      const location = async (topic, name, action) => {
        const ref = name == null ? libraryRef.current?.collections?.find(c => c.topic === topic) : paperFor(topic, name)
        const identity = name == null && ref?.collectionId ? { collectionId: ref.collectionId } : ref?.paperId ? { paperId: ref.paperId } : { topic, ...(name == null ? {} : { name }) }
        const result = await api('/library/location', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...identity, action }),
        })
        if (action === 'path') await copyLibraryPath(result.path, surfaceDocument)
      }
      const queueCandidate = paper => !lib?.checking && paper.translation?.state === 'missing' && paper.translation.sourceLanguage === 'english'
      const openPaperFile = async paper => {
        if (props.dockOpen) return props.dockOpen(paper)
        if (!paper.paperId) return enter(paper.topic, paper.name)
        const sessionId = sidebarRight?.mounted?.getSnapshot?.()
        const entry=localStorage.getItem('dpr.open.location')
        if(entry==='popup'||entry==='focus'){
          return openDesktopWindow(sessionId,paper,async()=>{
            if(sessionId&&clientApi.dockReading)await clientApi.dockReading.savePaper(sessionId,paper.paperId)
          },entry==='focus')
        }
        if (sessionId && !sessionId.startsWith('dpr-') && clientApi.dockReading) {
          return clientApi.dockReading.openPaper(paper, sessionId)
        }
        openDesktopWindow(sessionId, paper)
      }
      const enqueue = async refs => {
        for (let i = 0; i < refs.length; i += 500) {
          await api('/translation-queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'enqueue', papers: refs.slice(i, i + 500).map(paperIdentity) }) })
        }
        notify(t('queueRequested'))
      }
      const openVersion = async (paper, variant, code='zh') => {
        if(variant&&paper.paperId)localStorage.setItem('dpr.translation.languages.'+paper.paperId,JSON.stringify({sourceLang:'auto',targetLang:code}))
        // Citation jumps update dpr.last directly; LibraryTree.cur can lag the displayed reader.
        const displayed = JSON.parse(localStorage.getItem('dpr.last') || 'null')
        localStorage.setItem(`dpr.variant.${paper.topic}/${paper.name}`, variant)
        if (paper.paperId) localStorage.setItem(`dpr.variant.id.${paper.paperId}`, variant)
        if (paper.paperId || props.dockOpen) return openPaperFile({ ...paper, variant: variant || 'orig' })
        await enter(paper.topic, paper.name, undefined, paper.paperId)
        // Same-paper src is unchanged: use the reader's existing openPaper path to restore its mode.
        if (dprSamePaper(displayed, paper)) await readerIframeEl?.contentWindow?.dpr?.openPaper(paper.topic, paper.name, undefined, undefined, paper.paperId)
      }
      const topicMenu = (e, topic) => {
        const collection = collections.find(c => c.topic === topic)
        return showLibraryMenu(e, [
        ...(collection?.collectionId ? [
          { label: t('collectionNote'), run: () => openPaperDetails(collection, surfaceDocument) },
          { label: t('newChild'), run: () => setAskTopic({ parentId: collection.collectionId }) },
        ] : []),
        { label: t('openFolder'), run: () => location(topic, null, 'open-folder') },
        { label: t('copyPath'), run: () => location(topic, null, 'path') },
        { label: t('upload'), run: () => upload(topic) },
        { label: t('importFolder'), run: () => folderInput.current?.click() },
        { label: '从 Zotero 导入到此专题',run:()=>openBatchDialog({target:'zotero',collectionId:collection.collectionId},surfaceDocument) },
        { label: t('enqueueTopic'), disabled: !papers.some(p => p.topic === topic && queueCandidate(p)), run: () => enqueue(papers.filter(p => p.topic === topic && queueCandidate(p))) },
        { label: t('rename'), run: () => setRenaming({ kind: 'topic', topic }) },
        { label: t('delTopic'), run: () => openDelete('topic', topic, topic, collection) },
      ]) }
      const paperMenu = (e, paper) => showLibraryMenu(e, [
        ...(paper.paperId?[{label:'关联 Zotero · 导出与打开',run:()=>openBatchDialog({target:'zotero',paperId:paper.paperId},surfaceDocument)}]:[]),
        ...(paper.paperId ? [{label:starred(paper)?'取消收藏':'收藏文献',run:()=>toggleStar(paper)}]:[]),
        ...(!props.surfaceDocument && paper.paperId ? windowChoices(sidebarRight?.mounted?.getSnapshot?.(),paper,async()=>{
          if(!clientApi.dockReading)return
          const sid=sidebarRight?.mounted?.getSnapshot?.()
          await clientApi.dockReading.savePaper(sid,paper.paperId)
        }) : []),
        ...(paper.paperId ? [{ label: t('paperDetails'), run: () => openPaperDetails(paper, surfaceDocument) }] : []),
        { label: t('revealFile'), run: () => location(paper.topic, paper.name, 'reveal') },
        { label: t('openFolder'), run: () => location(paper.topic, paper.name, 'open-folder') },
        { label: t('copyPath'), run: () => location(paper.topic, paper.name, 'path') },
        { label: t('openOriginal'), run: () => openVersion(paper, '') },
        ...(!props.surfaceDocument ? [{ label: t('openCompanion'), run: () => enter(paper.topic, paper.name, undefined, paper.paperId) }] : []),
        ...(paper.translation?.targets?.length?paper.translation.targets.map(code=>({
          label:'打开译本 · '+({zh:'中文',en:'英文',ja:'日语',ko:'韩语',fr:'法语',de:'德语',es:'西班牙语'})[code],
          run:()=>openVersion(paper,code==='zh'&&!paper.translation?.zh?'dual':'zh',code)
        })):[{ label: t('openTranslation'), disabled: !paper.translation?.zh && !paper.translation?.dual, run: () => openVersion(paper, paper.translation?.zh ? 'zh' : 'dual') }]),
        { label: t('enqueuePaper'), disabled: !queueCandidate(paper), run: () => enqueue([paper]) },
        { label: t('rename'), run: () => setRenaming({ kind: 'paper', topic: paper.topic, name: paper.name }) },
        { label: t('delPaper'), run: () => openDelete('paper', paper.topic, paper.name, paper) },
      ])

      // 头部「⬆」与空库按钮共用：定位目标专题，没有专题时先自动建「默认专题」
      // （宿主端 mkdir recursive，重名无害）再弹文件选择——空库不再是无入口的死路。
      const uploadSmart = useCallback(async () => {
        let topic = cur?.topic || topics[0]
        if (!topic) {
          topic = t('defaultTopic')
          try {
            await api('/library/topic', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: topic }),
            })
          } catch { /* 已存在等情形忽略，继续走上传 */ }
          refresh()
        }
        upload(topic)
      }, [cur, topics, upload, refresh])

      // 对话头部按钮 → 树的既有动作（enter/newChat 闭包在这里）
      useEffect(() => {
        if (props.dockOpen) return
        const onEnter = (e) => enter(e.detail.topic, e.detail.name, e.detail.n, e.detail.paperId, e.detail.sessionId)
        const onNew = (e) => newChat(e.detail.topic, e.detail.name, e.detail.paperId)
        window.addEventListener('dpr:enter', onEnter)
        window.addEventListener('dpr:newchat', onNew)
        return () => {
          window.removeEventListener('dpr:enter', onEnter)
          window.removeEventListener('dpr:newchat', onNew)
        }
      }, [enter, newChat])

      /* ---------- 文献管理：重命名 / 删除（契约 §2）----------
         破坏性操作的 UI 规矩：
           · 一律页内 portal 弹窗（Electron 无 window.confirm/prompt）；
           · 删除前先打 /library/paper/delete-plan 拿服务端清单，把「将删除什么 / 不删什么」
             逐条写进确认框（前端不许自己拼清单）；
           · 服务端 409 用机器可读 code 分支（session-running / translation-busy /
             topic-not-empty / target-exists），不匹配中文文案。 */
      const [delDlg, setDelDlg] = useState(null) // immutable target + server plan + request token
      const deletePreview = React.useRef(0), deleteApplying = React.useRef(false)
      useEffect(() => () => { deletePreview.current++ }, [])
      const cancelDelete = () => { if (!deleteApplying.current) { deletePreview.current++; setDelDlg(null) } }

      const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B')
      const errText = (err) => {
        switch (err && err.code) {
          case 'session-running': return t('delBusySession')
          case 'translation-busy': return t('delBusyTranslate')
          case 'busy': return t('delBusy')
          // 上游必修 3：Windows 文件占用（EBUSY/EPERM）→ 409 file-busy，给「关掉占用程序再试」的可执行文案
          case 'file-busy': return t('delBusyFile')
          case 'session-unknown': return t('delSessionUnknown')
          case 'target-exists': return t('renameTargetExists')
          case 'topic-not-empty': return err.message || t('delTopicNotEmpty').replace('{n}', String((err.papers || []).length || (err.entries || []).length || 0))
          default: return (err && err.message) || String(err)
        }
      }

      const openDelete = useCallback(async (kind, topic, name, selected) => {
        if (deleteApplying.current) return
        const request = ++deletePreview.current
        setDelDlg(null)
        const ref = selected || (kind === 'paper' ? paperFor(topic, name) : libraryRef.current?.collections?.find(c => c.topic === topic)) || {}
        // Capture the clicked identity before the first await; later tree refreshes never retarget this plan.
        const target = { kind, topic, name, paperId: ref.paperId, collectionId: ref.collectionId, request }
        try {
          let plan
          if (kind === 'paper') {
            plan = await api('/library/paper/delete-plan?' + new URLSearchParams(paperIdentity(target)))
          } else {
            const count = (libraryRef.current?.papers || []).filter(p => target.collectionId ? p.collectionId === target.collectionId : p.topic === topic).length
            target.kind = count ? 'topic-clear' : 'topic'
            const query = new URLSearchParams(target.collectionId ? { collectionId: target.collectionId } : { topic })
            try { plan = await api('/library/topic/' + (count ? 'clear-plan?' : 'delete-plan?') + query) }
            catch (err) { if (!count && !target.collectionId && err.status === 404) plan = null; else throw err }
          }
          if (request !== deletePreview.current) return
          if (!dprDeletePlanMatches(plan, target)) throw new Error(t('deletePlanMismatch'))
          setDelDlg({ ...target, plan })
        } catch (e) {
          if (request === deletePreview.current) notify(t('delPlanFail') + '：' + errText(e))
        }
      }, [])

      /** 删掉的是当前打开的文献（或其所在专题）→ 切到剩余第一篇；全空则收起阅读器。
       *  （上游 v1.3.0 doDelete 的行为，整合时保留——否则 iframe 会指向已被删除的文件。） */
      const switchAfterDelete = useCallback(async (target, committed) => {
        // Shared last-paper preferences may belong to another window. Modern notices are
        // admitted only by this window's actual ReaderOverlay.current and committed PID set.
        if (!committed && !dprDeleteAffects(cur, target)) return
        const d = await api('/library').catch(() => null)
        const next = d?.papers?.[0] || null
        if (committed) {
          const notice = Object.freeze({
            target: Object.freeze({ kind: target.kind, paperId: target.paperId, collectionId: target.collectionId, topic: target.topic, name: target.name }),
            paperIds: Object.freeze([...committed.paperIds]), next: next ? Object.freeze({ ...next }) : null,
          })
          committedDeleteNotices.add(notice)
          window.dispatchEvent(new CustomEvent('dpr:delete-committed', { detail: notice }))
          return
        }
        if (next) {
          setCur(next)
          window.dispatchEvent(new CustomEvent('dpr:paper', { detail: next }))
        } else {
          setCur(null)
          try { localStorage.removeItem('dpr.last') } catch { /* 隐私模式 */ }
          window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { empty: true } }))
        }
      }, [cur])

      const doDelete = useCallback(async () => {
        const d = delDlg
        if (!d || deleteApplying.current || d.request !== deletePreview.current) return
        deleteApplying.current = true
        setDelDlg({ ...d, busy: true, error: '' })
        const modern = !!d.plan?.planId
        let operationId = d.operationId
        try {
          if (modern && !operationId) {
            operationId = crypto.randomUUID()
            setDelDlg({ ...d, operationId, busy: true, error: '' })
          }
          const remove = async () => {
            const path = modern ? '/library/changes/delete' : d.kind === 'paper' ? '/library/delete-paper' : d.kind === 'topic-clear' ? '/library/topic/clear' : '/library/delete-topic'
            const body = modern ? { planId: d.plan.planId, operationId }
              : d.kind === 'paper' ? paperIdentity(d) : d.kind === 'topic-clear' ? { topic: d.topic, confirmName: d.name } : { name: d.name, confirmName: d.name }
            const result = await api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
            const receipt = result.receipt
            if (modern && (receipt?.status !== 'committed' || receipt.operationId !== body.operationId || receipt.entityId !== d.plan.entityId || receipt.mode !== d.plan.mode || !Array.isArray(receipt.paperIds) || !receipt.paperIds.every(id => typeof id === 'string'))) throw new Error(t('deleteCommitUnknown'))
            const count = result.movedFiles ?? result.files?.length ?? result.moved?.length ?? d.plan?.affectedFiles?.length ?? 0
            notify(d.kind === 'topic-clear' ? t('clearDone').replace('{topic}', d.topic).replace('{papers}', String(result.cleared ?? d.plan?.papersCount ?? 0)).replace('{files}', String(count)) : t('delDone').replace('{files}', String(count)))
            await switchAfterDelete(d, modern ? receipt : null)
            if (d.request === deletePreview.current) setDelDlg(null)
            refresh()
          }
          // Modern plans use the server's real reader Gate; the legacy route retains its saved-reader lease.
          if (modern) await remove(); else await withSavedReader(remove)
        } catch (e) {
          const failure = clearFailureText(e, t)
          const error = t('delFail') + '：' + failure.text + (failure.recovery ? '　' + failure.recovery : '')
          if (d.request === deletePreview.current) setDelDlg({ ...d, ...(operationId ? { operationId } : {}), busy: false, error })
          notify(error, failure.recovery ? 15000 : 8000)
          refresh()
        } finally { deleteApplying.current = false }
      }, [delDlg, refresh, switchAfterDelete])

      // 清空确认框里的「会被服务端拦下」提示：清单里的 translation.busy / sessions.running 篇名
      // （在用户点确认**之前**就提示，而不是等 409）
      const clearBlockedNames = delDlg?.kind === 'topic-clear'
        ? (delDlg.plan?.papers ?? []).filter((p) => p.translation?.busy || (p.sessions?.running ?? 0) > 0).map((p) => p.name)
        : []

      const renderPaper=collection=>(p, paperIndex) => h('div', {
              key: p.paperId || p.name, 'data-dpr-paper-id': p.paperId, ...(props.dockOpen ? { 'data-dpr-dock-paper': p.paperId } : {}),
              style: { ...S.item, ...(cur && dprSamePaper(cur, p) ? S.active : {}) },
              'data-current':!!(cur && dprSamePaper(cur,p)), 'data-dpr-row': '', 'data-dpr-library-kind': 'paper', title: p.pdfPath || p.name,
              tabIndex:0,role:'treeitem',draggable: !!p.paperId && section==='all' && !needle, 'aria-grabbed': dragState?.id === p.paperId ? 'true' : 'false',
              onDragStart: e => { setDragState({ kind: 'paper', id: p.paperId, collectionId: collection.collectionId }); e.dataTransfer?.setData('text/plain', p.paperId) },
              onDragOver: e => { if (dragState?.kind === 'paper' && dragState.collectionId === collection.collectionId) { e.preventDefault(); setOrderMarker(p.paperId) } },
              onDrop: e => { e.preventDefault(); if (dragState?.kind !== 'paper' || dragState.collectionId !== collection.collectionId) return; if (dragState.id === p.paperId) { setOrderMarker(null); return }; const ids = (collection.papers || []).map(x => x.paperId); persistOrder('paper', null, collection.collectionId, reorderByDrop(ids, dragState.id, p.paperId, e.clientY < e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 ? 'before' : 'after')) },
            onDragEnd: () => { setDragState(null); setOrderMarker(null) },
              onKeyDown: e => { if (e.currentTarget!==e.target) return; if (e.key==='Enter'){e.currentTarget.click();return} if(section!=='all' || needle)return; if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); moveSibling('paper', p.paperId, null, collection.collectionId, e.key === 'ArrowUp' ? -1 : 1, (collection.papers || []).map(x => x.paperId)) } },
              onContextMenu: e => paperMenu(e, p), onClick: () => { void openPaperFile(p).then(()=>{setCur(p);if(!props.surfaceDocument)updateList(uiKeys.recent,p.paperId,surfaceDocument)}).catch(err => notify(t('libraryActionFail') + ': ' + err.message)) },
            },icon('paper',16),
              orderMarker === p.paperId && h('span', { 'data-dpr-order-marker': 'paper', 'aria-hidden': 'true' }), h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }, title: p.name }, p.name),
              section!=='all' && h('span',{className:'dpr-folder-label',title:p.topic},p.topic),
              paperTag(p),
              p.paperId && h('button',{style:S.iconBtn,title:starred(p)?'取消收藏':'收藏文献','aria-pressed':starred(p),'aria-label':starred(p)?'取消收藏':'收藏文献',onClick:e=>{e.stopPropagation();toggleStar(p)}},icon('star',16,starred(p))),
              p.paperId && h('button',{style:S.iconBtn,className:'dpr-info',title:t('paperDetails'),'aria-label':t('paperDetails'),onClick:e=>{e.stopPropagation();openPaperDetails(p,surfaceDocument)}},icon('info',16)),
              h('button',{style:S.iconBtn,title:'文献操作','aria-label':'文献操作',onClick:e=>paperMenu(e,p)},icon('more',16)))

      const renderCollection = (collection, ancestors = new Set()) => {
        const topic = collection.topic, key = collection.collectionId || topic
        if (ancestors.has(key)) return null
        const branch = new Set(ancestors); branch.add(key)
        const isClosed = !needle && !!closed[key]
        const visiblePapers = needle ? (collection.papers || []).filter(p => (p.name + ' ' + topic).toLocaleLowerCase().includes(needle)) : collection.papers || []
        const children = !isClosed && collection.collectionId ? collections.filter(child => child.parentId === collection.collectionId).map(child => renderCollection(child, branch)).filter(Boolean) : []
        if (needle && !visiblePapers.length && !children.length && !topic.toLocaleLowerCase().includes(needle)) return null
        return h('div', { key, 'data-dpr-collection-id': collection.collectionId },
          h('div', {
            tabIndex:0,style: S.topicHead, role: 'treeitem', 'aria-expanded': !isClosed, 'data-dpr-row': '', 'data-dpr-library-kind': 'topic',
            draggable: !!collection.collectionId, 'data-dpr-collection-id': collection.collectionId, 'aria-grabbed': dragState?.id === collection.collectionId ? 'true' : 'false',
            onDragStart: e => { if (!collection.collectionId) return; setDragState({ kind: 'collection', id: collection.collectionId, parentId: collection.parentId || null }); e.dataTransfer?.setData('text/plain', collection.collectionId) },
            onDragOver: e => { if (dragState?.kind === 'collection' && dragState.parentId === (collection.parentId || null)) { e.preventDefault(); setOrderMarker(collection.collectionId) } },
            onDrop: e => { e.preventDefault(); if (dragState?.kind !== 'collection' || dragState.parentId !== (collection.parentId || null)) return; if (dragState.id === collection.collectionId) { setOrderMarker(null); return }; const siblings = collections.filter(c => (c.parentId || null) === (collection.parentId || null)).map(c => c.collectionId); persistOrder('collection', collection.parentId, null, reorderByDrop(siblings, dragState.id, collection.collectionId, e.clientY < e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 ? 'before' : 'after')) },
            onDragEnd: () => { setDragState(null); setOrderMarker(null) },
            onKeyDown: e => { if(e.target!==e.currentTarget)return;if(e.key==='Enter'){e.currentTarget.click();return}if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); const siblings = collections.filter(c => (c.parentId || null) === (collection.parentId || null)).map(c => c.collectionId); moveSibling('collection', collection.collectionId, collection.parentId, null, e.key === 'ArrowUp' ? -1 : 1, siblings) } },
            onContextMenu: e => topicMenu(e, topic),
            onClick: () => { const next = { ...closed, [key]: !isClosed }; setClosed(next); localStorage.setItem('dpr.treeClosed', JSON.stringify(next)) },
          },
            h('span', {style:{...S.caret,transform:isClosed?'rotate(-90deg)':'none'}},icon('down',13)),
            icon('folder',17),
            orderMarker === collection.collectionId && h('span', { 'data-dpr-order-marker': 'collection', 'aria-hidden': 'true' }), h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: collection.name + (collection.note ? '\n' + collection.note : '') }, collection.name),
            h('span',{className:'dpr-tag',title:'本级文献数量'},visiblePapers.length),
            collection.collectionId && h('button',{className:'dpr-info',style:S.iconBtn,title:t('collectionNote'),'aria-label':t('collectionNote'),onClick:e=>{e.stopPropagation();openPaperDetails(collection,surfaceDocument)}},icon('info',15)),
            h('button',{style:S.iconBtn,title:t('upload'),'aria-label':t('upload'),onClick:e=>{e.stopPropagation();upload(topic)}},icon('upload',15)),
            h('button',{style:S.iconBtn,title:'专题操作','aria-label':'专题操作',onClick:e=>topicMenu(e,topic)},icon('more',16))),
          !isClosed && h('div', { style: section==='all'?S.items:{marginLeft:0} },
            visiblePapers.map(renderPaper(collection)),
            children))
      }

      // 收起态（rail）：官方契约 —— sidebar.workspaces 在窄栏里只该给一个图标入口，点击请求
      // 宿主展开。整棵树不渲染：塞进 56px 会被挤成竖排文字（实测）。
      // 用 wide === false 而非 !wide：宿主万一没传这个 prop 时按展开态走，即改动前的行为。
      const lookup=new Map(papers.map(p=>[p.paperId,p]))
      const ordered=section==='all'?[]:shelf[section].map(id=>lookup.get(id)).filter(Boolean)
      const rows = wide===false ? [] : section==='all'? collections.filter(c=>!c.parentId).map(c=>renderCollection(c)).filter(Boolean)
        :ordered.filter(p=>!needle || (p.name+' '+p.topic).toLocaleLowerCase().includes(needle)).map(p=>renderPaper(collections.find(c=>c.collectionId===p.collectionId)||{papers:[]})(p))
      const visibleCount=section==='all'?papers.filter(p=>!needle||(p.name+' '+p.topic).toLocaleLowerCase().includes(needle)).length:rows.length
      const tree = wide === false
        ? h('div', { style: S.rail },
            h('button', {
              type: 'button', style: S.railBtn, 'data-dpr-rail': '', title: t('library'),
              'aria-label': t('library'), onClick: () => expandSidebar && expandSidebar(),
            }, '📚'))
        : h(React.Fragment, null,
            h('div', { style: {...S.head,flexWrap:'wrap',gap:3},'data-dpr-actions':'' },
              h('span', { style: { flex: 1,whiteSpace:'nowrap',fontSize:14,color:'var(--dsw-alias-label-primary)' } }, t('library')),
              !props.surfaceDocument && h(DesktopWindowButton, { sessionId: props.popupSessionId, style: S.iconBtn }),
              !props.dockOpen && h('button', { type: 'button', style: { ...S.iconBtn, fontSize: '12px', whiteSpace: 'nowrap' }, title: t('modeExitTip'), 'aria-label': t('returnWorkspace'), onClick: () => applyPaperMode(false) }, '返回工作区'),
              h('span',{style:{flexBasis:'100%',height:0}}),
              h('button', { type: 'button', style: S.iconBtn, title: '文献工作台 · 批量翻译', 'aria-label': '文献工作台 · 批量翻译', onClick: () => openBatchDialog(false, surfaceDocument) }, toolsLabel('translate','批量翻译')),
              h('button', { type: 'button', style: S.iconBtn, 'data-dpr-settings-open': '', title: '文献工作台设置', 'aria-label': '文献工作台设置', onClick: () => openBatchDialog({target:'reading'}, surfaceDocument) }, toolsLabel('settings','设置')),
              h('button', { style: S.iconBtn,'data-type':'upload', title:t('upload'),'aria-label':'导入 PDF', onClick: () => uploadSmart() },toolsLabel('upload','导入 PDF')),
              h('button', { type: 'button', style: S.iconBtn, title: t('importFolder'), 'aria-label': t('importFolder'), onClick: () => folderInput.current?.click() }, toolsLabel('folder','导入文件夹')),
              h('button', { style: S.iconBtn,'aria-label':t('newTopic'), title: t('newTopic'), onClick: newTopic },toolsLabel('plus','新建专题')),
              h('button', { style: S.iconBtn,'aria-label':'刷新文献库', title: '刷新文献库', onClick: refresh },toolsLabel('refresh','刷新')),
              h('button',{type:'button',style:{...S.iconBtn,fontWeight:600},'data-dpr-zotero':'',title:'Zotero 联动','aria-label':'Zotero 联动',onClick:()=>openBatchDialog({target:'zotero'},surfaceDocument)},h('svg',{viewBox:'0 0 24 24',width:16,height:16,fill:'none',stroke:'currentColor',strokeWidth:2,strokeLinejoin:'round','aria-hidden':true},h('path',{d:'M5 5h14L5 19h14'})),h('span',{className:'dpr-tool-caption'},'Zotero')),
              h('input',{type:'search',placeholder:'搜索标题或专题','aria-label':'搜索标题或专题',value:filter,onChange:e=>setFilter(e.target.value),onKeyDown:e=>{if(e.key==='Escape')setFilter('')},style:{width:'100%',minWidth:0,boxSizing:'border-box',marginTop:5,borderRadius:8,border:'1px solid var(--dsw-alias-border-l1,#ddd)',padding:'7px 10px',background:'var(--dsw-alias-bg-base,transparent)',color:'inherit',font:'inherit',fontWeight:400}}),
              h('div',{className:'dpr-shelf'},[['all','全部'],['recent','最近阅读'],['starred','收藏']].map(([id,text])=>h('button',{key:id,type:'button','aria-pressed':section===id,onClick:()=>browse(id)},text)),lib&&h('span',null,visibleCount+' 篇')),
            ),
            lib && !needle && section!=='all' && !rows.length && h('p',{style:S.empty},section==='recent'?'打开文献后会显示在这里':'点击文献旁的星标，将常用文献收在这里。'),
            problem ? h('div',{role:'alert',style:S.empty},problem,' ',h('button',{style:S.btnGhost,onClick:()=>refresh()},'重试')) : !lib && h('div',{role:'status',style:S.empty},'正在读取文献库…'),
            lib?.checking && !problem && h('div',{role:'status',style:{...S.empty,padding:'2px 12px'}},'正在核对译本…'),
            lib && topics.length === 0 && h('div', { style: S.empty },
              `${t('empty')}：${t('hint')}`,
              h('div', { style: { display: 'flex', gap: '8px', margin: '8px 0 2px' } },
                h('button', { type: 'button', style: S.linkBtn, onClick: () => uploadSmart() }, '⬆ ', t('uploadBtn')),
                h('button', { type: 'button', style: S.linkBtn, onClick: newTopic }, '＋ ', t('newTopic')))),
            needle && !rows.length && h('p',{style:S.empty},'未找到匹配的文献或专题'),
            rows,
          )

      return h('div', {
        'data-density':ui.density,style: { ...S.root,'--dpr-font':ui.font+'px','--paper-accent':ui.tint,fontSize:ui.font,minWidth: 0, height: '100%', overflow: 'auto' }, ...(props.dockOpen ? { 'data-dpr-dock-library': '' } : {}), 'data-dsh-plugin': '@fxz729/dsh-paper-workbench', 'data-dsh-surface': 'sidebar',
      },
        h('input', { ref: fileInput, type: 'file', accept: '.pdf', multiple: true, style: { display: 'none' }, onChange: onFile }),
        h('input', { ref: folderInput, type: 'file', accept: '.pdf', multiple: true, webkitdirectory: '', style: { display: 'none' }, onChange: onFolder }),
        // 阅读器 iframe 与对话头部按钮组已迁往 shell.overlay 常驻注册（见 applyPaperMode 下方）——
        // 它们不属于侧栏，更不能跟着「退出文献工作台模式」被卸载（已打开的 PDF 页签要继续活着）
        tree,
        folder && createPortal(
          h('div', {
            style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center' },
            onKeyDown: e => { if (e.key === 'Escape' && !importing.current) setFolder(null) },
          }, h('div', {
            ref: folderPanel, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('importPreview'), 'data-dpr-import-preview': '',
            style: { width: '480px', maxWidth: '92vw', maxHeight: '86vh', overflow: 'auto', boxSizing: 'border-box', padding: '16px', borderRadius: '10px', boxShadow: '0 8px 30px #0004', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
            onClick: e => e.stopPropagation(),
          },
            h('strong', null, t('importPreview')),
            h('p', { style: { fontSize: '12px', lineHeight: 1.6 } }, t('importHint')),
            h('label', { style: { display: 'block' } }, t('importTarget'), h('input', {
              type: 'text', 'aria-label': t('importTarget'), value: folder.topic, disabled: folder.busy,
              onChange: e => setFolder(f => ({ ...f, topic: e.target.value })),
              style: { width: '100%', boxSizing: 'border-box', padding: '6px', marginTop: '6px' },
            })),
            h('p', null, t('importCount').replace('{n}', String(folderRows.length)).replace('{conflicts}', String(folderRows.filter(r => r.conflict).length))),
            h('ul', { style: { maxHeight: '32vh', overflow: 'auto', paddingLeft: '20px', fontSize: '12px', wordBreak: 'break-all' } },
              folderRows.map(({ file, conflict }, i) => h('li', { key: i, ...(conflict ? { 'data-dpr-import-conflict': '' } : {}) }, file.webkitRelativePath, ' → ', file.name, ' · ', t(conflict ? 'importConflict' : 'importReady')))),
            h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
              h('button', { type: 'button', style: S.btnGhost, disabled: folder.busy, onClick: () => setFolder(null) }, t('cancel')),
              h('button', { type: 'button', style: S.btnPrimary, disabled: folder.busy || !safeImportPart(folder.topic.trim()) || folderRows.every(r => r.conflict), onClick: importFolder }, t(folder.busy ? 'importBusy' : 'importStart'))))), surfaceDocument.body),
        askTopic && createPortal(
          h(AskText, {
            title: t('newTopic') + '：', confirmText: t('ok'), cancelText: t('cancel'),
            onConfirm: (name) => {
              setAskTopic(false)
              createTopic(name, askTopic.parentId).catch((err) => notify(t('newTopicFail') + ': ' + err.message))
            },
            onCancel: () => setAskTopic(false),
          }),
          surfaceDocument.body),
        // 重命名：上游 v1.3.0 的页内输入弹窗（初始值 = 旧名，走 migrateLsKeys 迁移本地记忆）
        renaming && createPortal(
          h(AskText, {
            title: (renaming.kind === 'topic' ? t('renameTopic') : t('renamePaper')) + '：',
            initial: renaming.kind === 'topic' ? renaming.topic : renaming.name,
            confirmText: t('ok'), cancelText: t('cancel'),
            onConfirm: (name) => {
              const r = renaming
              setRenaming(null)
              doRename(r.kind, r.topic, r.name, name)
            },
            onCancel: () => setRenaming(null),
          }),
          surfaceDocument.body),
        renamePlan && createPortal(h(ConfirmDelete, {
          dialogLabel: t('renamePreview'), title: t('renamePreview'), body: renamePlan.newName,
          detail: [...(renamePlan.affectedFiles || []), ...(renamePlan.sessionEffects || [])].map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n'),
          confirmText: t('renameApply'), cancelText: t('cancel'), onConfirm: applyRename, onCancel: () => { if (!renameApplying.current) setRenamePlan(null) },
        }), surfaceDocument.body),
        // 删除：确认框必须列出服务端给的清单；专题删除还要输入专题名
        delDlg && createPortal(
          h(ConfirmDelete, {
            key: delDlg.request, dialogLabel: t('delConfirmTitle'), busy: delDlg.busy, error: delDlg.error,
            title: delDlg.kind === 'topic-clear'
              ? t('delTopicClearTitle').replace('{topic}', delDlg.topic)
              : `${t('delConfirmTitle')} · ${delDlg.kind === 'paper' ? delDlg.name : delDlg.topic}`,
            body: delDlg.kind === 'topic-clear'
              ? t('delTopicClearBody')
                  .replace('{papers}', String(delDlg.plan.papersCount ?? 0))
                  .replace('{files}', String(delDlg.plan.filesCount ?? delDlg.plan.affectedFiles?.length ?? 0))
                  .replace('{size}', fmtBytes(delDlg.plan.totalBytes ?? 0))
              : delDlg.kind === 'paper' && delDlg.plan
                ? t('delConfirmBody').replace('{files}', String(delDlg.plan.files?.length ?? delDlg.plan.affectedFiles?.length ?? 0)).replace('{size}', fmtBytes(delDlg.plan.totalBytes ?? 0))
                : t('delTopicTypeName').replace('{name}', delDlg.name),
            detail: delDlg.plan?.planId ? delDlg.plan.affectedFiles.join('\n') : delDlg.kind === 'topic-clear'
              // 逐篇列出清单（服务端同源）：篇名 — k 个文件 · 大小，再跟该篇的产物文件名
              ? delDlg.plan.papers.map((p) => `· ${p.name} — ${t('delTopicClearFiles').replace('{n}', String(p.files.length))} · ${fmtBytes(p.totalBytes)}\n    ${p.files.map((f) => f.name).join('、')}`).join('\n')
              : delDlg.kind === 'paper' && delDlg.plan
                ? delDlg.plan.files.map((f) => `· ${f.name}  ${fmtBytes(f.bytes)}`).join('\n')
                : null,
            // R4-F4：清单必须与服务端同源——用 delete-plan 返回的 notDeleted 派生出文案，
            // 不再用本地 i18n 硬编码（那份已经与契约漂移了）。专题删除没有 plan，保留本地兜底文案。
            notDeleted: delDlg.kind === 'topic-clear'
              ? [Array.isArray(delDlg.plan.notDeleted) ? delDlg.plan.notDeleted.join(' · ') : '',
                 clearBlockedNames.length ? t('delTopicClearBlocked').replace('{names}', clearBlockedNames.join('、')) : '',
                 delDlg.plan.hidden?.length ? t('delTopicClearHidden').replace('{names}', delDlg.plan.hidden.join('、')) : ''].filter(Boolean).join('  ')
              : delDlg.kind === 'paper' && delDlg.plan && Array.isArray(delDlg.plan.notDeleted)
                ? delDlg.plan.notDeleted.join(' · ')
                : t('delNotDeleted'),
            confirmText: delDlg.kind === 'topic-clear' ? t('delTopicClearConfirm') : delDlg.kind === 'paper' ? t('delToTrash') : t('delTopic'),
            cancelText: t('cancel'),
            // 手输专题名确认保留在「批量清空」这一步（与单篇删除同强度，不放松）
            requireText: delDlg.kind === 'paper' ? undefined : delDlg.name,
            onConfirm: doDelete,
            onCancel: cancelDelete,
          }),
          surfaceDocument.body),
      )
    }

    /* ---------- 文献工作台模式：默认不接管侧栏 ----------
       sidebar.workspaces 是 single slot，注册即遮蔽官方工作区列表——「一装就覆盖」
       对用户不礼貌。改为按需注册：默认不注册（官方侧栏原样），sidebar.panellist
       放一个主导航开关行，点击注册/注销文献库树，localStorage 记忆。
       阅读器悬浮层/会话按钮组走 shell.overlay 常驻注册，与本开关无关——退出模式时
       已打开的 PDF 页签和伴读会话照常工作，随时可切回。 */
    let paperMode = localStorage.getItem('dpr.mode') === 'paper'
    let disposeLibrarySlot = null
    let clientApi = null // apply() 里注入 { slots, layout, uiWorkspace, sidebarRight }

    function applyPaperMode(on) {
      paperMode = on
      window.dispatchEvent(new Event('dpr:layout'))
      try { localStorage.setItem('dpr.mode', on ? 'paper' : '') } catch { /* 隐私模式写不了就算了 */ }
      if (!clientApi) return
      if (on && !disposeLibrarySlot) {
        clientApi.slots.inject('sidebar.workspaces', () => {
          disposeLibrarySlot = clientApi.slots.register({
            name: 'sidebar.workspaces', priority: -1000, locale: NS,
          }, function LibrarySection(slot) {
            return h(LibraryTree, {
              layout: clientApi.layout, uiWorkspace: clientApi.uiWorkspace,
              sidebarRight: clientApi.sidebarRight,
              wide: slot?.wide, expandSidebar: slot?.expandSidebar,
            })
          })
        })
      } else if (!on && disposeLibrarySlot) {
        disposeLibrarySlot()
        disposeLibrarySlot = null
      }
      window.dispatchEvent(new Event('dpr-paper-mode'))
    }

    function PaperModeIcon({ size = 18 } = {}) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block', flexShrink: 0 } },
        h('path', { d: 'M12 5.5C9 3.5 5.5 3.5 3 4.5v15c2.5-1 6-1 9 1 3-2 6.5-2 9-1v-15c-2.5-1-6-1-9 1ZM12 5.5v15' }))
    }

    function PaperModeNav({ size }) {
      const glyph = React.useRef(null)
      useEffect(() => {
        // 当前宿主 panellist 只接受图标，外层按钮由 PanelRow 渲染。
        // 在该按钮捕获原生 click（包括 Enter／Space），仅切换侧栏模式；
        // 不调用 selectPanel，以免卸载当前对话。升级宿主时需回归此 DOM 适配。
        const button = glyph.current?.closest('button')
        if (!button) return
        const update = () => {
          button.setAttribute('data-dpr-mode', '')
          button.setAttribute('aria-pressed', String(paperMode))
          button.title = paperMode ? t('modeExitTip') : t('modeEnterTip')
          button.style.background = paperMode ? 'var(--dsw-alias-interactive-bg-active, rgba(9,105,218,.12))' : ''
        }
        const toggle = (e) => {
          e.preventDefault()
          e.stopImmediatePropagation()
          applyPaperMode(!paperMode)
        }
        const openWindow = event => showLibraryMenu(event, windowChoices())
        button.addEventListener('contextmenu', openWindow)
        button.addEventListener('click', toggle, true)
        window.addEventListener('dpr-paper-mode', update)
        update()
        return () => {
          button.removeEventListener('contextmenu', openWindow)
          button.removeEventListener('click', toggle, true)
          window.removeEventListener('dpr-paper-mode', update)
          button.removeAttribute('data-dpr-mode')
          button.removeAttribute('aria-pressed')
          button.removeAttribute('title')
          button.style.background = ''
        }
      }, [])
      return h('span', { ref: glyph, 'data-dsh-plugin': '@fxz729/dsh-paper-workbench', 'data-dsh-surface': 'paper-mode' }, h(PaperModeIcon, { size }))
    }

    // A single settings surface handles edits. DSH retains a discoverable shortcut only.
    function SettingsPanel() {
      return h('section',{'data-dpr-settings-status':''},
        h('h3',null,'文献工作台'),
        h('p',{style:{fontSize:14,marginBlock:12,lineHeight:1.7}},'在工作台统一管理阅读、对话、自动整理、翻译、Zotero 和文献存储。'),
        h('button',{'data-dpr-settings-open-workbench':'',type:'button',style:S.btnGhost,onClick:()=>openBatchDialog({target:'reading'})},'打开文献工作台设置'))
    }

    return {
      inject: ['slots', 'locale', 'layout', 'uiWorkspace', 'sidebarRight', 'sidebarRightTabs', 'workspaces'],
      apply(ctx) {
        try {
          if (!dprLibraryPrefetchRuntime) dprLibraryPrefetchRuntime = createDprLibraryPrefetchRuntime({ api, buildModel: dprLibraryModel })
          ctx.effect(() => {
            const runtime = dprLibraryPrefetchRuntime
                          // First mount loads the tree. Avoid scanning PDFs during DSH startup.
            // Shared adapters are optional: strict Cordis contexts throw when an
            // undeclared service is read through the proxy. Use the reflective
            // non-strict lookup so hosts may provide adapters when available
            // without making them a required client dependency.
            const adapters = ctx.reflect?.get('adapters', false)
              || ctx.reflect?.get('hostAdapters', false)
            const prior = adapters?.onDataDirectoryChanged
            if (adapters) adapters.onDataDirectoryChanged = event => runtime.onDataDirectoryChanged(event)
            return () => {
              if (adapters?.onDataDirectoryChanged) adapters.onDataDirectoryChanged = prior
              runtime.stop()
              if (dprLibraryPrefetchRuntime === runtime) dprLibraryPrefetchRuntime = null
            }
          }, '@fxz729/dsh-paper-workbench: startup library prefetch')
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), '@fxz729/dsh-paper-workbench: dicts')
          const bound = ctx.locale.bind(NS)
          setT(bound)

          ctx.effect(() => () => {
            clearTimeout(switchTimer); switching = false
            readingLayout?.dispose(); readingLayout = null
          }, '@fxz729/dsh-paper-workbench: reading layout cleanup')
          // 自绘元素里 :hover 这类伪类内联 style 表达不了。内联仍写死态（注入失败时有个安全默认），
          // 这里用 !important 盖过内联给出 hover。
          if (!document.getElementById('dpr-surface-css')) {
            const styleEl = document.createElement('style')
            styleEl.id = 'dpr-surface-css'
            styleEl.textContent = '.dpr-tool-caption{display:none}[data-dpr-actions] button{white-space:nowrap!important}[data-dpr-dock-reader]>div:first-child{padding:7px 10px!important;min-height:38px;border-bottom:1px solid var(--dsw-alias-border-l1,#ddd)}[data-dpr-dock-reader]>div:first-child button{font:inherit;color:inherit;white-space:nowrap;padding:4px 7px!important;border:1px solid var(--dsw-alias-border-l1,#ddd);background:transparent;border-radius:6px;cursor:pointer}[data-dpr-dock-reader]>div:first-child button:hover{background:var(--dsw-alias-interactive-bg-hover,#eee)!important}'
              + '[data-dpr-actions] button{min-width:26px;min-height:26px;border-radius:6px!important}[data-dpr-actions] button:hover{background:var(--dsw-alias-interactive-bg-hover,#eee)!important;opacity:1!important}[data-dpr-row]:not(:hover):not(:focus-within) [data-dpr-act]{position:absolute;pointer-events:none}[data-dpr-row]{position:relative;min-height:28px}[data-dpr-row]:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#638bea)}'
              + '[data-dpr-rail]:hover,[data-dpr-mode]:hover{background:var(--dsw-alias-interactive-bg-hover)!important}'
              // 树行内的 ✎🗑 操作按钮：默认隐身，行悬停才现身（不再有「待确认态常亮」的 armed 状态）
              + '[data-dpr-act]{opacity:0!important;transition:opacity .12s}'
              + '[data-dpr-row]:hover [data-dpr-act],[data-dpr-row]:focus-within [data-dpr-act]{opacity:1!important}'
              + '[data-dpr-row]:hover{background:var(--dsw-alias-interactive-bg-hover,#eee)}'
            styleEl.textContent+=`:is([data-dpr-desktop-window],[data-dsh-surface=sidebar][data-dsh-plugin="@fxz729/dsh-paper-workbench"],[data-dpr-picker],[data-dpr-dock-reader]){
 --paper-ink:var(--dsw-alias-label-primary,#1e2e36);--paper-muted:var(--dsw-alias-label-secondary,#5b6e77);--paper-edge:var(--dsw-alias-border-l1,#dce3e7);--paper-card:var(--dsw-alias-bg-base,#fff);
 --paper-accent:light-dark(#495e77,#b7c8df);--paper-soft:color-mix(in srgb,var(--paper-accent) 9%,var(--paper-card));--paper-font:"Segoe UI","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;
 font-family:var(--paper-font);color:var(--paper-ink);font-size:var(--dpr-font,14px)
}
[data-dpr-desktop-window]>header{background:var(--paper-card);padding:0 16px!important;min-height:56px!important;box-shadow:0 1px 4px #20334c05}
[data-dpr-desktop-window]>header button,[data-dpr-chat-tools] button,[data-dpr-chat-tools] select,[data-dpr-dock-reader]>div:first-child button{
 display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;padding:6px 10px!important;min-height:33px;color:var(--paper-ink);font:500 max(13px,calc(var(--dpr-font,14px) - 1px))/1.4 var(--paper-font);border-radius:8px;background:transparent;border:1px solid var(--paper-edge);cursor:pointer}
[data-dpr-dock-reader]>div:first-child button{min-height:28px;padding:4px 7px!important}
[data-dpr-desktop-window]>header button:hover,[data-dpr-chat-tools] button:hover,[data-dpr-dock-reader]>div:first-child button:hover{background:var(--paper-soft)!important;color:var(--paper-accent)}
[data-dpr-desktop-window]>header button[data-major],[data-dpr-chat-tools] button{color:var(--paper-accent);background:var(--paper-soft);border-color:transparent}
[data-dpr-chat-tools] button:hover{border-color:currentColor}
[data-dpr-chat-tools] button:disabled{opacity:.5;cursor:default}
[data-dpr-desktop-window]>header button[aria-expanded=true]{color:var(--paper-accent);border-color:var(--paper-edge);background:transparent}
[data-dpr-doc-title]{flex:1;min-width:0;display:grid;gap:2px}
[data-dpr-desktop-window]>header button[data-dpr-doc-title]{flex:1;display:grid;grid-template-columns:minmax(0,auto) 14px;justify-content:start;justify-items:start;column-gap:8px;row-gap:1px;border:0;min-width:0!important;padding:4px 6px!important;text-align:left}
[data-dpr-desktop-window]>header button[data-dpr-doc-title] strong,[data-dpr-desktop-window]>header button[data-dpr-doc-title] span{grid-column:1;max-width:100%}
[data-dpr-doc-title]>svg{grid-column:2;grid-row:1/-1;align-self:center;color:var(--paper-muted)}
[data-dpr-doc-title]:has(span)>svg{grid-row:1/3}

[data-dpr-doc-title] strong,[data-dpr-doc-title] span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.35}
[data-dpr-doc-title] strong{font-size:calc(var(--dpr-font) + 1px);font-weight:600}
[data-dpr-doc-title] span{font-size:12px;color:var(--paper-muted)}
[data-dpr-chat-tools]{justify-content:flex-start;min-height:48px;gap:10px;background:var(--paper-card);padding:8px 14px}
[data-dpr-chat-tools]>strong{font-size:var(--dpr-font);font-weight:600;white-space:nowrap}
[data-dpr-chat-tools] select{border:1px solid var(--paper-edge);max-width:min(56%,360px);flex:0 1 auto;min-width:70px;text-overflow:ellipsis;padding:5px 6px!important}
[data-dpr-chat-tools] button{margin-left:auto}
[data-dpr-native-chat] [data-conversation-content] :is(p,li,td,th),[data-dpr-native-chat] [contenteditable=true]{font-size:var(--dpr-font)!important;line-height:1.75!important}
[data-dpr-native-chat] [data-conversation-content] p{overflow-wrap:anywhere}
[data-dpr-native-chat] [data-conversation-content] table{font-variant-numeric:tabular-nums}
[data-dpr-native-chat] [data-conversation-content] blockquote{border-color:var(--paper-accent)}
[data-dpr-native-chat] [data-slot="conversation.composer.bar"] [data-dsh-claude-part="composer-card-box"]:focus-within{box-shadow:0 0 0 2px color-mix(in srgb,var(--paper-accent) 14%,transparent)!important}
[data-dpr-desktop-window] [data-dsh-surface=sidebar]{max-width:1120px!important;padding:0 clamp(8px,3vw,40px) 24px!important;box-sizing:border-box;scrollbar-width:thin}
[data-dsh-surface=sidebar][data-dsh-plugin="@fxz729/dsh-paper-workbench"]{container-type:inline-size;scrollbar-width:thin}
[data-dpr-actions]{min-width:0;align-items:center;padding:8px 10px 6px!important}
[data-dpr-desktop-window] [data-dpr-actions]{padding-block:16px 12px!important}
[data-dpr-desktop-window] [data-dpr-actions] button{min-height:33px;border-radius:8px!important}
[data-dpr-actions] button,[data-dpr-row] button{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-weight:500;gap:5px;color:var(--paper-muted);min-width:25px;min-height:27px;border-radius:6px;opacity:1!important}
[data-dpr-actions] button{min-width:29px;padding:5px!important;font-size:max(13px,calc(var(--dpr-font) - 1px))!important}
[data-dpr-actions] button:hover,[data-dpr-row] button:hover{background:var(--paper-soft)!important;color:var(--paper-accent)!important}
[data-dpr-actions]>input{padding:8px 10px!important;font-size:calc(var(--dpr-font) - 1px)!important}
[data-dpr-desktop-window] [data-dpr-actions]>input{padding:10px 13px!important;font-size:var(--dpr-font)!important}
[data-dpr-desktop-window] [data-dpr-actions] .dpr-tool-caption{margin-left:0!important}
[data-dpr-actions] .dpr-shelf{display:flex;align-items:center;gap:4px;width:100%;margin:7px 0 2px;flex-wrap:wrap}
[data-dpr-actions] .dpr-shelf button,[data-dpr-desktop-window] [data-dpr-actions] .dpr-shelf button{border:none!important;min-height:27px;border-radius:7px;font-weight:500;font-size:max(12px,calc(var(--dpr-font) - 1px))!important;padding:4px 10px!important}
[data-dpr-actions] .dpr-shelf button[aria-pressed=true]{color:var(--paper-accent)!important;background:var(--paper-soft)!important;font-weight:600}
.dpr-shelf>span{margin-left:auto;color:var(--paper-muted);font-size:12px;font-weight:400}
[data-dpr-row]{font-size:var(--dpr-font);line-height:1.5;position:relative;min-height:35px;gap:6px!important;padding:4px 6px!important;box-sizing:border-box}
[data-dpr-row]>svg{color:var(--paper-muted)}
[data-dpr-row][data-dpr-library-kind=topic]>svg{color:var(--paper-accent)}
[data-dpr-row][data-current=true]{color:var(--paper-accent)!important;background:var(--paper-soft)!important;font-weight:600}
[data-dpr-desktop-window] [data-dpr-row][data-dpr-library-kind=paper]{min-height:46px;margin:0 5px!important;border-bottom:1px solid var(--paper-edge);border-radius:0!important;padding-inline:10px!important;gap:10px!important}
[data-dpr-desktop-window] [data-dpr-row][data-dpr-library-kind=topic]{min-height:42px;padding:5px 8px!important;border-radius:8px!important;background:color-mix(in srgb,var(--paper-muted) 6%,transparent);margin-block:6px 0!important}
[data-dpr-row] .dpr-tag{display:none}
[data-dpr-desktop-window] [data-dpr-row] .dpr-tag{display:inline-flex;background:color-mix(in srgb,var(--paper-muted) 7%,transparent);font-size:12px;line-height:21px;padding-inline:8px;color:var(--paper-muted);max-width:180px;overflow:hidden;text-overflow:ellipsis;border-radius:5px;flex:none}
[data-dpr-desktop-window] [data-dpr-row] .dpr-tag[data-ready=true]{background:var(--paper-soft);color:var(--paper-accent)}
[data-dpr-row] button[aria-pressed=true]{color:light-dark(#b67812,#efbc59)}
[data-density=compact] [data-dpr-row][data-dpr-library-kind]{min-height:29px!important;padding-block:1px!important;margin-block:0!important}
[data-density=compact] [data-dpr-row] button{min-height:24px}
[data-dpr-row] .dpr-folder-label{font-size:12px;color:var(--paper-muted);max-width:24%;overflow:hidden;text-overflow:ellipsis}
[data-dpr-picker]{display:flex;flex-direction:column;gap:8px;position:fixed;z-index:12000;background:var(--paper-card);border:1px solid var(--paper-edge);border-radius:14px;box-shadow:0 10px 40px #0e223326;box-sizing:border-box;padding:12px;overflow:auto;scrollbar-width:thin}
[data-dpr-picker] small{font-size:12px;color:var(--paper-muted);font-weight:400;margin-left:8px}
[data-dpr-picker] .dpr-picker-list{min-height:65px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
[data-dpr-picker] button,[data-dpr-picker] input{color:inherit;background:transparent;display:flex;align-items:center;gap:9px;cursor:pointer;border:none;border-radius:8px;text-align:left;padding:8px;font:inherit;width:100%;box-sizing:border-box}
[data-dpr-picker] input{border:1px solid var(--paper-edge);cursor:text}
[data-dpr-picker] button:hover,[data-dpr-picker] button[aria-current=true]{background:var(--paper-soft);color:var(--paper-accent)}
[data-dpr-picker] button>span{flex:1;min-width:0;display:grid}
[data-dpr-picker] button>span>*{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:0}
[data-dpr-picker] button>span small{margin-top:2px}
[data-dpr-picker]>button{border-top:1px solid var(--paper-edge);border-radius:0;color:var(--paper-accent);font-weight:600}
[data-dpr-desktop-window] :is(input,select,button):focus-visible,[data-dpr-picker] :focus-visible,[data-dpr-actions] :focus-visible{outline:2px solid var(--paper-accent);outline-offset:1px}
@container(max-width:520px){
 [data-dpr-actions] .dpr-shelf button,[data-dpr-desktop-window] [data-dpr-actions] .dpr-shelf button{padding-inline:8px!important}
 [data-dpr-row]{gap:4px!important;margin-inline:2px!important;font-size:max(13px,calc(var(--dpr-font) - 1px))}
 [data-dpr-row] .dpr-folder-label,[data-dpr-row] .dpr-tag,[data-dpr-desktop-window] [data-dpr-row] .dpr-tag{display:none}
 [data-dpr-row] button[aria-pressed=false],[data-dpr-row] .dpr-info{display:none}
 [data-dpr-row]:is(:focus-within,:hover) button[aria-pressed=false],[data-dpr-row]:is(:focus-within,:hover) .dpr-info{display:inline-flex}
 [data-dpr-row] button{min-width:22px;min-height:23px;padding:1px!important}
 [data-dpr-actions] .dpr-shelf>span{display:none}
 [data-dpr-actions] .dpr-tool-caption,[data-dpr-desktop-window] [data-dpr-actions] .dpr-tool-caption{display:none}
 [data-dpr-actions] button{min-width:27px!important;padding-inline:5px!important}
}
@media(max-width:760px){
 [data-dpr-desktop-window]>header{padding-inline:7px!important;gap:5px!important;min-height:50px!important}
 [data-dpr-desktop-window]>header button{min-width:31px!important;padding:5px 7px!important}
 [data-dpr-desktop-window]>header .dpr-optional{display:none}
 [data-dpr-desktop-window] [data-dpr-actions]{gap:4px!important}
 [data-dpr-desktop-window] [data-dpr-actions] button{padding:4px 6px!important}
}
@media(max-width:460px){[data-dpr-chat-tools]>strong{display:none}[data-dpr-desktop-window]>header [data-major] span{display:none}}

`
            styleEl.textContent+=`
[data-dpr-command-menu]{font:14px/1.45 "Segoe UI","Microsoft YaHei UI",sans-serif!important;border-radius:12px!important;box-shadow:0 6px 28px #20354c24!important;scrollbar-width:thin}
[data-dpr-command-menu] button{border-radius:7px!important}
[data-dpr-dock-reader]{container-type:inline-size}
@container(max-width:440px){[data-dpr-dock-reader]>div:first-child button span{display:none}}
[data-dpr-chat-tools]{box-sizing:border-box}
[data-dpr-picker]{line-height:1.45}
[data-dpr-desktop-window] [data-dpr-chat-tools] button{margin-left:auto;background:var(--paper-soft);color:var(--paper-accent);border:0}
[data-dpr-desktop-window] [data-dpr-chat-tools] select{max-width:min(54%,320px)}
[data-dpr-desktop-window] [data-dpr-chat-tools] select:only-child{margin-left:0}
[data-dpr-desktop-window] [data-dpr-chat-tools]{padding-inline:12px;min-height:48px}
[data-dpr-desktop-window]>header button[data-major][aria-expanded=true]{background:var(--paper-soft);color:var(--paper-accent)}
`
            styleEl.textContent+=`
[data-dpr-desktop-window]>header{min-height:44px!important;gap:7px!important}
[data-dpr-desktop-window]>header button[data-dpr-doc-title]{height:32px!important;min-height:32px!important;display:flex!important;align-items:center;gap:7px;flex:0 1 auto;min-width:0;max-width:55%;padding:4px 7px!important}
[data-dpr-doc-title] svg{flex:none}
[data-dpr-doc-meta]{min-width:0;display:flex;flex:1;align-items:center;color:var(--paper-muted);font-size:12.5px;gap:12px;font-variant-numeric:tabular-nums}
[data-dpr-doc-meta] span{white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
[data-dpr-doc-meta] span+span{flex:none;border-left:1px solid var(--paper-edge);padding-left:12px}
[data-dpr-desktop-window] [data-dpr-chat-tools]{container-type:inline-size;gap:6px;padding:6px 9px;min-height:43px}
[data-dpr-desktop-window] [data-dpr-chat-tools] select{flex:1;min-width:56px;width:0}
[data-dpr-desktop-window] [data-dpr-chat-tools] select[data-dpr-preset]{max-width:135px}
[data-dpr-chat-tools] button{flex:none}
@media (prefers-reduced-motion:no-preference) {
  body[data-dsh-claude-style]:not([data-dsh-claude-motion=reduced]) [data-process-motion=active]{position:relative}
  body[data-dsh-claude-style]:not([data-dsh-claude-motion=reduced]) [data-process-motion=active]::after{
    content:"";position:absolute;pointer-events:none;inset:auto 0 -1px;height:2px;opacity:.75;
    background:linear-gradient(100deg,transparent 38%,var(--paper-accent) 50%,transparent 62%) 100% 0 / 240% 100%;
    animation:dpr-sweep 1.8s linear infinite
  }
  body[data-dsh-claude-style][data-dsh-claude-status-motion=wash] [data-process-motion=active]::after{
    background-image:linear-gradient(95deg,transparent 16%,var(--paper-accent),#c3795d,var(--paper-accent),transparent 84%);animation-duration:2.4s
  }
}
@keyframes dpr-sweep{to{background-position:-72% 0}}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-0){color:color-mix(in srgb,currentColor 20%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-1){color:color-mix(in srgb,currentColor 36%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-2){color:color-mix(in srgb,currentColor 55%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-3){color:color-mix(in srgb,currentColor 71%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-4){color:color-mix(in srgb,currentColor 84%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-5){color:color-mix(in srgb,currentColor 92%,transparent)}
[data-dpr-native-chat] [data-streaming] ::highlight(dpr-reveal-6){color:color-mix(in srgb,currentColor 97%,transparent)}

[data-dpr-desktop-window] [data-dpr-chat-tools] button[data-dpr-context]{margin-left:0;background:transparent;color:var(--paper-accent);border:1px solid var(--paper-edge);white-space:nowrap;gap:4px}
@container (max-width:475px){[data-dpr-chat-tools] strong{display:none}[data-dpr-desktop-window] [data-dpr-chat-tools] button[data-dpr-context]{padding:4px 6px!important}}
@container (max-width:360px){[data-dpr-chat-tools] button svg{display:none}[data-dpr-desktop-window] [data-dpr-chat-tools] button{padding:4px!important}}
@container (max-width:420px){[data-dpr-chat-tools] strong{display:none}}
@media(max-width:750px){[data-dpr-doc-meta] span:first-child{display:none}[data-dpr-doc-meta] span+span{border:0;padding:0}}
@media(max-width:610px){[data-dpr-doc-meta] span{display:none}}
`
          document.head.appendChild(styleEl)
          }

          // Display-only isolation uses the shipped official row identity seam; never mutate
          // the shared workspaces store or hide by title, and never hide nested ordinary projects.
          ctx.effect(() => {
            const css = document.createElement('style')
            css.id = 'dpr-workspace-visibility'
            document.head.appendChild(css)
            let paths = [], disposed = false, picker=null, trigger=null
            const clearPicker=()=>{
              for(const row of document.querySelectorAll('[data-dpr-hidden-workspace]')){
                row.removeAttribute('data-dpr-hidden-workspace')
                row.removeAttribute('inert')
              }
            }
            const filterPicker=()=>{
              if(!picker?.isConnected)picker=null
              if(!trigger?.isConnected||localStorage.getItem('dpr.hideLibraryPicker')!=='1')return
              if(!picker)picker=[...document.querySelectorAll('[role=menu]')].find(m=>m.querySelector('[data-icon=dsw-icon-folder-close-regular]'))
              if(!picker)return
              const all=ctx.workspaces.list.getSnapshot().items
              const hidden=new Set(paperWorkspaceRows(paths,all))
              for(const row of picker.querySelectorAll('button[role=menuitem]')){
                const folder=row.querySelector('[data-icon=dsw-icon-folder-close-regular]')
                if(!folder)continue
                const path=row.querySelector('span[title]')?.title
                const matches=all.filter(w=>path?w.path===path:(w.title||w.path.split(/[\\/]/).pop())===row.textContent.trim())
                const hide=matches.length===1 && hidden.has('workspace:'+matches[0].workspaceId)
                if(hide!==row.hasAttribute('data-dpr-hidden-workspace')){
                  row.toggleAttribute('data-dpr-hidden-workspace',hide)
                  row.toggleAttribute('inert',hide)
                }
              }
            }
            const watch=new MutationObserver(()=>{
              if(picker&&!picker.isConnected){picker=null;trigger=null;watch.disconnect();return}
              filterPicker()
            })
            const openPicker=e=>{
              if(e.type==='keydown'&&!['Enter',' '].includes(e.key))return
              const button=e.target?.closest?.('button[aria-label="选择工作区"],button[aria-label="Choose workspace"],button[aria-label="Select workspace"]')
              if(!button||button.closest('[data-dpr-native-chat]')||localStorage.getItem('dpr.hideLibraryPicker')!=='1')return
              trigger=button
              watch.observe(document.body,{childList:true,subtree:true,characterData:true})
              setTimeout(()=>{if(!picker){trigger=null;watch.disconnect()}},800)
            }
            document.addEventListener('click',openPicker,true)
            document.addEventListener('keydown',openPicker,true)
            const update = () => {
              if (disposed) return
              const rows = localStorage.getItem('dpr.showLibraryWorkspaces') === '1' ? []
                : paperWorkspaceRows(paths, ctx.workspaces.list.getSnapshot().items)
              if(localStorage.getItem('dpr.hideLibraryPicker')!=='1')clearPicker()
              else filterPicker()
              css.textContent='[data-dpr-hidden-workspace],div:has(>button[data-dpr-hidden-workspace]){display:none!important}'+rows.map(key => `[data-row-key="${CSS.escape(key)}"]{display:none!important}`).join('\n')
            }
            const refresh = async () => {
              try { const result = await api('/library/workspaces'); paths = result.paths; update() }
              catch { /* Failure leaves ordinary workspace navigation visible. */ }
            }
            const unsubscribe = ctx.workspaces.list.subscribe(update)
            window.addEventListener('storage', update)
            window.addEventListener('dpr-workspace-visibility', update)
            const timer = setInterval(refresh, 10000)
            void refresh()
            return () => {
              disposed = true; clearInterval(timer); unsubscribe()
              watch.disconnect();clearPicker()
              document.removeEventListener('click',openPicker,true)
              document.removeEventListener('keydown',openPicker,true)
              window.removeEventListener('storage', update)
              window.removeEventListener('dpr-workspace-visibility', update)
              css.remove(); document.getElementById('dpr-batch-dialog')?.remove()
            }
          }, '@fxz729/dsh-paper-workbench: workspace display isolation')

          // Guide metadata is drawn by the shipped Start-page EntryBox; no menu DOM interception.
          ctx.effect(() => ctx.sidebarRightTabs.register({
            id: 'dpr-library', kind: 'dpr-library', keepMounted: true, title: () => bound('library'),
            guide: [{ id: 'dpr-library-entry', order: 60, title: () => bound('mode'), description: () => bound('library') }],
          }), '@fxz729/dsh-paper-workbench: independent library type')
          ctx.effect(() => ctx.sidebarRightTabs.register({
            id: 'dpr-dock-reader', kind: 'dpr-dock-reader', multiple: true, keepMounted: true, title: () => bound('pdfTab'),
          }), '@fxz729/dsh-paper-workbench: independent reading type')
          ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dpr-library', locale: NS }, DockLibraryTab))
          ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dpr-dock-reader', locale: NS }, DockReaderTab))

          // rightbar PDF 页签类型 + 内容
          ctx.effect(() => ctx.sidebarRightTabs.register({
            id: 'dpr-reader', kind: 'dpr-reader', keepMounted: true, title: () => bound('pdfTab'),
          }), '@fxz729/dsh-paper-workbench: tab type')
          ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab', key: 'dpr-reader', locale: NS,
          }, PdfTab))

          // 设置面板（文献工作台设置）：Jev 重排 + 翻译端点统一管理
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section', id: '@fxz729/dsh-paper-workbench', order: 70,
            label: () => bound('settings'), locale: NS,
          }, SettingsPanel))

          clientApi = { slots: ctx.slots, layout: ctx.layout, uiWorkspace: ctx.uiWorkspace, sidebarRight: ctx.sidebarRight, workspaces: ctx.workspaces }
          ctx.effect(() => {
            const onSettings = event => { const target = dprTranslationSettingsTarget(event, document, window); if (target) openBatchDialog({ target }) }
            window.addEventListener('message', onSettings)
            return () => window.removeEventListener('message', onSettings)
          }, '@fxz729/dsh-paper-workbench: shared translation endpoint editor')
          ctx.effect(() => createDprClientInteractions(document, window, {
            toggleChat: () => readingLayout?.toggleChat() || false,
            toggleDock: () => ctx.sidebarRight.toggleExpanded?.(),
            outside: event => { for (const close of [...transientClosers]) close(event) },
          }), '@fxz729/dsh-paper-workbench: shortcuts and iframe outside focus')
          ctx.effect(() => {
            const dockReading = createDprDockReading(ctx.sidebarRight, message => toast(message))
            clientApi.dockReading = dockReading
            return () => { dockReading.dispose(); if (clientApi?.dockReading === dockReading) delete clientApi.dockReading }
          }, '@fxz729/dsh-paper-workbench: independent dock save lifecycle')
          ctx.effect(() => {
            const seat = createDprBareReaderSeat(document, window, clientApi, BarePdfRoot)
            clientApi.readerSeat = seat
            return () => { seat.dispose(); if (clientApi?.readerSeat === seat) delete clientApi.readerSeat }
          }, '@fxz729/dsh-paper-workbench: bare native reading seat')

          // 阅读器跳转链接拦截（capture 阶段，一次绑定）：渲染器给 http(s) 链接加了
          // target=_blank，不拦会新开浏览器标签页 —— 拦下后交给应用内跳转
          if (!window.__dprJumpLinkBound) {
            window.__dprJumpLinkBound = true
            document.addEventListener('click', (e) => {
              const a = e.target?.closest?.('a[href*="/paper-reader/"]')
              if (!a) return
              let url
              try { url = new URL(a.href) } catch { return }
              const page = +(url.searchParams.get('page') || 0)
              if (!page) return
              e.preventDefault()
              e.stopImmediatePropagation()
              void jumpToPaperPage(url.searchParams.get('topic'), url.searchParams.get('name'), page, url.searchParams.get('q') || '', url.searchParams.get('paperId'))
            }, true)
          }

          // 常驻浮层（与模式开关无关）：阅读器 iframe + 对话头部历史/新建按钮组。
          // shell.overlay 是官方钦定的整页浮层自留地（list slot，additive，不遮蔽任何人）。
          // （对话头部按钮不走 slot —— session 作用域 slot 不渲染动态包条目，只能自渲染。）
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay', id: 'dpr-paper-overlays', locale: NS, children:{'dpr.paper.conversation':{kind:'single',scope:'session'}},
          }, function PaperOverlays(runtime) {
            return h(React.Fragment, null,
              h(DesktopWorkbenchSlot, runtime),
              h(ReaderOverlay, null),
              h(SessionActions, { uiWorkspace: clientApi?.uiWorkspace }),
            )
          }))

          ctx.slots.inject('dpr.paper.conversation',()=>ctx.slots.register({name:'dpr.paper.conversation'},NativePaperConversation))

          // 与自动化任务等同级的主导航入口；由宿主绘制按钮、文字和折叠态。
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: 'dpr-paper-mode', order: 2,
            label: () => bound('mode'), locale: NS,
          }, PaperModeNav))

          // 上次会话开过伴读模式的话恢复（默认/首次安装 = 关 = 官方侧栏）
          if (paperMode) applyPaperMode(true)
        } catch (e) {
          console.error('[@fxz729/dsh-paper-workbench] client apply failed:', e)
        }
      },
    }
  },
})

// Unified settings deep-link: dpr:open-settings target translation/data.
})();
