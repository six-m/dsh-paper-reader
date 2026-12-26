/**
 * @local/dsh-paper-reader — Host half.
 *
 * Owns every disk access behind a session-bound, same-origin HTTP API and
 * forwards right-pane actions into the current session's real Agent inbox.
 * The browser supplies only a sessionId; cwd comes exclusively from DSH's
 * trusted sessions/workingDirectory services.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  PaperReaderError, addAiHighlights, annotationsForAgent, deleteAiOutline, ensureCache, ensureLayout,
  findPaperKey, ingestPaper, isOverviewNote, listCommonNotes, listNotes, listPapers,
  markAiHighlights, pagePreview, paperFilePath, paperInfo, readAiHighlights,
  readAiOutline, readAnnotationsRaw, readCommonNote, readNote, readPages,
  recordPdfQuestion, removePdfQuestion,
  renameCommonNote, renameNote, saveAiOutline, saveAnnotationsText, saveCommonNote,
  saveNote, searchPaper, workspacePaths,
} from './src/host/paper-store-v3.js?v=0.1.1-summarize-new-notes'
import { SUMMARY_SKILL_CONTENT, SUMMARY_SKILL_DESCRIPTION, SUMMARY_SKILL_NAME } from './src/host/summary-skill.js'

export const inject = ['webServer', 'sessions', 'workingDirectory', 'sessionController', 'skills']

export const API_PREFIX = '/paper-reader/api'
export const ACTIONS = Object.freeze(['explain', 'translate', 'ask', 'overview', 'outline', 'auto_highlight', 'link_summary'])

const MAX_BODY = Object.freeze({
  annotations: 30 * 1024 * 1024,
  ack: 1024 * 1024,
  action: 2 * 1024 * 1024,
  default: 2 * 1024 * 1024,
})

function headerText(raw) {
  // Node rejects CR/LF and non-latin1 in raw header values. Keep an ASCII
  // fallback plus RFC 5987 UTF-8 for the real title.
  return String(raw ?? '').replace(/[\r\n]/g, ' ')
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function text(res, status, body, type = 'text/plain; charset=utf-8') {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': bytes.length,
  })
  res.end(bytes)
}

async function readJsonBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) {
      throw new PaperReaderError(`请求体超过 ${Math.round(limit / 1024 / 1024)}MB 上限`, 413, 'BODY_TOO_LARGE')
    }
    chunks.push(bytes)
  }
  if (size === 0) throw new PaperReaderError('请求体不能为空，需要 JSON 对象', 400, 'EMPTY_BODY')
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new PaperReaderError('请求体不是有效的 JSON', 400, 'INVALID_JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PaperReaderError('请求体必须是 JSON 对象', 400, 'INVALID_BODY')
  }
  return value
}

function query(url, name) {
  return url.searchParams.get(name) ?? undefined
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PaperReaderError(`缺少参数 ${name}`, 400, 'MISSING_PARAMETER')
  }
  return value
}

function httpUrl(value, name = 'url') {
  const raw = requiredString(value, name).trim()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new PaperReaderError(`${name} 不是有效 URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PaperReaderError(`${name} 只支持 HTTP(S) 链接`)
  }
  return parsed.href
}

function clip(value, max) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').trim()
  return s.length > max ? `${s.slice(0, max)}\n…（已截断）` : s
}

/**
 * Compose the short user message delivered to the current session's real
 * Agent. Detailed contracts live once in the Paper Reading preset's system
 * prompt/tools; repeating them on every click only inflated conversation
 * history. This function never answers a paper question itself.
 */
export function buildActionPrompt(input = {}) {
  const { action } = input
  if (!ACTIONS.includes(action)) throw new PaperReaderError(`不支持的右侧动作：${String(action)}`, 400, 'INVALID_ACTION')
  const key = String(input.key ?? input.paper ?? '')
  const title = String(input.title ?? input.key ?? '').replace(/\s+/g, ' ').trim()
  const ref = title && title !== key ? `《${title}》（paper key：${key}）` : `《${key}》`
  let pageSuffix = ''
  if (input.page !== undefined && input.page !== null && input.page !== '') {
    const page = Math.round(Number(input.page))
    if (!Number.isFinite(page) || page < 1) throw new PaperReaderError('page 必须是正整数', 400, 'INVALID_PAGE')
    pageSuffix = `（p.${page}）`
  }
  const text = input.text !== undefined && input.text !== null && String(input.text).trim() !== ''
    ? clip(input.text, 12000) : ''
  const question = input.question !== undefined && input.question !== null && String(input.question).trim() !== ''
    ? clip(input.question, 4000) : ''
  if (action === 'explain') {
    if (!text) throw new PaperReaderError('explain 需要选中原文 text')
    return `【PDF 右栏】请解释论文${ref}中这段原文${pageSuffix}：\n${text}`
  }
  if (action === 'translate') {
    if (!text) throw new PaperReaderError('translate 需要选中原文 text')
    return `【PDF 右栏】请把论文${ref}中这段原文${pageSuffix}翻译成中文：\n${text}`
  }
  if (action === 'ask') {
    if (!text) throw new PaperReaderError('ask 需要选中原文 text')
    if (!question) throw new PaperReaderError('ask 需要 question')
    return `【PDF 右栏】用户就论文${ref}中的这段原文${pageSuffix}发起追问：\n${text}\n问题：${question}`
  }
  if (action === 'overview') return `【PDF 右栏】请为论文${ref}生成速读笔记。`
  if (action === 'outline') return `【PDF 右栏】请为论文${ref}生成 AI 大纲。`
  if (action === 'auto_highlight') return `【PDF 右栏】请为论文${ref}挑选值得关注的原文并添加 AI 高亮。`
  if (action === 'link_summary') {
    if (!input.url) throw new PaperReaderError('link_summary 需要 url')
    return `【PDF 右栏】请读取并总结链接 ${input.url}\n并说明它与论文${ref}的关系。`
  }
  throw new PaperReaderError(`不支持的右侧动作：${String(action)}`, 400, 'INVALID_ACTION')
}

export const actionPrompt = buildActionPrompt

function actionInputFromBody(body) {
  const action = requiredString(body.action, 'action')
  if (!ACTIONS.includes(action)) throw new PaperReaderError(`不支持的 action：${action}`, 400, 'INVALID_ACTION')
  const input = { action, paper: body.paper, key: body.paper, title: body.title }
  if (body.text !== undefined) {
    if (typeof body.text !== 'string') throw new PaperReaderError('text 必须是字符串')
    input.text = body.text
  }
  if (body.question !== undefined) {
    if (typeof body.question !== 'string') throw new PaperReaderError('question 必须是字符串')
    input.question = body.question
  }
  if (body.page !== undefined && body.page !== null && body.page !== '') {
    const page = Number(body.page)
    if (!Number.isFinite(page) || page < 1) throw new PaperReaderError('page 必须是正整数')
    input.page = Math.round(page)
  }
  if (body.url !== undefined && body.url !== null) input.url = httpUrl(body.url)
  if (action === 'explain' || action === 'translate') {
    if (!input.text || !input.text.trim()) throw new PaperReaderError(`${action} 需要选中原文 text`)
  }
  if (action === 'ask') {
    if (!input.text || !input.text.trim()) throw new PaperReaderError('ask 需要选中原文 text')
    if (!input.question || !input.question.trim()) throw new PaperReaderError('ask 需要 question')
  }
  if (action === 'link_summary') input.url = httpUrl(body.url)
  return input
}

/** Build the actual Host service around a Cordis context (also useful in unit tests). */
export function createPaperReaderHost(ctx) {
  async function rootOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new PaperReaderError('缺少可信的 sessionId', 400, 'MISSING_SESSION')
    }
    let session
    try {
      session = ctx.sessions.get(sessionId)
    } catch {
      session = undefined
    }
    if (!session) throw new PaperReaderError('找不到对应会话，请刷新页面后重试', 404, 'SESSION_NOT_FOUND')
    let cwd
    try {
      cwd = ctx.workingDirectory.get(session)
    } catch {
      cwd = undefined
    }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
      throw new PaperReaderError('该会话当前没有可用工作区', 409, 'WORKSPACE_UNAVAILABLE')
    }
    return path.resolve(cwd)
  }

  async function handleAction(body) {
    const input = actionInputFromBody(body)
    const cwd = await rootOf(body.sessionId)
    const paper = requiredString(input.paper, 'paper')
    const key = await findPaperKey(cwd, paper)
    if (!key) throw new PaperReaderError(`找不到唯一匹配的论文：${paper}`, 404, 'PAPER_NOT_FOUND')
    const info = await paperInfo(cwd, key)
    input.key = key
    input.paper = key
    input.title = info.title || key
    if (input.action === 'outline' && await readAiOutline(cwd, key)) {
      throw new PaperReaderError('当前论文已有 AI 大纲；请先在右栏“AI大纲”面板点击“删除”，再重新生成。', 409, 'OUTLINE_EXISTS')
    }
    if (input.action === 'overview') {
      const { notes } = await listNotes(cwd, key)
      if (notes.some(isOverviewNote)) {
        throw new PaperReaderError('当前论文已有《速读》笔记，不能再次生成；如需重做，请直接删除 notes 目录下的速读.md 文件后再试。', 409, 'OVERVIEW_EXISTS')
      }
    }
    const prompt = buildActionPrompt(input)
    let resolved
    try {
      resolved = await ctx.sessionController.resolveAgent(body.sessionId)
    } catch (error) {
      throw new PaperReaderError(`无法定位当前会话 Agent：${error?.message || String(error)}`, 409, 'AGENT_UNAVAILABLE')
    }
    if (!resolved || resolved.error || !resolved.agent) {
      const code = resolved?.error?.code
      const status = code === 'session/not-found' ? 404 : 409
      throw new PaperReaderError(`无法定位当前会话 Agent：${resolved?.error?.message || '会话不可用'}`, status, 'AGENT_UNAVAILABLE')
    }
    let questionAnchor = null
    if (input.action === 'ask') {
      questionAnchor = await recordPdfQuestion(cwd, key, { text: input.text, question: input.question })
    }
    const rollbackQuestion = async () => {
      if (!questionAnchor) return
      await removePdfQuestion(cwd, key, questionAnchor.id).catch(() => {})
      questionAnchor = null
    }
    let result
    try {
      result = await ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: body.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
        clientTimeZone: 'Asia/Shanghai',
      }, AbortSignal.timeout(15000))
    } catch (error) {
      await rollbackQuestion()
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new PaperReaderError('提交到主对话超时，请稍后重试', 504, 'ACTION_TIMEOUT')
      }
      throw new PaperReaderError(`提交到主对话失败：${error?.message || String(error)}`, 502, 'ACTION_FAILED')
    }
    if (!result || result.accepted !== true) {
      await rollbackQuestion()
      throw new PaperReaderError('主对话未接受本次动作', 502, 'ACTION_NOT_ACCEPTED')
    }
    return {
      accepted: true, ok: true, action: input.action, paper: key,
      ...(questionAnchor ? { questionId: questionAnchor.id } : {}),
    }
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    let sub = url.pathname
    if (sub === API_PREFIX) sub = '/'
    else if (sub.startsWith(`${API_PREFIX}/`)) sub = sub.slice(API_PREFIX.length)
    const method = (req.method || 'GET').toUpperCase()
    const sessionId = query(url, 'sessionId')

    if (sub === '/papers' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      return json(res, 200, await listPapers(cwd))
    }
    if (sub === '/pdf' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      const key = await findPaperKey(cwd, paper)
      if (!key) throw new PaperReaderError(`找不到论文：${paper}`, 404, 'PAPER_NOT_FOUND')
      await ensureCache(cwd, key)
      const file = await paperFilePath(cwd, key)
      const bytes = await readFile(file)
      const ascii = `${key.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}.pdf`
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'cache-control': 'no-store',
        'content-length': bytes.length,
        'content-disposition': `inline; filename="${headerText(ascii)}"; filename*=UTF-8''${encodeURIComponent(`${key}.pdf`)}`,
      })
      return res.end(bytes)
    }
    if (sub === '/annotations' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      const raw = await readAnnotationsRaw(cwd, paper)
      if (raw === null) return json(res, 200, null)
      return text(res, 200, raw, 'application/json; charset=utf-8')
    }
    if (sub === '/annotations' && (method === 'PUT' || method === 'POST')) {
      const body = await readJsonBody(req, MAX_BODY.annotations)
      const cwd = await rootOf(body.sessionId)
      const paper = requiredString(body.paper, 'paper')
      const payload = body.text !== undefined ? body.text : body.bundle
      if (typeof payload !== 'string' && (!payload || typeof payload !== 'object')) {
        throw new PaperReaderError('annotations 需要 text 字符串或 bundle', 400, 'INVALID_ANNOTATIONS')
      }
      return json(res, 200, { ok: true, ...(await saveAnnotationsText(cwd, paper, payload)) })
    }
    if (sub === '/highlights' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      return json(res, 200, await readAiHighlights(cwd, paper))
    }
    if (sub === '/highlights/ack' && method === 'POST') {
      const body = await readJsonBody(req, MAX_BODY.ack)
      const cwd = await rootOf(body.sessionId)
      const paper = requiredString(body.paper, 'paper')
      return json(res, 200, await markAiHighlights(cwd, paper, body))
    }
    if (sub === '/outline' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      return json(res, 200, await readAiOutline(cwd, paper))
    }
    if (sub === '/outline' && method === 'DELETE') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      return json(res, 200, { ok: true, ...(await deleteAiOutline(cwd, paper)) })
    }
    if (sub === '/page-text' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      const page = Number(query(url, 'page') ?? 1)
      return json(res, 200, await pagePreview(cwd, paper, Number.isFinite(page) ? page : 1))
    }
    if (sub === '/notes' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      return json(res, 200, await listNotes(cwd, paper))
    }
    if (sub === '/note' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const paper = requiredString(query(url, 'paper'), 'paper')
      const note = requiredString(query(url, 'note'), 'note')
      return json(res, 200, await readNote(cwd, paper, note))
    }
    if (sub === '/common-notes' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      return json(res, 200, await listCommonNotes(cwd))
    }
    if (sub === '/common-note' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const note = requiredString(query(url, 'note'), 'note')
      return json(res, 200, await readCommonNote(cwd, note))
    }
    if (sub === '/action' && method === 'POST') {
      const body = await readJsonBody(req, MAX_BODY.action)
      return json(res, 200, await handleAction(body))
    }
    if (sub === '/ensure-layout' && method === 'POST') {
      const body = await readJsonBody(req, MAX_BODY.default)
      const cwd = await rootOf(body.sessionId)
      const ws = await ensureLayout(cwd)
      return json(res, 200, { ok: true, workspace: ws.root, layout: { papers: 'papers', notes: 'notes', commonNotes: 'common-notes', state: '.paper-reader' } })
    }

    // Small compatibility/read helpers used by tools or debugging of local
    // workspaces. None accepts a caller-supplied cwd.
    if (sub === '/info' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      return json(res, 200, await paperInfo(cwd, requiredString(query(url, 'paper'), 'paper')))
    }
    if (sub === '/read' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      return json(res, 200, await readPages(cwd, requiredString(query(url, 'paper'), 'paper'), Number(query(url, 'start') ?? 1), query(url, 'end') === undefined ? undefined : Number(query(url, 'end'))))
    }
    if (sub === '/search' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      return json(res, 200, await searchPaper(cwd, requiredString(query(url, 'paper'), 'paper'), requiredString(query(url, 'query'), 'query'), Number(query(url, 'limit') ?? 12)))
    }
    if (sub === '/agent-annotations' && method === 'GET') {
      const cwd = await rootOf(sessionId)
      const page = query(url, 'page')
      return json(res, 200, await annotationsForAgent(cwd, requiredString(query(url, 'paper'), 'paper'), page === undefined ? undefined : Number(page)))
    }

    const known = new Set(['/papers', '/pdf', '/annotations', '/highlights', '/highlights/ack', '/outline', '/page-text', '/notes', '/note', '/common-notes', '/common-note', '/action', '/ensure-layout', '/info', '/read', '/search', '/agent-annotations'])
    if (known.has(sub)) throw new PaperReaderError(`方法 ${method} 不受支持`, 405, 'METHOD_NOT_ALLOWED')
    throw new PaperReaderError(`未知的 Paper Reader API：${sub}`, 404, 'NOT_FOUND')
  }

  async function handler(req, res) {
    try {
      await route(req, res)
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500
      const message = error instanceof Error ? error.message : String(error)
      if (res.headersSent) {
        res.destroy()
        return
      }
      json(res, status, { error: message })
    }
  }

  return { handler, rootOf, handleAction }
}

export function apply(ctx) {
  const host = createPaperReaderHost(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: host.handler,
  }))
  ctx.effect(() => ctx.skills.register({
    name: SUMMARY_SKILL_NAME,
    description: SUMMARY_SKILL_DESCRIPTION,
    whenToUse: '用户输入 /summarize 或 /总结，或要求把最近一次 PDF 追问至今（或指定范围）的讨论总结为一篇新的本文笔记时。',
    content: SUMMARY_SKILL_CONTENT,
    source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true },
  }), 'paper-reader.skill:summarize')
}
