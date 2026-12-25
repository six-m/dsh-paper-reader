import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { buildActionPrompt, createPaperReaderHost, inject, apply } from '../index.js'
import * as store from '../src/host/paper-store-v3.js'
import { putPdf, tempWorkspace } from './helpers.mjs'

const KEY = 'Sample Paper Title'
const PDF = makePaper()
function makePaper() {
  // Keep the helper in one place; putPdf is used before each server starts.
  return undefined
}

async function fixture() {
  const cwd = await tempWorkspace('paper-reader-host-')
  const { makePdf } = await import('./helpers.mjs')
  const pdf = makePdf({
    pages: [
      { title: KEY, lines: ['This is a sample paper sentence for reading tests.', 'A second line with attention and encoder terms.'] },
      { title: 'Experiments', lines: ['The encoder uses scaled dot product attention.', 'Results improve with more layers.'] },
    ],
    author: 'Ada Lovelace',
    subject: 'Host API fixture',
  })
  await putPdf(path.join(cwd, 'papers'), `${KEY}.pdf`, pdf)
  return { cwd, pdf }
}

async function startHost() {
  const { cwd, pdf } = await fixture()
  const session = { id: 'trusted-session' }
  const calls = []
  let resolveError = null
  let rejectPrompt = null
  const ctx = {
    sessions: { get: id => id === 'trusted-session' ? session : undefined },
    workingDirectory: { get: s => s === session ? cwd : undefined },
    sessionController: {
      resolveAgent: async (id) => resolveError || (id === 'trusted-session' ? { agent: { id: 'agent-1' } } : { error: { code: 'session/not-found', message: 'missing' } }),
      prompt: async (request, signal) => {
        calls.push({ request, signal })
        if (rejectPrompt) throw rejectPrompt
        return { accepted: true }
      },
    },
  }
  const host = createPaperReaderHost(ctx)
  const server = createServer((req, res) => { void host.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}/paper-reader/api`
  const close = () => new Promise(resolve => server.close(resolve))
  const setResolveError = e => { resolveError = e }
  const setRejectPrompt = e => { rejectPrompt = e }
  return { cwd, pdf, host, base, calls, close, setResolveError, setRejectPrompt, session }
}

async function jsonResponse(response) {
  const raw = await response.text()
  let value
  try { value = JSON.parse(raw) } catch { value = raw }
  return { response, value, raw }
}

test('Host plugin apply registers only the prefix route via ctx.effect', () => {
  assert.deepEqual(inject, ['webServer', 'sessions', 'workingDirectory', 'sessionController'])
  const effectCalls = []
  const routes = []
  const ctx = {
    effect(fn, label) { effectCalls.push(label); return fn() },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }
  apply(ctx)
  assert.equal(effectCalls.length, 1)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/paper-reader/api')
  assert.equal(typeof routes[0].handler, 'function')
})

test('actionPrompt covers all seven actions with the required delivery contracts', () => {
  const base = { key: KEY, title: 'A Paper', text: 'selected original', page: 3 }
  const explain = buildActionPrompt({ ...base, action: 'explain' })
  assert.match(explain, /^【来自 DSH 右栏 PDF 工具的用户动作】/)
  assert.match(explain, /<<<\nselected original\n>>>/)
  assert.match(explain, /所在页：p\.3/)
  assert.match(explain, /\[p\.N\]/)
  assert.match(buildActionPrompt({ ...base, action: 'translate' }), /自然、准确的中文/)
  assert.match(buildActionPrompt({ ...base, action: 'ask', question: '为什么？' }), /用户追问：为什么？/)
  const overview = buildActionPrompt({ key: KEY, title: 'A Paper', action: 'overview' })
  for (const required of [
    '3 行总结（恰好 3 条）', '完整摘要（问题、方法/创新、实验结论、局限）', '关键词表（Markdown 术语｜解释）', '推荐追问（3–4 个）',
    'paper_note_list', 'title:"速读"', 'mode:"replace"', 'notes/' + KEY + '/速读.md', '速读.md',
    '不得在主对话输出', '不得粘贴', '不能谎称已写入', 'paper_note_save',
    '尚无名为“速读”的笔记', '立即停止', '直接删除', '只允许创建一次', '绝不覆盖',
  ]) assert.ok(overview.includes(required), `overview prompt missing ${required}`)
  assert.match(overview, /paper_read/)
  const outline = buildActionPrompt({ key: KEY, title: 'A Paper', action: 'outline' })
  for (const required of ['paper_set_outline', '8–15 条', '1-based', '不能只看书签', 'ai-outline.json', 'OUTLINE_EXISTS', '只在尚无 AI 大纲时', '只在成功写入时调用一次', '“删除”']) assert.ok(outline.includes(required), `outline missing ${required}`)
  const marks = buildActionPrompt({ key: KEY, title: 'A Paper', action: 'auto_highlight' })
  for (const required of ['paper_mark_highlights', '4–7', '20–160', 'rejected', '不要谎称成功']) assert.ok(marks.includes(required), `auto_highlight missing ${required}`)
  const link = buildActionPrompt({ key: KEY, title: 'A Paper', action: 'link_summary', url: 'https://example.com/a' })
  for (const required of ['web_fetch', '3–5 条要点', 'https://example.com/a', '如实说明失败']) assert.ok(link.includes(required), `link_summary missing ${required}`)
  for (const prompt of [explain, overview, outline, marks, link]) assert.match(prompt, /没有 `paper_\*` 工具/)
  assert.throws(() => buildActionPrompt({ ...base, action: 'unknown' }), /不支持/)
  assert.throws(() => buildActionPrompt({ ...base, action: 'explain', page: -1 }), /正整数/)
})

test('Host HTTP API: workspace-bound reads, PDF bytes, annotations and error envelope', async (t) => {
  const h = await startHost()
  t.after(h.close)
  const missing = await fetch(`${h.base}/papers`)
  assert.equal(missing.status, 400)
  assert.equal(missing.headers.get('cache-control'), 'no-store')
  assert.match((await missing.json()).error, /sessionId/)
  const unknown = await fetch(`${h.base}/papers?sessionId=nope`)
  assert.equal(unknown.status, 404)
  // A caller-provided cwd is ignored: cwd is resolved only from sessionId.
  const papersRes = await fetch(`${h.base}/papers?sessionId=trusted-session&cwd=${encodeURIComponent('C:\\Windows')}`)
  assert.equal(papersRes.status, 200)
  assert.equal(papersRes.headers.get('cache-control'), 'no-store')
  const papers = await papersRes.json()
  assert.equal(papers.workspace, h.cwd)
  assert.equal(papers.papers.length, 1)
  assert.equal(papers.papers[0].key, KEY)
  assert.equal(papers.papers[0].title, KEY)
  assert.equal(papers.papers[0].author ?? papers.papers[0].authors, 'Ada Lovelace')

  const pdfRes = await fetch(`${h.base}/pdf?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)
  assert.equal(pdfRes.status, 200)
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
  assert.equal(pdfRes.headers.get('cache-control'), 'no-store')
  const bytes = Buffer.from(await pdfRes.arrayBuffer())
  assert.deepEqual(bytes, h.pdf)
  assert.equal((await fetch(`${h.base}/pdf?sessionId=trusted-session&paper=missing`)).status, 404)

  const noAnnotations = await fetch(`${h.base}/annotations?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)
  assert.equal(noAnnotations.status, 200)
  assert.equal(await noAnnotations.text(), 'null')
  const invalid = await fetch(`${h.base}/annotations`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, text: '{"format":"bad","version":99}' }) })
  assert.equal(invalid.status, 400)
  assert.match((await invalid.json()).error, /bundle/)
  const bundle = { format: 'embedpdf/annotations', version: 1, pages: [{ page: { uid: 1 }, position: 0 }], items: [{ data: { subtype: 'highlight', page: { uid: 1 }, contents: 'HTTP annotation', color: '#ffe16a', nm: 'paper-reader-ai-x' }, resources: {} }], resources: {} }
  const saved = await fetch(`${h.base}/annotations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, text: JSON.stringify(bundle) }) })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).ok, true)
  const raw = await fetch(`${h.base}/annotations?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)
  assert.equal(raw.status, 200)
  assert.match(raw.headers.get('content-type'), /application\/json/)
  assert.equal((await jsonResponse(raw)).value.items[0].data.contents, 'HTTP annotation')
  const agentAnnotations = await (await fetch(`${h.base}/agent-annotations?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&page=1`)).json()
  assert.equal(agentAnnotations.count, 1)
  assert.equal(agentAnnotations.annotations[0].ai, true)
  const malformed = await fetch(`${h.base}/annotations`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{bad' })
  assert.equal(malformed.status, 400)
  assert.match((await malformed.json()).error, /有效的 JSON/)
  assert.equal((await fetch(`${h.base}/annotations?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`, { method: 'DELETE' })).status, 405)
})

test('Host HTTP API: notes/common notes, outline, page preview and ensure-layout', async (t) => {
  const h = await startHost()
  t.after(h.close)
  await store.saveNote(h.cwd, KEY, { title: '速读', content: '# 速读\n\n$E=mc^2$' })
  const notes = await (await fetch(`${h.base}/notes?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)).json()
  assert.equal(notes.key, KEY)
  assert.equal(notes.notes[0].note, '速读.md')
  const note = await (await fetch(`${h.base}/note?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&note=${encodeURIComponent('速读.md')}`)).json()
  assert.equal(note.title, '速读')
  assert.match(note.body, /\$E=mc\^2\$/)
  assert.equal((await fetch(`${h.base}/note?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&note=${encodeURIComponent('../escape.md')}`)).status, 400)
  await store.saveCommonNote(h.cwd, { title: '跨论文比较', content: '共同点' })
  const common = await (await fetch(`${h.base}/common-notes?sessionId=trusted-session`)).json()
  assert.equal(common.notes.length, 1)
  assert.equal(common.notes[0].title, '跨论文比较')
  const commonOne = await (await fetch(`${h.base}/common-note?sessionId=trusted-session&note=${encodeURIComponent('跨论文比较.md')}`)).json()
  assert.equal(commonOne.content, '共同点')
  const outlineNull = await (await fetch(`${h.base}/outline?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)).json()
  assert.equal(outlineNull, null)
  const outline = await store.saveAiOutline(h.cwd, KEY, [{ title: '引言', page: 1 }, { title: '实验', page: 2 }])
  assert.deepEqual(await (await fetch(`${h.base}/outline?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)).json(), outline)
  const preview = await (await fetch(`${h.base}/page-text?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&page=2`)).json()
  assert.equal(preview.page, 2)
  assert.ok(preview.text.length > 0 && preview.text.length <= 520)
  assert.match(preview.text, /scaled dot product attention/)
  const info = await (await fetch(`${h.base}/info?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)).json()
  assert.equal(info.pageCount, 2)
  const read = await (await fetch(`${h.base}/read?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&start=2&end=2`)).json()
  assert.equal(read.pages[0].page, 2)
  const search = await (await fetch(`${h.base}/search?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}&query=attention&limit=2`)).json()
  assert.ok(search.matches.length >= 1 && search.matches.length <= 2)
  const layout = await fetch(`${h.base}/ensure-layout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session' }) })
  assert.equal(layout.status, 200)
  assert.equal((await layout.json()).ok, true)
})

test('Host HTTP API: AI highlight queue and acknowledgement are durable', async (t) => {
  const h = await startHost()
  t.after(h.close)
  const quote = 'This is a sample paper sentence for reading tests.'
  const marked = await store.addAiHighlights(h.cwd, KEY, [{ quote, color: 'pink' }])
  assert.equal(marked.accepted.length, 1)
  const queue = await (await fetch(`${h.base}/highlights?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`)).json()
  assert.equal(queue.items.length, 1)
  assert.equal(queue.items[0].status, undefined)
  const ack = await fetch(`${h.base}/highlights/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, ids: [marked.accepted[0].id], status: 'applied' }) })
  assert.equal(ack.status, 200)
  assert.equal((await ack.json()).changed, 1)
  const dismissed = await (await fetch(`${h.base}/highlights/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, quotes: [quote], status: 'dismissed' }) })).json()
  assert.equal(dismissed.changed, 1)
  assert.equal((await store.readAiHighlights(h.cwd, KEY)).items[0].status, 'dismissed')
  const badStatus = await fetch(`${h.base}/highlights/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, ids: [marked.accepted[0].id], status: 'pending' }) })
  assert.equal(badStatus.status, 400)
  assert.match((await badStatus.json()).error, /只允许/)
})

test('Host HTTP API: /action queues into the real Agent with trusted sessionId', async (t) => {
  const h = await startHost()
  t.after(h.close)
  const response = await fetch(`${h.base}/action`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'overview' }),
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { accepted: true, ok: true, action: 'overview', paper: KEY })
  assert.equal(h.calls.length, 1)
  const { request, signal } = h.calls[0]
  assert.match(request.requestId, /^[0-9a-f-]{36}$/i)
  assert.equal(request.sessionId, 'trusted-session')
  assert.equal(request.mode, 'queue')
  assert.equal(request.clientTimeZone, 'Asia/Shanghai')
  assert.equal(request.content.length, 1)
  assert.equal(request.content[0].type, 'text')
  assert.match(request.content[0].text, /^【来自 DSH 右栏 PDF 工具的用户动作】/)
  assert.ok(request.content[0].text.includes(`论文 key：${KEY}`))
  assert.ok(request.content[0].text.includes('动作：overview'))
  assert.ok(request.content[0].text.includes('notes/' + KEY + '/速读.md'))
  assert.ok(signal instanceof AbortSignal)
  // Single-shot overview gate: an existing note titled/named 速读 blocks a new
  // model request until the user removes the file outside the plugin.
  const beforeGates = h.calls.length
  await store.saveNote(h.cwd, KEY, { title: '速读', mode: 'replace', content: '已有速读笔记' })
  const blockedOverview = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'overview' }) })
  assert.equal(blockedOverview.status, 409)
  assert.match((await blockedOverview.json()).error, /已有《速读》.*直接删除/)
  assert.equal(h.calls.length, beforeGates)
  // Single-shot outline gate plus explicit DELETE to unlock regeneration.
  await store.saveAiOutline(h.cwd, KEY, [{ title: '已经生成的大纲', page: 1, depth: 0 }])
  const blockedOutline = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'outline' }) })
  assert.equal(blockedOutline.status, 409)
  assert.match((await blockedOutline.json()).error, /已有 AI 大纲.*删除/)
  assert.equal(h.calls.length, beforeGates)
  assert.equal((await store.readAiOutline(h.cwd, KEY)).items[0].title, '已经生成的大纲')
  const removed = await fetch(`${h.base}/outline?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.equal((await removed.json()).deleted, true)
  assert.equal(await store.readAiOutline(h.cwd, KEY), null)
  const outlineAgain = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'outline' }) })
  assert.equal(outlineAgain.status, 200)
  assert.equal((await outlineAgain.json()).accepted, true)
  assert.ok(h.calls.at(-1).request.content[0].text.includes('动作：outline'))
  const removeAgain = await (await fetch(`${h.base}/outline?sessionId=trusted-session&paper=${encodeURIComponent(KEY)}`, { method: 'DELETE' })).json()
  assert.equal(removeAgain.deleted, false)
  const before = h.calls.length
  for (const [body, pattern] of [
    [{ sessionId: 'trusted-session', paper: KEY, action: 'ask' }, /ask 需要 question/],
    [{ sessionId: 'trusted-session', paper: KEY, action: 'explain' }, /需要选中原文/],
    [{ sessionId: 'trusted-session', paper: KEY, action: 'link_summary', url: 'javascript:alert(1)' }, /HTTP\(S\)/],
    [{ sessionId: 'trusted-session', paper: KEY, action: 'wat' }, /不支持的 action/],
    [{ sessionId: 'trusted-session', paper: 'nope', action: 'overview' }, /找不到唯一匹配/],
    [{ paper: KEY, action: 'overview' }, /sessionId/],
  ]) {
    const r = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.ok(r.status >= 400 && r.status < 500)
    assert.match((await r.json()).error, pattern)
  }
  assert.equal(h.calls.length, before)
  const link = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'link_summary', url: 'https://example.com/paper' }) })
  assert.equal(link.status, 200)
  assert.match(h.calls.at(-1).request.content[0].text, /链接：https:\/\/example.com\/paper/)
  // Agent resolution failure is translated to JSON error; nothing is sent.
  h.setResolveError({ error: { code: 'session/not-found', message: 'gone' } })
  const gone = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'outline' }) })
  assert.equal(gone.status, 404)
  assert.match((await gone.json()).error, /gone/)
  h.setResolveError(null)
  h.setRejectPrompt(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
  const timeout = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'auto_highlight' }) })
  assert.equal(timeout.status, 504)
})

test('Host HTTP API enforces body limits and rejects non-JSON/malformed requests', async (t) => {
  const h = await startHost()
  t.after(h.close)
  const huge = 'x'.repeat(1024 * 1024 + 20)
  const ack = await fetch(`${h.base}/highlights/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, ids: [huge], status: 'applied' }) })
  assert.equal(ack.status, 413)
  assert.match((await ack.json()).error, /1MB/)
  const action = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'trusted-session', paper: KEY, action: 'explain', text: 'a'.repeat(2 * 1024 * 1024 + 20) }) })
  assert.equal(action.status, 413)
  const empty = await fetch(`${h.base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '' })
  assert.equal(empty.status, 400)
  const arrayBody = await fetch(`${h.base}/ensure-layout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
  assert.equal(arrayBody.status, 400)
  const notFound = await fetch(`${h.base}/missing?sessionId=trusted-session`)
  assert.equal(notFound.status, 404)
  assert.match((await notFound.json()).error, /未知/)
})
