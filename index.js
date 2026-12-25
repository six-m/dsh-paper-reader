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
  renameCommonNote, renameNote, saveAiOutline, saveAnnotationsText, saveCommonNote,
  saveNote, searchPaper, workspacePaths,
} from './src/host/paper-store-v3.js?v=0.1.0-single-shot'

export const inject = ['webServer', 'sessions', 'workingDirectory', 'sessionController']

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
 * Compose the instruction delivered to the current session's real Agent.
 * This function never answers a paper question itself; it only frames the
 * user's right-pane intent plus the deliverable constraints.
 */
export function buildActionPrompt(input = {}) {
  const { action } = input
  if (!ACTIONS.includes(action)) throw new PaperReaderError(`不支持的右侧动作：${String(action)}`, 400, 'INVALID_ACTION')
  const key = String(input.key ?? input.paper ?? '')
  const title = String(input.title ?? input.key ?? '')
  const lines = [
    '【来自 DSH 右栏 PDF 工具的用户动作】',
    `论文：${title}`,
    `论文 key：${key}`,
    `动作：${action}`,
  ]
  if (input.page !== undefined && input.page !== null && input.page !== '') {
    const page = Math.round(Number(input.page))
    if (Number.isFinite(page) && page >= 1) lines.push(`所在页：p.${page}`)
    else throw new PaperReaderError('page 必须是正整数', 400, 'INVALID_PAGE')
  }
  if (input.text !== undefined && input.text !== null && String(input.text).trim() !== '') {
    lines.push('选中原文：', '<<<', clip(input.text, 24000), '>>>')
  }
  if (input.question !== undefined && input.question !== null && String(input.question).trim() !== '') {
    lines.push(`用户追问：${clip(input.question, 8000)}`)
  }
  if (input.url !== undefined && input.url !== null && String(input.url).trim() !== '') {
    lines.push(`链接：${input.url}`)
  }
  lines.push('', '请按以下要求完成：')

  if (action === 'explain') {
    lines.push(
      `- 基于选中原文及论文语境解释，优先使用 \`paper_info\` / \`paper_read\` 取证（本论文 key：${key}）。`,
      '- 解释概念、符号、推理步骤与作用；不要脱离原文泛泛而谈，不要编造论文未写的事实。',
      '- 事实性陈述标注原文页码，统一使用 [p.N] 格式（例如 [p.3]）。',
    )
  } else if (action === 'translate') {
    lines.push(
      '- 将选中原文翻译为自然、准确的中文，保留必要英文术语、数学符号和公式含义。',
      '- 必要时可参考原文上下文，但不要擅自扩写；如涉及事实性补充请标页码 [p.N]。',
    )
  } else if (action === 'ask') {
    lines.push(
      '- 结合选中原文、用户追问及论文语境作答；需要时用 `paper_read` 查阅相关页。',
      '- 先直接回答问题，再交代依据；事实性陈述标注页码 [p.N]。缺少依据时明确说明。',
    )
  } else if (action === 'overview') {
    lines.push(
      `- 这是“速读”。先用 \`paper_info\`（paper: ${JSON.stringify(key)}）查看结构，再用 \`paper_read\` 分批阅读摘要、引言、方法、实验、结论等足够正文；不要只凭标题或摘要臆测。`,
      '- 概览正文必须完整包含以下四部分（标题保持清晰）：',
      '  1. 「3 行总结（恰好 3 条）」：恰好三条，高度浓缩问题、方法、结果。',
      '  2. 「完整摘要（问题、方法/创新、实验结论、局限）」：四方面都要有，实验结论与局限不得省略。',
      '  3. 「关键词表（Markdown 术语｜解释）」：Markdown 表格，列出关键术语及简明中文解释。',
      '  4. 「推荐追问（3–4 个）」：给出 3–4 个值得继续追问的问题。',
      '- 所有事实性陈述尽量标注原文页码 [p.N]（1-based 原文页）；没有文本依据时明确说未抽取到。',
      '- 交付落盘规则（必须遵守）：完整速读概览只允许写入当前论文的笔记，不得在主对话输出。',
      `- 先调用 \`paper_note_list\`（paper: ${JSON.stringify(key)}）确认当前论文的笔记列表。右栏只允许在尚无名为“速读”的笔记（title 为“速读”或文件为 \`速读.md\`）时发起这个动作；正常情况下列表应没有《速读》。`,
      `- 若发现已经存在《速读》：立即停止，绝不覆盖、追加或改名旧笔记，不要调用保存；只告知用户“已存在《速读》，请直接删除 notes/${key}/速读.md 后重新点击速读”。`,
      `- 若没有：调用 \`paper_note_save({paper:${JSON.stringify(key)},title:"速读",mode:"replace",content:完整概览})\` 新建；结果必须正好是 notes/${key}/速读.md，frontmatter 的 title 为“速读”。`,
      '- 速读笔记只允许创建一次；只创建这一条，不得 append、不得追加重复段、不得生成第二条、不得覆盖已存在的速读。',
      '- 只有工具成功写入后，才可在主对话回复一句简短提示，例如：“已将速读概览写入当前论文的《速读.md》，请在右栏点击‘笔记’，打开《速读.md》读取。”',
      '- 不得粘贴或展开概览正文，不要重复/改写概览，不要再问“是否保存”。若工具失败，只如实说明错误，不能谎称已写入。',
      '- 用户会在右栏“笔记”列表读取 Markdown/KaTeX，因此写入内容使用规范 Markdown 与 LaTeX（$...$ / $$...$$）。',
    )
  } else if (action === 'outline') {
    lines.push(
      `- 先调用 \`paper_info\`（paper: ${JSON.stringify(key)}）读取原始目录、页数与结构，再按需用 \`paper_read\` 阅读必要正文；不能只看书签或标题。`,
      '- 输出 8–15 条中文结构化大纲，覆盖论文主要章节与关键方法/实验；不要照抄英文书签。',
      '- 右栏只在尚无 AI 大纲时允许发起生成；每个大纲只生成一次。若工具报告已存在大纲（OUTLINE_EXISTS），立即停止并请用户在右栏“AI大纲”面板点击“删除”后再重试，绝不覆盖或绕过。',
      `- 必须调用 \`paper_set_outline\`（paper: ${JSON.stringify(key)}, items:[{title,page,depth?}]）把大纲写入 ai-outline.json；page 是 1-based 原文页码，不要写 0-based 索引。`,
      '- 只在成功写入时调用一次，不要重复提交覆盖；之后不要再调用 `paper_set_outline`。',
      '- 工具成功后，在主对话回复与写入内容一致的 Markdown 大纲；若写入失败要如实说明，不能声称已生成。',
    )
  } else if (action === 'auto_highlight') {
    lines.push(
      `- 先用 \`paper_info\` / \`paper_read\` 阅读论文（paper: ${JSON.stringify(key)}），挑出 4–7 个最值得关注的原句。`,
      '- 每条必须是原文中同一句的连续片段，长度 20–160 字符；不得改写、拼接、翻译或用省略号代替原文。',
      `- 调用 \`paper_mark_highlights\`（paper: ${JSON.stringify(key)}, highlights:[{quote,color?}]）提交；颜色可选 yellow/green/pink/blue 或 #rrggbb，按语义合理搭配。`,
      '- 查看返回的 accepted/rejected；rejected 的句子按原因改短或重新选取原文后重试，不要谎称成功。',
      '- 提交后简短说明已入队的高亮数量与位置；实际彩色批注由右栏轮询创建，不要声称你直接画在了 PDF 上。',
    )
  } else if (action === 'link_summary') {
    lines.push(
      '- 使用 `web_fetch` 读取给定 URL 的实际内容，不要凭空猜测网页内容。',
      '- 给出 3–5 条要点，并说明该链接与本论文主题/内容的关系。',
      '- 若抓取或读取失败，如实说明失败原因，不要编造摘要。',
    )
  }
  lines.push(
    '- 如果当前会话没有 `paper_*` 工具：只依据上方选中的原文回答，或提示用户切换/新建使用“论文精读”预设的会话；不要伪造工具调用成功。',
  )
  return lines.join('\n')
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
  if (action === 'ask' && (!input.question || !input.question.trim())) {
    throw new PaperReaderError('ask 需要 question')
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
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new PaperReaderError('提交到主对话超时，请稍后重试', 504, 'ACTION_TIMEOUT')
      }
      throw new PaperReaderError(`提交到主对话失败：${error?.message || String(error)}`, 502, 'ACTION_FAILED')
    }
    if (!result || result.accepted !== true) {
      throw new PaperReaderError('主对话未接受本次动作', 502, 'ACTION_NOT_ACCEPTED')
    }
    return { accepted: true, ok: true, action: input.action, paper: key }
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
}
