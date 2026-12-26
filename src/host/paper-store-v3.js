/**
 * Paper Reader storage and business rules.
 *
 * This module is deliberately free of Cordis/DSH dependencies: it only touches
 * the local workspace. The browser half never reads disk; Host routes and the
 * paper tools both call these functions so there is a single source of truth.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as FS } from 'node:fs'
import {
  copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile,
} from 'node:fs/promises'
import path from 'node:path'

export const SCHEMA_VERSION = 1
export const COLORS = Object.freeze({
  yellow: '#ffe16a',
  green: '#b7f7a8',
  pink: '#ffc2d4',
  blue: '#b9dcff',
})
export const AI_NAME_PREFIX = 'paper-reader-ai'

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
const CONTROL_OR_ILLEGAL = /[<>:"/\\|?*\u0000-\u001f\u007f]/g
const MD_EXT = '.md'
const OVERVIEW_TITLE = '速读'
const OVERVIEW_FILE = `${OVERVIEW_TITLE}${MD_EXT}`
const MAX_DISCUSSION_ITEMS = 80

/** A user-visible failure carrying an HTTP-friendly status. */
export class PaperReaderError extends Error {
  constructor(message, status = 400, code = 'PAPER_READER_ERROR') {
    super(message)
    this.name = 'PaperReaderError'
    this.status = status
    this.code = code
  }
}

function fail(message, status = 400, code) {
  throw new PaperReaderError(message, status, code)
}

function nowIso() {
  return new Date().toISOString()
}

/** NFC, illegal-character replacement, whitespace folding, dot trim, length cap. */
export function sanitizeName(value, maxLength = 48) {
  const raw = String(value ?? '').normalize('NFC')
  const cleaned = raw
    .replace(CONTROL_OR_ILLEGAL, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, maxLength)
    .replace(/[.\s]+$/g, '')
  return cleaned
}

/** Keys become directory names, so they may never traverse or be dot segments. */
export function assertValidKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.trim() === '') {
    fail('论文 key 不能为空', 400, 'INVALID_KEY')
  }
  if (key === '.' || key === '..' || key.includes('/') || key.includes('\\') || key.includes('\0')) {
    fail('论文 key 非法：不能包含路径分隔符、NUL 或 . / ..', 400, 'INVALID_KEY')
  }
  return key
}

export function workspacePaths(cwd) {
  const root = path.resolve(cwd)
  return {
    root,
    papers: path.join(root, 'papers'),
    notes: path.join(root, 'notes'),
    commonNotes: path.join(root, 'common-notes'),
    state: path.join(root, '.paper-reader'),
  }
}

export function paperPaths(cwd, key) {
  assertValidKey(key)
  const ws = workspacePaths(cwd)
  const notesDir = path.join(ws.notes, key)
  const stateDir = path.join(ws.state, key)
  const cache = path.join(stateDir, 'cache.json')
  const annotations = path.join(stateDir, 'annotations.json')
  const highlights = path.join(stateDir, 'ai-highlights.json')
  const outline = path.join(stateDir, 'ai-outline.json')
  const discussion = path.join(stateDir, 'discussions.json')
  return {
    key,
    pdf: path.join(ws.papers, `${key}.pdf`),
    notesDir,
    stateDir,
    cache,
    annotations,
    highlights,
    outline,
    discussion,
    // Friendly aliases for callers that use the *Path naming.
    cachePath: cache,
    annotationsPath: annotations,
    highlightsPath: highlights,
    outlinePath: outline,
    discussionPath: discussion,
    notes: notesDir,
  }
}

async function mkdirp(dir) {
  await mkdir(dir, { recursive: true })
}

/** Create the four sibling locations. Safe to call repeatedly. */
export async function ensureLayout(cwd) {
  const ws = workspacePaths(cwd)
  await Promise.all([ws.papers, ws.notes, ws.commonNotes, ws.state].map(mkdirp))
  return ws
}

async function ensurePaperLayout(cwd, key) {
  const p = paperPaths(cwd, key)
  await mkdirp(p.notesDir)
  await mkdirp(p.stateDir)
  return p
}

/**
 * Write a sibling temporary file and rename it into place. A rename replaces
 * the previous complete file, so a crash never leaves half a JSON document.
 */
export async function writeAtomic(filePath, data) {
  const dir = path.dirname(filePath)
  await mkdirp(dir)
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, data, typeof data === 'string' ? 'utf8' : undefined)
    // Windows can transiently refuse a rename while another local reader has
    // the destination open. Retry the same atomic replacement briefly.
    let lastError
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rename(tmp, filePath)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
        await new Promise(resolve => setTimeout(resolve, 18 * (attempt + 1)))
      }
    }
    if (lastError) throw lastError
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

async function readJson(filePath, fallback = null) {
  let raw
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

async function exists(filePath) {
  try {
    await stat(filePath)
    return true
  } catch {
    return false
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// PDF extraction
// ---------------------------------------------------------------------------

function cleanPageText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function validMetadataTitle(value) {
  if (typeof value !== 'string') return ''
  const title = value.replace(/\s+/g, ' ').trim()
  if (!title || title.length > 500) return ''
  // Some producer defaults are literally the application name.
  if (/^(untitled|unknown|document|microsoft word|powerpoint|pdf)$/i.test(title)) return ''
  // arXiv's side stamp is sometimes exposed as the document title; it is
  // publication boilerplate rather than the paper's name.
  if (/^arxiv:/i.test(title)) return ''
  return title
}

function largestTitleFromPage(items, fallback) {
  let best = null
  let bestSize = 0
  for (const item of items) {
    if (typeof item?.str !== 'string') continue
    const text = item.str.replace(/\s+/g, ' ').trim()
    if (text.length < 3 || /^\d+$/.test(text)) continue
    const t = Array.isArray(item.transform) ? item.transform : []
    // Rotated margin stamps (arXiv's identifier is the common one) are not
    // title typography even when their font is the largest on page one.
    if (Math.abs(Number(t[1]) || 0) > 0.01 || Math.abs(Number(t[2]) || 0) > 0.01) continue
    const size = Math.hypot(Number(t[2]) || 0, Number(t[3]) || 0) || Number(item.height) || 0
    if (size > bestSize && text.length <= 240) {
      best = text
      bestSize = size
    }
  }
  return (best || fallback).slice(0, 240)
}

async function outlinePage(doc, dest) {
  try {
    let explicit = dest
    if (typeof dest === 'string') explicit = await doc.getDestination(dest)
    if (!Array.isArray(explicit) || explicit.length === 0) return null
    const target = explicit[0]
    let index
    if (Number.isInteger(target)) index = target
    else index = await doc.getPageIndex(target)
    return Number.isInteger(index) && index >= 0 ? index + 1 : null
  } catch {
    return null
  }
}

async function readPdfOutline(doc, items, depth = 0, out = []) {
  if (!Array.isArray(items) || depth > 16) return out
  for (const item of items) {
    const title = String(item?.title ?? '').replace(/\s+/g, ' ').trim()
    const page = title ? await outlinePage(doc, item.dest) : null
    if (title && page !== null) out.push({ title: title.slice(0, 240), page, depth })
    if (item?.items?.length) await readPdfOutline(doc, item.items, depth + 1, out)
  }
  return out
}

async function loadPdfjs() {
  const candidates = [
    'pdfjs-dist/legacy/build/pdf.mjs',
  ]
  let lastError
  for (const candidate of candidates) {
    try {
      return await import(candidate)
    } catch (error) {
      lastError = error
    }
  }
  fail(`无法加载 PDF.js：${errorMessage(lastError)}`, 500, 'PDFJS_UNAVAILABLE')
}

/**
 * Extract metadata, per-page text and outline using PDF.js. No workspace is
 * modified here; ingest uses it to discover a title before copying bytes.
 */
export async function extractPdfBuffer(buffer, fileName = 'paper.pdf', key = '') {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const pdfjs = await loadPdfjs()
  let doc
  try {
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      isEvalSupported: false,
      verbosity: 0,
    })
    doc = await task.promise
    let metadataInfo = {}
    try {
      const meta = await doc.getMetadata()
      metadataInfo = meta?.info && typeof meta.info === 'object' ? meta.info : {}
    } catch {
      metadataInfo = {}
    }
    const pageCount = doc.numPages
    const pages = []
    let firstPageItems = null
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const pdfPage = await doc.getPage(pageNumber)
      const content = await pdfPage.getTextContent({ includeMarkedContent: false })
      const items = Array.isArray(content?.items) ? content.items : []
      if (pageNumber === 1) firstPageItems = items
      let text = ''
      for (const item of items) {
        if (typeof item?.str === 'string') text += item.str
        if (item?.hasEOL) text += '\n'
      }
      text = cleanPageText(text)
      pages.push({ page: pageNumber, text, chars: text.length })
      try { pdfPage.cleanup?.() } catch {}
    }
    const outline = await readPdfOutline(doc, await doc.getOutline().catch(() => null))
    const fileStem = path.basename(fileName, path.extname(fileName))
    const metaTitle = validMetadataTitle(metadataInfo.Title)
    const title = metaTitle || largestTitleFromPage(firstPageItems || [], fileStem)
    const authors = typeof metadataInfo.Author === 'string'
      ? metadataInfo.Author.replace(/\s+/g, ' ').trim()
      : ''
    const subject = typeof metadataInfo.Subject === 'string'
      ? metadataInfo.Subject.replace(/\s+/g, ' ').trim()
      : ''
    const textChars = pages.reduce((total, page) => total + page.chars, 0)
    return {
      schemaVersion: SCHEMA_VERSION,
      key,
      title,
      authors,
      subject,
      pageCount,
      outline,
      pages,
      textChars,
      scannedSuspect: pages.length === 0 || pages.every(page => page.chars < 20),
      sha256,
      extractedAt: nowIso(),
    }
  } catch (error) {
    if (error instanceof PaperReaderError) throw error
    fail(`无法读取 PDF：${errorMessage(error)}`, 422, 'PDF_READ_FAILED')
  } finally {
    try { await doc?.destroy() } catch {}
  }
}

function fileKeyFromName(name) {
  const stem = path.basename(name, path.extname(name))
  return sanitizeName(stem, 32) || 'paper'
}

/** Enumerate actual PDF files with deterministic, collision-free keys. */
async function discoverPaperFiles(cwd) {
  const ws = workspacePaths(cwd)
  let entries
  try {
    entries = await readdir(ws.papers, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const used = new Set()
  const out = []
  const names = entries
    .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.pdf')
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
  for (const name of names) {
    const base = fileKeyFromName(name)
    let key = base
    for (let n = 2; used.has(key.toLowerCase()); n++) key = `${base} ${n}`
    used.add(key.toLowerCase())
    out.push({ key, name, file: path.join(ws.papers, name) })
  }
  return out
}

async function resolvePaperFile(cwd, key) {
  assertValidKey(key)
  const files = await discoverPaperFiles(cwd)
  const found = files.find(item => item.key === key)
  if (found) return found
  // Ingested papers always use papers/<key>.pdf. This also serves a cache
  // created explicitly for a key before its PDF was enumerated.
  const direct = path.join(workspacePaths(cwd).papers, `${key}.pdf`)
  if (await exists(direct)) return { key, name: `${key}.pdf`, file: direct }
  fail(`找不到论文：${key}`, 404, 'PAPER_NOT_FOUND')
}

/** Absolute path of the actual PDF on disk for a key/title reference. */
export async function paperFilePath(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  return (await resolvePaperFile(cwd, key)).file
}

function cacheReusable(cache, info) {
  return Boolean(
    cache
    && cache.schemaVersion === SCHEMA_VERSION
    && cache.file
    && cache.file.size === info.size
    && cache.file.mtimeMs === info.mtimeMs
    && Array.isArray(cache.pages)
    && cache.pageCount === cache.pages.length,
  )
}

/**
 * Return the parsed cache, rebuilding it only when schema, byte size or mtime
 * changed. The PDF itself is always the truth.
 */
export async function ensureCache(cwd, key, options = {}) {
  assertValidKey(key)
  const paper = await resolvePaperFile(cwd, key)
  const p = await ensurePaperLayout(cwd, key)
  let info
  try {
    info = await stat(paper.file)
  } catch {
    fail(`找不到论文：${key}`, 404, 'PAPER_NOT_FOUND')
  }
  if (!options.force) {
    const cached = await readJson(p.cache, null)
    if (cacheReusable(cached, info)) return cached
  }
  let buffer
  try {
    buffer = await readFile(paper.file)
  } catch (error) {
    fail(`无法读取论文文件：${errorMessage(error)}`, 422, 'PDF_READ_FAILED')
  }
  const extracted = await extractPdfBuffer(buffer, paper.name, key)
  const cache = {
    ...extracted,
    file: { size: info.size, mtimeMs: info.mtimeMs },
  }
  await writeAtomic(p.cache, `${JSON.stringify(cache, null, 2)}\n`)
  return cache
}

// ---------------------------------------------------------------------------
// Papers
// ---------------------------------------------------------------------------

async function countDirFiles(dir, predicate = () => true) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(entry => entry.isFile() && predicate(entry.name)).length
  } catch {
    return 0
  }
}

async function countAnnotations(cwd, key) {
  const raw = await readAnnotationsRaw(cwd, key)
  if (!raw) return 0
  try {
    const bundle = JSON.parse(raw)
    if (!Array.isArray(bundle?.items)) return 0
    return bundle.items.filter(item => item?.data && !['link', 'popup'].includes(item.data.subtype)).length
  } catch {
    return 0
  }
}

/** List papers in papers/, lazily extracting caches without recursion. */
export async function listPapers(cwd) {
  await ensureLayout(cwd)
  const files = await discoverPaperFiles(cwd)
  const papers = []
  for (const file of files) {
    let cache
    try {
      cache = await ensureCache(cwd, file.key)
    } catch (error) {
      papers.push({
        key: file.key,
        file: file.name,
        title: path.basename(file.name, path.extname(file.name)),
        authors: '',
        pageCount: 0,
        textChars: 0,
        scannedSuspect: false,
        noteCount: await countDirFiles(path.join(workspacePaths(cwd).notes, file.key), name => name.toLowerCase().endsWith(MD_EXT)),
        annotationCount: await countAnnotations(cwd, file.key),
        error: errorMessage(error),
      })
      continue
    }
    const ws = workspacePaths(cwd)
    papers.push({
      key: file.key,
      file: file.name,
      title: cache.title,
      authors: cache.authors || '',
      subject: cache.subject || '',
      pageCount: cache.pageCount,
      textChars: cache.textChars,
      scannedSuspect: Boolean(cache.scannedSuspect),
      noteCount: await countDirFiles(path.join(ws.notes, file.key), name => name.toLowerCase().endsWith(MD_EXT)),
      annotationCount: await countAnnotations(cwd, file.key),
      size: cache.file?.size,
      mtimeMs: cache.file?.mtimeMs,
    })
  }
  return { papers, workspace: workspacePaths(cwd).root }
}

/**
 * Resolve a model-facing paper reference: exact key, case-insensitive key,
 * exact title, then a unique substring match. Returns null on ambiguity/miss.
 */
export async function findPaperKey(cwd, paper) {
  if (typeof paper !== 'string') return null
  const query = paper.replace(/\s+/g, ' ').trim()
  if (!query) return null
  const files = await discoverPaperFiles(cwd)
  let hit = files.find(item => item.key === query)
  if (hit) return hit.key
  const lower = query.toLowerCase()
  hit = files.find(item => item.key.toLowerCase() === lower)
  if (hit) return hit.key
  const titled = []
  for (const item of files) {
    let cache = await readJson(paperPaths(cwd, item.key).cache, null)
    if (!cache) {
      try { cache = await ensureCache(cwd, item.key) } catch { cache = null }
    }
    titled.push({ ...item, title: cache?.title || '' })
  }
  hit = titled.find(item => item.title === query)
  if (hit) return hit.key
  hit = titled.find(item => item.title.toLowerCase() === lower)
  if (hit) return hit.key
  const contains = titled.filter(item => item.key.toLowerCase().includes(lower) || item.title.toLowerCase().includes(lower))
  return contains.length === 1 ? contains[0].key : null
}

async function requirePaperKey(cwd, paper) {
  const key = await findPaperKey(cwd, paper)
  if (!key) fail(`找不到唯一匹配的论文：${paper ?? '（空）'}`, 404, 'PAPER_NOT_FOUND')
  return key
}

export async function paperInfo(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  return {
    key,
    title: cache.title,
    authors: cache.authors || '',
    subject: cache.subject || '',
    pageCount: cache.pageCount,
    textChars: cache.textChars,
    scannedSuspect: Boolean(cache.scannedSuspect),
    outline: Array.isArray(cache.outline) ? cache.outline : [],
    note: cache.scannedSuspect
      ? '该 PDF 几乎没有可抽取文本，可能是扫描件；本插件不提供 OCR。'
      : undefined,
  }
}

/**
 * Copy an external PDF into papers/ without touching the source, or adopt a
 * PDF already placed in papers/. Returns the paper summary.
 */
export async function ingestPaper(cwd, sourcePath, title) {
  await ensureLayout(cwd)
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') fail('source_path 不能为空')
  const source = path.resolve(cwd, sourcePath.trim())
  let info
  try {
    info = await stat(source)
  } catch {
    fail(`找不到源文件：${sourcePath}`, 404, 'SOURCE_NOT_FOUND')
  }
  if (!info.isFile()) fail('source_path 必须是文件')
  if (path.extname(source).toLowerCase() !== '.pdf') fail('仅支持导入 .pdf 文件')
  let handle
  try {
    handle = await open(source, 'r')
    const header = Buffer.alloc(5)
    await handle.read(header, 0, 5, 0)
    if (header.toString('latin1') !== '%PDF-') fail('源文件不是有效的 PDF（缺少 %PDF- 文件头）', 422, 'INVALID_PDF')
  } finally {
    await handle?.close().catch(() => {})
  }
  const ws = workspacePaths(cwd)
  const sourceDir = await realpath(path.dirname(source)).catch(() => path.resolve(path.dirname(source)))
  const papersDir = await realpath(ws.papers).catch(() => path.resolve(ws.papers))
  const sameDir = process.platform === 'win32'
    ? sourceDir.toLowerCase() === papersDir.toLowerCase()
    : sourceDir === papersDir
  const explicitTitle = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : ''
  if (sameDir) {
    const files = await discoverPaperFiles(cwd)
    const existing = files.find(item => item.name.toLowerCase() === path.basename(source).toLowerCase())
    if (!existing) fail('无法采用 papers/ 中的 PDF', 422, 'ADOPT_FAILED')
    await ensurePaperLayout(cwd, existing.key)
    const cache = await ensureCache(cwd, existing.key, { force: true })
    if (explicitTitle) {
      cache.title = explicitTitle
      await writeAtomic(paperPaths(cwd, existing.key).cache, `${JSON.stringify(cache, null, 2)}\n`)
    }
    return {
      key: existing.key,
      title: cache.title,
      file: existing.name,
      pageCount: cache.pageCount,
      textChars: cache.textChars,
      scannedSuspect: Boolean(cache.scannedSuspect),
      adopted: true,
      created: false,
    }
  }

  let extractedTitle = ''
  try {
    extractedTitle = (await extractPdfBuffer(await readFile(source), path.basename(source))).title
  } catch (error) {
    fail(`无法解析 PDF：${errorMessage(error)}`, 422, 'PDF_READ_FAILED')
  }
  const effectiveTitle = explicitTitle || extractedTitle || path.basename(source, path.extname(source))
  const baseKey = sanitizeName(effectiveTitle, 32) || sanitizeName(path.basename(source, path.extname(source)), 32) || 'paper'
  const existingKeys = new Set((await discoverPaperFiles(cwd)).map(item => item.key.toLowerCase()))
  let key = baseKey
  let destination
  for (let n = 2; ; n++) {
    destination = path.join(ws.papers, `${key}.pdf`)
    if (!existingKeys.has(key.toLowerCase()) && !(await exists(destination))) {
      try {
        await copyFile(source, destination, FS.COPYFILE_EXCL)
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    key = `${baseKey} ${n}`
  }
  await ensurePaperLayout(cwd, key)
  const cache = await ensureCache(cwd, key, { force: true })
  if (explicitTitle) {
    cache.title = explicitTitle
    await writeAtomic(paperPaths(cwd, key).cache, `${JSON.stringify(cache, null, 2)}\n`)
  }
  return {
    key,
    title: cache.title,
    file: path.basename(destination),
    pageCount: cache.pageCount,
    textChars: cache.textChars,
    scannedSuspect: Boolean(cache.scannedSuspect),
    adopted: false,
    created: true,
  }
}

const EMPTY_PAGE_NOTICE = '（本页没有可抽取的文本，可能是扫描页；本插件不做 OCR。）'

/**
 * Read a bounded page range. Pages are 1-based; the default is three pages and
 * no call returns more than eight. Empty pages get an explicit placeholder.
 */
export async function readPages(cwd, paper, startPage = 1, endPage, options = {}) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const total = cache.pageCount
  if (!total) fail('该 PDF 没有可读页面', 422, 'EMPTY_PDF')
  const maxPages = Math.max(1, Math.min(8, Number(options.maxPages) || 8))
  let start = Math.round(Number(startPage))
  if (!Number.isFinite(start)) start = 1
  start = Math.min(Math.max(start, 1), total)
  let end = endPage === undefined || endPage === null || endPage === '' ? start + 2 : Math.round(Number(endPage))
  if (!Number.isFinite(end)) end = start + 2
  end = Math.min(Math.max(end, start), total, start + maxPages - 1)
  const pages = []
  for (let n = start; n <= end; n++) {
    const record = cache.pages[n - 1] || { page: n, text: '' }
    pages.push({ page: n, text: record.chars > 0 ? record.text : (record.text || EMPTY_PAGE_NOTICE) })
  }
  const nextStartPage = end < total ? end + 1 : null
  return {
    key,
    title: cache.title,
    pageCount: total,
    pages,
    truncated: end < total || (endPage !== undefined && Number(endPage) > end),
    nextStartPage,
    scannedSuspect: Boolean(cache.scannedSuspect),
  }
}

function compactSnippet(text, index, length, radius = 90) {
  const from = Math.max(0, index - radius)
  const to = Math.min(text.length, index + length + radius)
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`
}

/**
 * Case-insensitive search. A full phrase wins; otherwise every whitespace
 * separated term must occur on the same page. At most two snippets per page.
 */
export async function searchPaper(cwd, paper, query, limit = 12) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const phrase = String(query ?? '').replace(/\s+/g, ' ').trim()
  if (!phrase) fail('query 不能为空')
  const max = Math.max(1, Math.min(30, Math.round(Number(limit) || 12)))
  const terms = phrase.toLowerCase().split(' ').filter(Boolean)
  const snippets = []
  let phraseMode = false
  for (const page of cache.pages) {
    const haystack = page.text.toLowerCase()
    if (!haystack) continue
    const indices = []
    let pos = 0
    phraseMode = haystack.includes(phrase.toLowerCase())
    if (phraseMode) {
      while (indices.length < 2) {
        const at = haystack.indexOf(phrase.toLowerCase(), pos)
        if (at < 0) break
        indices.push(at)
        pos = at + Math.max(1, phrase.length)
      }
      var length = phrase.length
    } else if (terms.length > 1 && terms.every(term => haystack.includes(term))) {
      const at = haystack.indexOf(terms[0])
      indices.push(Math.max(0, at))
      length = terms[0].length
    }
    for (const at of indices) {
      if (snippets.length >= max) break
      snippets.push({ page: page.page, snippet: compactSnippet(page.text, at, length) })
    }
    if (snippets.length >= max) break
  }
  return {
    key,
    title: cache.title,
    query: phrase,
    mode: phraseMode ? 'phrase' : (terms.length > 1 ? 'all-terms' : 'phrase'),
    total: snippets.length,
    truncated: snippets.length >= max,
    matches: snippets,
    results: snippets,
  }
}

// ---------------------------------------------------------------------------
// Markdown notes (single-paper and common)
// ---------------------------------------------------------------------------

function parseFrontmatter(source) {
  let text = String(source ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  text = text.replace(/\r\n?/g, '\n')
  if (!text.startsWith('---\n')) return { data: {}, body: text }
  const lines = text.split('\n')
  let closing = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) { closing = i; break }
  }
  if (closing < 0) return { data: {}, body: text }
  const data = {}
  for (const line of lines.slice(1, closing)) {
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const raw = match[2].trim()
    let value = raw
    if (raw.startsWith('"')) {
      try { value = JSON.parse(raw) } catch { value = raw.replace(/^"|"$/g, '') }
    } else if (raw.startsWith("'") && raw.endsWith("'")) {
      value = raw.slice(1, -1).replace(/''/g, "'")
    }
    data[match[1]] = value
  }
  return { data, body: lines.slice(closing + 1).join('\n').replace(/^\n/, '') }
}

function serializeNote(kind, data, body) {
  const order = kind === 'common'
    ? ['title', 'scope', 'created', 'updated']
    : ['title', 'paper', 'created', 'updated']
  const lines = ['---']
  for (const key of order) {
    if (data[key] !== undefined) lines.push(`${key}: ${JSON.stringify(String(data[key]))}`)
  }
  lines.push('---')
  return `${lines.join('\n')}\n${body}`
}

function validNoteFile(note, allowBare = true) {
  if (typeof note !== 'string') fail('note 必须是 Markdown 文件名')
  let name = note.normalize('NFC').trim()
  if (!name.includes('/') && !name.includes('\\')) {
    if (!name.toLowerCase().endsWith(MD_EXT)) {
      if (!allowBare) fail('note 必须是以 .md 结尾的文件名')
      name += MD_EXT
    }
  }
  if (
    name === '.md'
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || name.includes('\0')
    || path.basename(name) !== name
  ) {
    fail('note 只允许笔记目录下的 Markdown 文件名，禁止路径穿越', 400, 'INVALID_NOTE')
  }
  return name
}

async function readMarkdownRecord(filePath) {
  const st = await stat(filePath)
  const source = await readFile(filePath, 'utf8')
  const { data, body } = parseFrontmatter(source)
  const fileTitle = path.basename(filePath).slice(0, -MD_EXT.length)
  return {
    data,
    title: typeof data.title === 'string' && data.title.trim() ? data.title : fileTitle,
    body,
    updated: typeof data.updated === 'string' && data.updated ? data.updated : new Date(st.mtimeMs).toISOString(),
    created: typeof data.created === 'string' && data.created ? data.created : new Date(st.mtimeMs).toISOString(),
  }
}

function noteSummary(noteFile, record, extra = {}) {
  return {
    note: noteFile,
    title: record.title,
    chars: [...record.body].length,
    updated: record.updated,
    created: record.created,
    ...extra,
  }
}

function uniqueNotePath(dir, title, takenFiles = new Set()) {
  const base = sanitizeName(title, 48)
  if (!base) fail('笔记标题清洗后为空，请提供有效 title', 400, 'INVALID_TITLE')
  const lowerTaken = new Set([...takenFiles].map(name => name.toLowerCase()))
  let candidate = `${base}${MD_EXT}`
  for (let n = 2; lowerTaken.has(candidate.toLowerCase()) || !base; n++) {
    candidate = `${base} ${n}${MD_EXT}`
  }
  return candidate
}

async function findNoteByTitle(dir, title) {
  let entries = []
  try {
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith(MD_EXT))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'))
  } catch {
    return null
  }
  const wanted = String(title ?? '').normalize('NFC').trim()
  for (const name of entries) {
    try {
      const record = await readMarkdownRecord(path.join(dir, name))
      if (record.title.normalize('NFC').trim() === wanted) return { note: name, record }
    } catch {}
  }
  return null
}

async function listMarkdownDir(dir, kind, extra = {}) {
  await mkdirp(dir)
  let entries = []
  try {
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith(MD_EXT))
      .map(entry => entry.name)
  } catch {
    return []
  }
  const notes = []
  for (const name of entries) {
    try {
      const record = await readMarkdownRecord(path.join(dir, name))
      notes.push(noteSummary(name, record, typeof extra === 'function' ? extra(record) : extra))
    } catch {}
  }
  notes.sort((a, b) => String(b.updated).localeCompare(String(a.updated)))
  return notes
}

/** Whether a note record is the single-paper speed-reading deliverable 《速读.md》. */
export function isOverviewNote(entry) {
  if (typeof entry === 'string') {
    const value = entry.normalize('NFC').trim()
    return value === OVERVIEW_TITLE || value.toLowerCase() === OVERVIEW_FILE
  }
  if (!entry || typeof entry !== 'object') return false
  const title = typeof entry.title === 'string' ? entry.title.normalize('NFC').trim() : ''
  const file = typeof entry.note === 'string' ? entry.note.normalize('NFC').trim().toLowerCase() : ''
  return title === OVERVIEW_TITLE || file === OVERVIEW_FILE
}

/** Notes of one paper, newest updated first. */
export async function listNotes(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  return { key, notes: await listMarkdownDir(p.notesDir, 'paper', { paper: key }) }
}

export async function readNote(cwd, paper, note) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const file = validNoteFile(note)
  let record
  try {
    record = await readMarkdownRecord(path.join(p.notesDir, file))
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`找不到笔记：${file}`, 404, 'NOTE_NOT_FOUND')
    throw error
  }
  return {
    key,
    note: file,
    title: record.title,
    content: record.body,
    body: record.body,
    chars: [...record.body].length,
    created: record.created,
    updated: record.updated,
    paper: key,
  }
}

/**
 * Create, append, replace or update-and-rename one paper note. A different
 * title never overwrites another title's file; a cleaned-name collision gets
 * a numeric suffix.
 */
export async function saveNote(cwd, paper, input = {}) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const contentRaw = input.content
  if (typeof contentRaw !== 'string') fail('content 必须是 Markdown 文本')
  const newBody = contentRaw.replace(/\r\n?/g, '\n').trim()
  if (!newBody) fail('笔记正文不能为空')
  const mode = input.mode === 'replace' ? 'replace' : 'append'
  const now = nowIso()
  let targetNote = null
  let existing = null
  if (input.note !== undefined && input.note !== null && String(input.note).trim() !== '') {
    targetNote = validNoteFile(input.note)
    try {
      existing = await readMarkdownRecord(path.join(p.notesDir, targetNote))
    } catch (error) {
      if (error?.code === 'ENOENT') fail(`找不到要更新的笔记：${targetNote}`, 404, 'NOTE_NOT_FOUND')
      throw error
    }
  } else {
    if (typeof input.title !== 'string' || !input.title.trim()) fail('新建笔记必须提供 title')
    const found = await findNoteByTitle(p.notesDir, input.title)
    if (found) {
      targetNote = found.note
      existing = found.record
    }
  }

  let desiredTitle = typeof input.title === 'string' && input.title.trim()
    ? input.title.replace(/\s+/g, ' ').trim()
    : (existing?.title || '')
  if (!desiredTitle) fail('title 不能为空')

  if (existing) {
    if (desiredTitle === OVERVIEW_TITLE || targetNote.normalize('NFC').trim().toLowerCase() === OVERVIEW_FILE || isOverviewNote({ title: existing.title, note: targetNote })) {
      fail('当前论文已有《速读》笔记，不能覆盖、追加或改名；如需重做，请直接删除 notes 目录下的速读.md 文件。', 409, 'OVERVIEW_EXISTS')
    }
    const oldTitle = existing.title
    let nextNote = targetNote
    const oldFileTitle = path.basename(targetNote).slice(0, -MD_EXT.length)
    const sanitizedNew = sanitizeName(desiredTitle, 48)
    if (!sanitizedNew) fail('笔记标题清洗后为空，请提供有效 title', 400, 'INVALID_TITLE')
    const titleChanged = desiredTitle !== oldTitle
    if (titleChanged) {
      const taken = new Set((await readdir(p.notesDir)).filter(name => name.toLowerCase() !== targetNote.toLowerCase()))
      nextNote = uniqueNotePath(p.notesDir, desiredTitle, taken)
    }
    const body = mode === 'replace' ? newBody : `${existing.body.replace(/\s+$/, '')}\n\n${newBody}`
    const metadata = {
      title: desiredTitle,
      paper: key,
      created: existing.created,
      updated: now,
    }
    const text = serializeNote('paper', metadata, body)
    const nextPath = path.join(p.notesDir, nextNote)
    await writeAtomic(nextPath, text)
    if (nextNote.toLowerCase() !== targetNote.toLowerCase()) {
      await unlink(path.join(p.notesDir, targetNote)).catch(() => {})
    } else if (nextNote !== targetNote) {
      await unlink(path.join(p.notesDir, targetNote)).catch(() => {})
    }
    return {
      key,
      note: nextNote,
      title: desiredTitle,
      chars: [...body].length,
      created: metadata.created,
      updated: now,
      mode,
      replaced: mode === 'replace',
      renamed: nextNote.toLowerCase() !== targetNote.toLowerCase() || nextNote !== targetNote,
      previousTitle: oldTitle,
    }
  }

  // New note: claim a fresh, non-colliding filename without overwriting a
  // differently titled file that happens to clean to the same name.
  const existingFiles = new Set(await readdir(p.notesDir).catch(() => []))
  if (desiredTitle === OVERVIEW_TITLE && [...existingFiles].some(name => name.normalize('NFC').trim().toLowerCase() === OVERVIEW_FILE)) {
    fail('当前论文已有《速读》笔记，不能重复创建；如需重做，请直接删除 notes 目录下的速读.md 文件。', 409, 'OVERVIEW_EXISTS')
  }
  const candidate = uniqueNotePath(p.notesDir, desiredTitle, existingFiles)
  const metadata = { title: desiredTitle, paper: key, created: now, updated: now }
  const text = serializeNote('paper', metadata, newBody)
  const filePath = path.join(p.notesDir, candidate)
  await writeAtomic(filePath, text)
  return {
    key,
    note: candidate,
    title: desiredTitle,
    chars: [...newBody].length,
    created: now,
    updated: now,
    mode,
    replaced: false,
    renamed: false,
    createdNew: true,
  }
}

export async function renameNote(cwd, paper, note, newTitle) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const file = validNoteFile(note, false)
  let record
  try {
    record = await readMarkdownRecord(path.join(p.notesDir, file))
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`找不到笔记：${file}`, 404, 'NOTE_NOT_FOUND')
    throw error
  }
  const title = String(newTitle ?? '').replace(/\s+/g, ' ').trim()
  if (title === OVERVIEW_TITLE || isOverviewNote({ title: record.title, note: file })) {
    fail('《速读》笔记是单次速读的产物，不能通过重命名绕过删除；请直接操作 notes 目录下的速读.md 文件。', 409, 'OVERVIEW_EXISTS')
  }
  const cleaned = sanitizeName(title, 48)
  if (!cleaned) fail('new_title 清洗后为空', 400, 'INVALID_TITLE')
  let next = `${cleaned}${MD_EXT}`
  if (next.toLowerCase() !== file.toLowerCase()) {
    const taken = new Set((await readdir(p.notesDir)).filter(name => name.toLowerCase() !== file.toLowerCase()))
    next = uniqueNotePath(p.notesDir, title, taken)
  }
  const metadata = { title, paper: key, created: record.created, updated: nowIso() }
  const nextPath = path.join(p.notesDir, next)
  await writeAtomic(nextPath, serializeNote('paper', metadata, record.body))
  if (next.toLowerCase() !== file.toLowerCase()) await unlink(path.join(p.notesDir, file)).catch(() => {})
  return { key, note: next, title, previousNote: file, chars: [...record.body].length, created: metadata.created, updated: metadata.updated, renamed: next.toLowerCase() !== file.toLowerCase() }
}

/** Cross-paper notes live in the top-level common-notes/ directory. */
export async function listCommonNotes(cwd) {
  await ensureLayout(cwd)
  const notes = await listMarkdownDir(workspacePaths(cwd).commonNotes, 'common', { scope: 'common' })
  return { notes }
}

export async function readCommonNote(cwd, note) {
  await ensureLayout(cwd)
  const file = validNoteFile(note)
  let record
  try {
    record = await readMarkdownRecord(path.join(workspacePaths(cwd).commonNotes, file))
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`找不到公共笔记：${file}`, 404, 'NOTE_NOT_FOUND')
    throw error
  }
  return {
    note: file,
    title: record.title,
    content: record.body,
    body: record.body,
    chars: [...record.body].length,
    created: record.created,
    updated: record.updated,
    scope: 'common',
  }
}

export async function saveCommonNote(cwd, input = {}) {
  const ws = await ensureLayout(cwd)
  const dir = ws.commonNotes
  const newBody = typeof input.content === 'string' ? input.content.replace(/\r\n?/g, '\n').trim() : ''
  if (!newBody) fail('正文不能为空', 400, 'EMPTY_NOTE')
  const mode = input.mode === 'replace' ? 'replace' : 'append'
  const now = nowIso()
  let targetNote = null
  let existing = null
  if (input.note !== undefined && input.note !== null && String(input.note).trim() !== '') {
    targetNote = validNoteFile(input.note)
    try {
      existing = await readMarkdownRecord(path.join(dir, targetNote))
    } catch (error) {
      if (error?.code === 'ENOENT') fail(`找不到要更新的公共笔记：${targetNote}`, 404, 'NOTE_NOT_FOUND')
      throw error
    }
  } else {
    if (typeof input.title !== 'string' || !input.title.trim()) fail('新建公共笔记必须提供 title')
    const found = await findNoteByTitle(dir, input.title)
    if (found) { targetNote = found.note; existing = found.record }
  }
  const desiredTitle = typeof input.title === 'string' && input.title.trim()
    ? input.title.replace(/\s+/g, ' ').trim()
    : (existing?.title || '')
  if (!desiredTitle) fail('title 不能为空')
  if (existing) {
    let nextNote = targetNote
    if (desiredTitle !== existing.title) {
      const taken = new Set((await readdir(dir)).filter(name => name.toLowerCase() !== targetNote.toLowerCase()))
      nextNote = uniqueNotePath(dir, desiredTitle, taken)
    }
    const body = mode === 'replace' ? newBody : `${existing.body.replace(/\s+$/, '')}\n\n${newBody}`
    const metadata = { title: desiredTitle, scope: 'common', created: existing.created, updated: now }
    await writeAtomic(path.join(dir, nextNote), serializeNote('common', metadata, body))
    if (nextNote.toLowerCase() !== targetNote.toLowerCase()) await unlink(path.join(dir, targetNote)).catch(() => {})
    return {
      note: nextNote,
      title: desiredTitle,
      scope: 'common',
      chars: [...body].length,
      created: metadata.created,
      updated: now,
      mode,
      replaced: mode === 'replace',
      renamed: nextNote.toLowerCase() !== targetNote.toLowerCase(),
      previousTitle: existing.title,
    }
  }
  const taken = new Set(await readdir(dir).catch(() => []))
  const candidate = uniqueNotePath(dir, desiredTitle, taken)
  const metadata = { title: desiredTitle, scope: 'common', created: now, updated: now }
  const filePath = path.join(dir, candidate)
  await writeAtomic(filePath, serializeNote('common', metadata, newBody))
  return {
    note: candidate,
    title: desiredTitle,
    scope: 'common',
    chars: [...newBody].length,
    created: now,
    updated: now,
    mode,
    replaced: false,
    renamed: false,
    createdNew: true,
  }
}

export async function renameCommonNote(cwd, note, newTitle) {
  const ws = await ensureLayout(cwd)
  const dir = ws.commonNotes
  const file = validNoteFile(note, false)
  let record
  try {
    record = await readMarkdownRecord(path.join(dir, file))
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`找不到公共笔记：${file}`, 404, 'NOTE_NOT_FOUND')
    throw error
  }
  const title = String(newTitle ?? '').replace(/\s+/g, ' ').trim()
  const cleaned = sanitizeName(title, 48)
  if (!cleaned) fail('new_title 清洗后为空', 400, 'INVALID_TITLE')
  let next = `${cleaned}${MD_EXT}`
  if (next.toLowerCase() !== file.toLowerCase()) {
    const taken = new Set((await readdir(dir)).filter(name => name.toLowerCase() !== file.toLowerCase()))
    next = uniqueNotePath(dir, title, taken)
  }
  const metadata = { title, scope: 'common', created: record.created, updated: nowIso() }
  await writeAtomic(path.join(dir, next), serializeNote('common', metadata, record.body))
  if (next.toLowerCase() !== file.toLowerCase()) await unlink(path.join(dir, file)).catch(() => {})
  return { note: next, title, previousNote: file, scope: 'common', chars: [...record.body].length, created: metadata.created, updated: metadata.updated, renamed: next.toLowerCase() !== file.toLowerCase() }
}

// ---------------------------------------------------------------------------
// Annotations (EmbedPDF v1 bundles, owned by the plugin)
// ---------------------------------------------------------------------------

export async function readAnnotationsRaw(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const p = paperPaths(cwd, key)
  try {
    return await readFile(p.annotations, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export async function saveAnnotationsText(cwd, paper, text) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  let parsed
  if (typeof text === 'string') {
    if (Buffer.byteLength(text, 'utf8') > 30 * 1024 * 1024) fail('批注文件超过 30MB 上限', 413, 'ANNOTATIONS_TOO_LARGE')
    try { parsed = JSON.parse(text) } catch { fail('annotations 不是有效的 JSON', 400, 'INVALID_ANNOTATIONS') }
  } else if (text && typeof text === 'object') {
    parsed = text
  } else fail('annotations 必须是 v1 bundle', 400, 'INVALID_ANNOTATIONS')
  if (!parsed || parsed.format !== 'embedpdf/annotations' || parsed.version !== 1 || !Array.isArray(parsed.items) || !Array.isArray(parsed.pages)) {
    fail('annotations 只接受 format="embedpdf/annotations" 且 version=1 的 bundle', 400, 'INVALID_ANNOTATIONS')
  }
  if (parsed.resources !== undefined && (parsed.resources === null || typeof parsed.resources !== 'object' || Array.isArray(parsed.resources))) {
    fail('annotations.resources 格式不正确', 400, 'INVALID_ANNOTATIONS')
  }
  for (const item of parsed.items) {
    if (!item || typeof item !== 'object' || !item.data || typeof item.data !== 'object') {
      fail('annotations.items 格式不正确', 400, 'INVALID_ANNOTATIONS')
    }
  }
  for (const page of parsed.pages) {
    if (!page || typeof page !== 'object' || !Number.isInteger(page.position) || page.position < 0) {
      fail('annotations.pages 格式不正确', 400, 'INVALID_ANNOTATIONS')
    }
  }
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`
  if (Buffer.byteLength(serialized, 'utf8') > 30 * 1024 * 1024) fail('批注文件超过 30MB 上限', 413, 'ANNOTATIONS_TOO_LARGE')
  await writeAtomic(p.annotations, serialized)
  return { key, items: parsed.items.length, pages: parsed.pages.length, savedAt: nowIso() }
}

function plainText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (!value || typeof value !== 'object') return ''
  if (typeof value.text === 'string') return value.text
  if (Array.isArray(value.paragraphs)) return value.paragraphs.map(paragraphText).filter(Boolean).join('\n')
  if (Array.isArray(value.runs)) return value.runs.map(run => typeof run === 'string' ? run : run?.text || '').join('')
  if (typeof value.plainText === 'string') return value.plainText
  return ''
}

function paragraphText(paragraph) {
  if (!paragraph) return ''
  if (typeof paragraph === 'string') return paragraph
  if (typeof paragraph.text === 'string') return paragraph.text
  if (Array.isArray(paragraph.runs)) return paragraph.runs.map(run => typeof run === 'string' ? run : run?.text || '').join('')
  return plainText(paragraph)
}

function annotationContents(data) {
  for (const key of ['contents', 'content', 'note', 'text']) {
    const value = plainText(data?.[key])
    if (value) return value
  }
  return plainText(data?.richText?.text ?? data?.richText) || ''
}

/**
 * Flatten EmbedPDF's opaque page references into 1-based page numbers and
 * ignore native Link/Popup entries. Accepts a bundle object or a raw file.
 */
export function normalizeAnnotations(cwd, paper, bundle) {
  // This function is synchronous for an already parsed bundle. When called as
  // normalizeAnnotations(bundle) the first two arguments are omitted.
  if (cwd && typeof cwd === 'object' && bundle === undefined && paper === undefined) {
    bundle = cwd
  }
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.items) || !Array.isArray(bundle.pages)) return []
  const pages = new Map()
  for (const page of bundle.pages) {
    if (!page || typeof page !== 'object') continue
    try { pages.set(JSON.stringify(page.page), Number(page.position)) } catch {}
  }
  const out = []
  for (const item of bundle.items) {
    const data = item?.data
    if (!data || typeof data !== 'object') continue
    if (data.subtype === 'link' || data.subtype === 'popup') continue
    let position
    try { position = pages.get(JSON.stringify(data.page)) } catch {}
    if (!Number.isInteger(position) || position < 0) continue
    const nm = typeof data.nm === 'string' ? data.nm : ''
    out.push({
      subtype: data.subtype || 'unknown',
      page: position + 1,
      contents: annotationContents(data),
      color: typeof data.color === 'string' ? data.color : undefined,
      author: typeof data.author === 'string' ? data.author : (typeof data.creator === 'string' ? data.creator : undefined),
      createdAt: data.createdAt,
      modifiedAt: data.modifiedAt ?? data.updatedAt,
      ai: Boolean(data.ai === true || nm.startsWith(AI_NAME_PREFIX)),
      nm: nm || undefined,
    })
  }
  return out
}

/** Read annotation bundles asynchronously for the same synchronous flattener. */
export async function readNormalizedAnnotations(cwd, paper) {
  const raw = await readAnnotationsRaw(cwd, paper)
  if (!raw) return []
  try { return normalizeAnnotations(JSON.parse(raw)) } catch { return [] }
}

export async function annotationsForAgent(cwd, paper, pageOrOptions) {
  const key = await requirePaperKey(cwd, paper)
  let annotations = await readNormalizedAnnotations(cwd, key)
  const totalCount = annotations.length
  const page = typeof pageOrOptions === 'object' && pageOrOptions !== null ? pageOrOptions.page : pageOrOptions
  if (page !== undefined && page !== null) {
    const n = Math.round(Number(page))
    if (!Number.isFinite(n) || n < 1) fail('page 必须是 1-based 正整数')
    annotations = annotations.filter(annotation => annotation.page === n)
  }
  const publicShape = annotations.map(({ nm, ...rest }) => rest)
  return {
    key,
    count: publicShape.length,
    totalCount,
    annotations: publicShape,
    note: totalCount === 0
      ? '当前论文暂无可读取的插件批注（PDF 原生链接/弹窗不计入）。'
      : (publicShape.length === 0 ? `第 ${page} 页没有批注；全文共 ${totalCount} 条。` : undefined),
  }
}

// ---------------------------------------------------------------------------
// AI highlight queue and outline
// ---------------------------------------------------------------------------

export function normalizeQuote(value) {
  return String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
}

function normalizeColor(color) {
  if (color === undefined || color === null || color === '') return COLORS.yellow
  if (typeof color === 'string') {
    const lowered = color.trim().toLowerCase()
    if (Object.hasOwn(COLORS, lowered)) return COLORS[lowered]
    if (HEX_COLOR.test(lowered)) return lowered
  }
  fail('color 只支持 yellow/green/pink/blue 或自定义 #rrggbb')
}

export async function readAiHighlights(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const queue = await readJson(p.highlights, null)
  if (queue && queue.version === 1 && Array.isArray(queue.items)) {
    return { version: 1, key, items: queue.items, updatedAt: queue.updatedAt || null }
  }
  return { version: 1, key, items: [], updatedAt: null }
}

async function readDiscussionUnlocked(p, key) {
  const raw = await readJson(p.discussion, null)
  return raw && raw.version === 1 && raw.key === key && Array.isArray(raw.items)
    ? { version: 1, key, items: raw.items, updatedAt: raw.updatedAt || null }
    : { version: 1, key, items: [], updatedAt: null }
}

/**
 * Record the verbatim PDF passage behind a right-pane follow-up question.
 * It is the default anchor for the 总结 skill and is what makes the later
 * summary able to highlight the question's original passage automatically.
 */
export async function recordPdfQuestion(cwd, paper, input = {}) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const p = await ensurePaperLayout(cwd, key)
  const quote = normalizeQuote(input.text ?? input.quote).slice(0, 12000)
  const question = normalizeQuote(input.question).slice(0, 4000)
  if (!quote) fail('PDF 追问缺少选中的原文 text')
  if (!question) fail('PDF 追问缺少 question')
  const color = normalizeColor(input.color ?? 'yellow')
  const lower = quote.toLowerCase()
  const record = cache.pages.find(page => normalizeQuote(page.text).toLowerCase().includes(lower))
  const item = {
    id: randomBytes(8).toString('hex'),
    quote,
    question,
    page: record?.page ?? null,
    color,
    askedAt: nowIso(),
  }
  return withQueueLock(p.discussion, async () => {
    const state = await readDiscussionUnlocked(p, key)
    state.items.push(item)
    if (state.items.length > MAX_DISCUSSION_ITEMS) state.items = state.items.slice(-MAX_DISCUSSION_ITEMS)
    state.updatedAt = item.askedAt
    await writeAtomic(p.discussion, `${JSON.stringify(state, null, 2)}\n`)
    return item
  })
}

/** Roll back a just-recorded question when the Agent did not accept the action. */
export async function removePdfQuestion(cwd, paper, id) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  return withQueueLock(p.discussion, async () => {
    const state = await readDiscussionUnlocked(p, key)
    const before = state.items.length
    state.items = state.items.filter(item => item.id !== id)
    if (state.items.length === before) return { removed: false }
    state.updatedAt = nowIso()
    await writeAtomic(p.discussion, `${JSON.stringify(state, null, 2)}\n`)
    return { removed: true }
  })
}

/** Recent PDF follow-up anchors, newest first. Tool results stay token-bounded. */
export async function listPdfQuestions(cwd, paper, options = {}) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const state = await readDiscussionUnlocked(p, key)
  const rawLimit = Number(options?.limit)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.round(rawLimit), 1), 30) : 10
  return {
    key,
    total: state.items.length,
    items: state.items.slice(-limit).reverse().map(item => ({
      id: item.id,
      page: item.page,
      askedAt: item.askedAt,
      question: [...item.question].slice(0, 500).join(''),
      quote: [...item.quote].slice(0, 600).join(''),
    })),
  }
}

/**
 * Turn a recorded passage into queueable exact quotes. Normal selections are
 * one quote; overlong selections are split into balanced contiguous chunks
 * (at most 420 chars each); very short selections expand to their surrounding
 * sentence so the PDF engine has a searchable highlight target.
 */
function highlightQuotesForAnchor(cache, anchor) {
  const quote = normalizeQuote(anchor.quote)
  const chars = [...quote]
  if (chars.length === 0) return []
  if (chars.length > 420) {
    const count = Math.ceil(chars.length / 420)
    const base = Math.floor(chars.length / count)
    const extra = chars.length % count
    const chunks = []
    let offset = 0
    for (let index = 0; index < count; index++) {
      const size = base + (index < extra ? 1 : 0)
      const chunk = normalizeQuote(chars.slice(offset, offset + size).join(''))
      if (chunk) chunks.push(chunk)
      offset += size
    }
    return chunks
  }
  if (chars.length >= 8) return [quote]
  // Short selections are expanded to a nearby original page excerpt. The
  // stored anchor remains the user's exact selection; only highlight geometry
  // needs a longer searchable target.
  const lower = quote.toLowerCase()
  for (const page of cache.pages) {
    const original = normalizeQuote(page.text)
    const at = original.toLowerCase().indexOf(lower)
    if (at < 0) continue
    const start = Math.max(0, at - 60)
    const expanded = original.slice(start, start + 420).trim()
    if ([...expanded].length >= 8) return [expanded]
  }
  return [quote]
}

async function highlightDiscussionAnchors(cwd, key, anchors) {
  const cache = await ensureCache(cwd, key)
  const queuedInputs = []
  for (const anchor of anchors) {
    for (const quote of highlightQuotesForAnchor(cache, anchor)) {
      queuedInputs.push({
        quote,
        color: anchor.color || COLORS.yellow,
        note: `PDF 追问原文（${anchor.id}）：${anchor.question}`.slice(0, 500),
      })
    }
  }
  const selectedInputs = queuedInputs.slice(0, 12)
  if (selectedInputs.length === 0) {
    return { accepted: [], rejected: [], alreadyHighlighted: [], pending: 0, omittedHighlightQuotes: 0, message: '没有找到可高亮的 PDF 追问锚点。' }
  }
  const result = await addAiHighlights(cwd, key, selectedInputs)
  return {
    ...result,
    alreadyHighlighted: result.rejected.filter(item => /已有批注|已在 AI 高亮队列/.test(item.reason)),
    omittedHighlightQuotes: Math.max(0, queuedInputs.length - selectedInputs.length),
  }
}

/**
 * Save a discussion summary as a brand-new paper note with a caller-chosen,
 * concise title, and in the same invocation queue highlights for the source
 * PDF question(s). Existing notes are never appended to or overwritten. The
 * browser's AutoHighlightSync turns queued entries into real PDF marks.
 */
export async function saveDiscussionSummary(cwd, paper, input = {}) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const requestedTitle = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : ''
  if (!requestedTitle) fail('title 必须是为这篇新笔记拟定的简短清晰标题', 400, 'INVALID_TITLE')
  if ([...requestedTitle].length > 40) fail('title 最多 40 个字符，请取一个更简短清晰的标题', 400, 'INVALID_TITLE')
  const content = typeof input.content === 'string' ? input.content.replace(/\r\n?/g, '\n').trim() : ''
  if (!content) fail('content 必须是非空的 Markdown 总结')
  if (input.anchors !== undefined && !Array.isArray(input.anchors)) fail('anchors 必须是 PDF 追问 id 数组')
  const requestedIds = [...new Set((input.anchors ?? []).map(id => String(id ?? '').trim()).filter(Boolean))]
  if (requestedIds.length > 12) fail('anchors 一次最多 12 个 PDF 追问锚点')

  const state = await readDiscussionUnlocked(p, key)
  let anchors
  if (requestedIds.length > 0) {
    const byId = new Map(state.items.map(item => [item.id, item]))
    const missing = requestedIds.filter(id => !byId.has(id))
    if (missing.length > 0) fail(`找不到 PDF 追问锚点：${missing.join('、')}`, 404, 'QUESTION_ANCHOR_NOT_FOUND')
    anchors = requestedIds.map(id => byId.get(id))
  } else {
    anchors = state.items.length > 0 ? [state.items[state.items.length - 1]] : []
  }

  // Serialize title selection + creation. A colliding title gets a numeric
  // suffix as a separate new note; it never becomes an update of the old one.
  const note = await withQueueLock(`${p.notesDir}:discussion-summaries`, async () => {
    let title = requestedTitle
    let suffix = 2
    while (await findNoteByTitle(p.notesDir, title)) {
      title = `${requestedTitle}（${suffix}）`
      suffix += 1
    }
    return saveNote(cwd, key, { title, content })
  })

  const highlights = anchors.length > 0 ? await highlightDiscussionAnchors(cwd, key, anchors) : {
    accepted: [],
    rejected: [],
    alreadyHighlighted: [],
    pending: 0,
    message: anchors.length === 0 ? '没有找到可高亮的 PDF 追问锚点；总结已保存。' : '',
  }
  return {
    key,
    note: note.note,
    title: note.title,
    chars: note.chars,
    created: note.created,
    updated: note.updated,
    createdNew: true,
    anchors: anchors.map(item => ({ id: item.id, page: item.page, askedAt: item.askedAt, question: item.question })),
    highlights,
    omittedHighlightQuotes: highlights.omittedHighlightQuotes ?? 0,
  }
}

// Read-modify-write operations on one queue are serialized in this Host
// process. This prevents two concurrent acks (for example, AutoHighlightSync
// confirming a newly created highlight while the user deletes another one)
// from overwriting each other's statuses.
const queueLocks = new Map()

async function withQueueLock(filePath, work) {
  const previous = queueLocks.get(filePath) || Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = previous.catch(() => {}).then(() => gate)
  queueLocks.set(filePath, tail)
  await previous.catch(() => {})
  try {
    return await work()
  } finally {
    release()
    if (queueLocks.get(filePath) === tail) queueLocks.delete(filePath)
  }
}

/**
 * Validate and enqueue 1..12 AI-selected verbatim quotes. Rejected entries are
 * explained individually; dismissed entries never block a later request.
 */
async function addAiHighlightsUnlocked(cwd, paper, highlights) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const p = await ensurePaperLayout(cwd, key)
  const list = Array.isArray(highlights) ? highlights : (Array.isArray(highlights?.highlights) ? highlights.highlights : null)
  if (!list || list.length < 1 || list.length > 12) fail('highlights 必须包含 1–12 条原文句子')
  const existing = await readJson(p.highlights, null)
  const queue = existing && existing.version === 1 && Array.isArray(existing.items)
    ? { version: 1, key, items: existing.items, updatedAt: existing.updatedAt || null }
    : { version: 1, key, items: [], updatedAt: null }
  const annotationTexts = (await readNormalizedAnnotations(cwd, key)).map(a => normalizeQuote(a.contents).toLowerCase()).filter(Boolean)
  const normalizedPages = cache.pages.map(page => ({ page: page.page, text: normalizeQuote(page.text).toLowerCase() }))
  const accepted = []
  const rejected = []
  for (let index = 0; index < list.length; index++) {
    const raw = list[index]
    let quoteInput
    let colorInput
    let noteInput = ''
    if (typeof raw === 'string') quoteInput = raw
    else if (raw && typeof raw === 'object') {
      quoteInput = raw.quote
      colorInput = raw.color
      noteInput = typeof raw.note === 'string' ? raw.note.trim() : ''
    }
    const quote = normalizeQuote(quoteInput)
    const length = [...quote].length
    if (typeof quoteInput !== 'string' || !quote) {
      rejected.push({ index, quote: quote || String(quoteInput ?? ''), reason: 'quote 必须是非空字符串' })
      continue
    }
    if (length < 8 || length > 420) {
      rejected.push({ index, quote, reason: `长度须为 8–420 字符（当前 ${length}）` })
      continue
    }
    let color
    try { color = normalizeColor(colorInput) } catch (error) {
      rejected.push({ index, quote, reason: errorMessage(error) })
      continue
    }
    const lower = quote.toLowerCase()
    const found = normalizedPages.find(page => page.text.includes(lower))
    if (!found) {
      rejected.push({ index, quote, reason: '未在论文可抽取原文中找到连续同句（不能改写、省略或跨页）' })
      continue
    }
    if (annotationTexts.includes(lower)) {
      rejected.push({ index, quote, reason: '该句已有批注/高亮，无需重复创建' })
      continue
    }
    if (queue.items.some(item => item.status !== 'dismissed' && normalizeQuote(item.quote).toLowerCase() === lower)) {
      rejected.push({ index, quote, reason: '该句已在 AI 高亮队列中（pending 或 applied）' })
      continue
    }
    const createdAt = nowIso()
    const item = {
      id: randomBytes(8).toString('hex'),
      quote,
      page: found.page,
      color,
      note: noteInput.slice(0, 500),
      createdAt,
    }
    queue.items.push(item)
    accepted.push(item)
  }
  if (accepted.length > 0) {
    queue.updatedAt = nowIso()
    await writeAtomic(p.highlights, `${JSON.stringify(queue, null, 2)}\n`)
  }
  const pending = queue.items.filter(item => item.status === undefined).length
  const message = accepted.length > 0
    ? `已入队 ${accepted.length} 条${rejected.length ? `，拒绝 ${rejected.length} 条` : ''}；右栏会自动创建高亮。`
    : `没有新入队的句子${rejected.length ? `：${rejected[0].reason}` : ''}。`
  return { accepted, rejected, pending, message }
}

export async function addAiHighlights(cwd, paper, highlights) {
  const key = await requirePaperKey(cwd, paper)
  const p = paperPaths(cwd, key)
  return withQueueLock(p.highlights, () => addAiHighlightsUnlocked(cwd, key, highlights))
}

/** Mark queued highlights applied or dismissed by ids and/or normalized quotes. */
async function markAiHighlightsUnlocked(cwd, paper, input = {}) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const status = input.status
  if (status !== 'applied' && status !== 'dismissed') fail('status 只允许 applied 或 dismissed')
  const ids = input.ids === undefined ? [] : input.ids
  const quotes = input.quotes === undefined ? [] : input.quotes
  if (!Array.isArray(ids) || ids.length > 100 || !Array.isArray(quotes) || quotes.length > 100) fail('ids/quotes 必须是数组且各不超过 100 项')
  let queue
  try {
    queue = JSON.parse(await readFile(p.highlights, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return { changed: 0, updatedAt: null }
    fail('ai-highlights.json 无法读取，未修改', 500, 'HIGHLIGHTS_CORRUPT')
  }
  if (!queue || queue.version !== 1 || !Array.isArray(queue.items)) return { changed: 0, updatedAt: null }
  const idSet = new Set(ids.filter(id => typeof id === 'string'))
  const quoteSet = new Set(quotes.filter(quote => typeof quote === 'string').map(normalizeQuote))
  if (idSet.size === 0 && quoteSet.size === 0) return { changed: 0, updatedAt: queue.updatedAt || null }
  const statusAt = nowIso()
  let changed = 0
  for (const item of queue.items) {
    if (idSet.has(item.id) || quoteSet.has(normalizeQuote(item.quote))) {
      // dismissed is a tombstone: a late "applied" acknowledgement from a
      // stale poll must never erase the user's deletion.
      if (status === 'applied' && item.status === 'dismissed') continue
      item.status = status
      item.statusAt = statusAt
      changed++
    }
  }
  if (changed > 0) {
    queue.updatedAt = statusAt
    await writeAtomic(p.highlights, `${JSON.stringify(queue, null, 2)}\n`)
  }
  return { changed, updatedAt: queue.updatedAt || null, status, pending: queue.items.filter(item => item.status === undefined).length }
}

export async function markAiHighlights(cwd, paper, input = {}) {
  const key = await requirePaperKey(cwd, paper)
  const p = paperPaths(cwd, key)
  return withQueueLock(p.highlights, () => markAiHighlightsUnlocked(cwd, key, input))
}

export async function saveAiOutline(cwd, paper, itemsOrInput) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const p = await ensurePaperLayout(cwd, key)
  return withQueueLock(p.outline, async () => {
    // An AI outline is single-shot until the user explicitly deletes it from
    // the right-pane manager. Re-check under the per-file lock so two
    // concurrent runs cannot both pass the existence check.
    if (await readAiOutline(cwd, key)) {
      fail('当前论文已有 AI 大纲；请先在右栏“AI大纲”面板点击“删除”，再重新生成。', 409, 'OUTLINE_EXISTS')
    }
    const input = Array.isArray(itemsOrInput) ? itemsOrInput : itemsOrInput?.items
    if (!Array.isArray(input) || input.length < 1 || input.length > 60) fail('items 必须包含 1–60 条大纲')
    const normalized = []
    for (let i = 0; i < input.length; i++) {
      const item = input[i]
      if (!item || typeof item !== 'object') fail(`items[${i}] 必须是对象`)
      const title = normalizeQuote(item.title).slice(0, 180)
      if (!title) fail(`items[${i}].title 不能为空`)
      const rawPage = Math.round(Number(item.page))
      if (!Number.isFinite(rawPage)) fail(`items[${i}].page 必须是数字页码`)
      const page = Math.min(Math.max(rawPage, 1), cache.pageCount)
      const rawDepth = Number(item.depth ?? 0)
      const depth = Number.isFinite(rawDepth) ? Math.min(Math.max(Math.round(rawDepth), 0), 3) : 0
      normalized.push({ title, page, depth })
    }
    const outline = {
      version: 1,
      key,
      title: cache.title,
      generatedAt: nowIso(),
      items: normalized,
    }
    await writeAtomic(p.outline, `${JSON.stringify(outline, null, 2)}\n`)
    return outline
  })
}

export async function readAiOutline(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const p = await ensurePaperLayout(cwd, key)
  const outline = await readJson(p.outline, null)
  if (
    !outline
    || outline.version !== 1
    || !Array.isArray(outline.items)
    || outline.items.length === 0
    || outline.items.some(item => !item || typeof item !== 'object' || typeof item.title !== 'string' || !Number.isInteger(item.page))
  ) return null
  return {
    version: 1,
    key,
    title: typeof outline.title === 'string' ? outline.title : '',
    generatedAt: typeof outline.generatedAt === 'string' ? outline.generatedAt : '',
    items: outline.items.map(item => ({
      title: item.title,
      page: item.page,
      depth: Number.isFinite(Number(item.depth)) ? Math.min(Math.max(Math.round(Number(item.depth)), 0), 3) : 0,
    })),
  }
}

/** Explicit user deletion: removes only ai-outline.json and unlocks generation. */
export async function deleteAiOutline(cwd, paper) {
  const key = await requirePaperKey(cwd, paper)
  const p = paperPaths(cwd, key)
  return withQueueLock(p.outline, async () => {
    let deleted = false
    try {
      await unlink(p.outline)
      deleted = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return { key, deleted, deletedAt: nowIso() }
  })
}

/** Short first-page text for native-link preview cards. */
export async function pagePreview(cwd, paper, page = 1) {
  const key = await requirePaperKey(cwd, paper)
  const cache = await ensureCache(cwd, key)
  const n = Math.min(Math.max(Math.round(Number(page)) || 1, 1), Math.max(cache.pageCount, 1))
  const record = cache.pages[n - 1]
  const text = record?.text ? record.text.replace(/\s+/g, ' ').trim().slice(0, 520) : ''
  return { page: n, text, chars: text.length }
}

// Common aliases used by integrations and tests.
export const readHighlights = readAiHighlights
export const readOutline = readAiOutline
export const notebook = { listNotes, readNote, saveNote, renameNote }
