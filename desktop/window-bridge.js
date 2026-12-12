/** Desktop-owned native window for the Paper Workbench client surface. */
const PAPER_WORKBENCH_PATH = '/paper-reader-desktop-window.html'
const PAPER_WORKBENCH_WINDOW = 'dsh-paper-workbench'
const PAPER_WORKBENCH_IPC = 'dsh-desktop:paper-workbench-window'
const PAPER_WORKBENCH_URL = 'dsh-app://app' + PAPER_WORKBENCH_PATH

function isPaperWorkbenchPopup(request, primary) {
  return primary && request.url === PAPER_WORKBENCH_URL && request.frameName === PAPER_WORKBENCH_WINDOW
    && (request.referrer.url === 'dsh-app://app/' || request.referrer.url === 'dsh-app://app/index.html' || request.referrer.url === '')
}

function paperWorkbenchDocument() {
  return new Response('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>文献工作台</title></head><body></body></html>', {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    },
  })
}

const paperWorkbenchPermits = new WeakMap()

const paperWorkbenchWindows = new Map()
let quittingWithPaperWorkbench = false

function attachPaperWorkbenchWindow(child) {
  let pending
  let canClose = false
  const save = ()                => {
    if (child.isDestroyed() || child.webContents.getURL() !== PAPER_WORKBENCH_URL) return Promise.resolve()
    pending ??= child.webContents.executeJavaScript(
      'typeof window.__dprSaveWindow === "function" ? window.__dprSaveWindow() : undefined',
    ).then(() => undefined).finally(() => { pending = undefined })
    return pending
  }
  paperWorkbenchWindows.set(child, save)
  child.on('close', event => {
    if (canClose || quittingWithPaperWorkbench) return
    event.preventDefault()
    if (pending) return
    void save().then(() => {
      canClose = true
      if (!child.isDestroyed()) child.close()
    }).catch((error) => { console.warn('Paper Workbench window save failed', error instanceof Error ? error.message : String(error)) })
  })
  child.once('closed', () => { paperWorkbenchWindows.delete(child) })
  child.setMenu(null)
  child.webContents.setWindowOpenHandler(({ url }) => {
    if (['http:', 'https:'].includes(new URL(url).protocol)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  child.webContents.on('will-navigate', event => { if (event.url !== PAPER_WORKBENCH_URL) event.preventDefault() })
  child.webContents.on('will-redirect', event => { if (event.isMainFrame) event.preventDefault() })
  child.webContents.on('render-process-gone', () => { if (!child.isDestroyed()) child.destroy() })
}

function preparePaperWorkbenchQuit() {
  quittingWithPaperWorkbench = true
  const saves = Promise.allSettled([...paperWorkbenchWindows.values()].map(save => save()))
  return new Promise(resolve => {
    const deadline = setTimeout(resolve, 3500)
    void saves.then(() => { clearTimeout(deadline); resolve() })
  })
}
