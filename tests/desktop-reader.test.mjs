import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'

function loadClient() {
  const ctx = { window: { __ModuleLoader__: { load() {} } }, URL, URLSearchParams }
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  vm.runInNewContext(code.slice(code.indexOf(';(() => {')+9,code.lastIndexOf('})();')) + '\nthis.readerSource = dprDesktopReaderSource', ctx)
  return ctx.readerSource
}

test('desktop reader keeps the selected workspace and uses stable paper identity', () => {
  const makeSource = loadClient()
  const paperId = '11111111-1111-4111-8111-111111111111'
  const url = new URL(makeSource({ paperId, name: 'Example', variant: 'dual' }, 'session-a'), 'https://client.test')
  assert.equal(url.pathname, '/paper-reader/')
  assert.equal(url.searchParams.get('paperId'), paperId)
  assert.equal(url.searchParams.get('workspaceSessionId'), 'session-a')
  assert.equal(url.searchParams.get('dock'), '1')
  assert.equal(url.searchParams.get('desktop'), '1')
  assert.equal(url.searchParams.get('variant'), 'dual')
  assert.throws(() => makeSource({ paperId: '../a.pdf' }, 'session-a'), /文献身份/)
  assert.equal(new URL(makeSource({ paperId }, ''), 'https://client.test').searchParams.has('workspaceSessionId'), false)
})


test('an entered page number becomes the scroll position before it can be saved', async () => {
  const html = readFileSync(new URL('../reader/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const operations = []
  const context = {
    pdfDoc: { numPages: 64 },
    pageMode: 'scroll',
    curPage: 1,
    origPageNode(page) {
      return {
        scrollIntoView: options => operations.push([page, options.behavior]),
        classList: { add() {}, remove() {} },
      }
    },
    setTimeout() {},
    updatePager() {},
    scheduleReadingPosition: () => operations.push('save'),
  }
  const goPage = html.match(/async function goPage\(n\) \{[\s\S]*?\n\}/)?.[0]
  const jumpToPage = html.match(/function jumpToPage\(n[^\n]*\{[\s\S]*?\n\}/)?.[0]
  vm.runInNewContext(goPage + '\n' + jumpToPage, context)
  await context.goPage(23)
  assert.deepEqual(operations, [[23, 'instant'], 'save'])
  context.jumpToPage(42)
  assert.deepEqual(operations.at(-1), [42, 'smooth'])
})

test('reading anchors use the same coordinates as the scroll pane when pages have different CSS zoom', () => {
  const html = readFileSync(new URL('../reader/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const pane = { scrollTop: 1755, clientTop: 1, getBoundingClientRect: () => ({ top: 80 }) }
  const page = (number, offsetTop, top, height) => ({
    dataset: { page: String(number) }, classList: { contains: name => name === 'page' },
    offsetTop, offsetHeight: 800, getBoundingClientRect: () => ({ top, height }),
  })
  const box = { parentElement: pane, children: [page(22, 2000, -320, 401), page(23, 1755, 81, 800)] }
  const context = { box }
  const functions = ['anchorOf', 'columnPages'].map(name => html.match(new RegExp('function ' + name + '\\([^\\n]*\\{[\\s\\S]*?\\n\\}'))?.[0])
  vm.runInNewContext(functions.join('\n') + '\nthis.anchor = anchorOf(columnPages(box), box.parentElement.scrollTop)', context)
  assert.equal(context.anchor.page, 23)
  assert.equal(context.anchor.ratio, 0)
})

test('DSH 0.3 paper chat retains the conversation facet needed for the transcript alongside the composer',()=>{
  const code=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8')
  assert.match(code,/sessions\.retain\(chosen\.sessionId,\{[^\n]*facets:\{conversation:true\}/)
  assert.ok(code.includes('ref.release()'))
})
