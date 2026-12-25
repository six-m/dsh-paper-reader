/**
 * @local/dsh-paper-reader — right-pane PDF reader client.
 *
 * Registers the “PDF” right sidebar tab and its session-bound body. The only
 * backend is the same-origin Host API under /paper-reader/api; every action
 * for the assistant is submitted to the current session's real Agent.
 */

import React, { Component, useCallback, useEffect, useRef, useState } from 'react'
import { DocumentGate, Viewer } from '@embedpdf/react/runtime'
import { Stage, stagePlugin } from '@embedpdf/react/stage'
import { RenderLayer, renderPlugin } from '@embedpdf/react/render'
import { interactionPlugin } from '@embedpdf/react/interaction'
import { SelectionLayer, selectionPlugin } from '@embedpdf/react/selection'
import { AnnotationLayer, annotationPlugin } from '@embedpdf/react/annotation'
import { searchPlugin } from '@embedpdf/react/search'
import { LinkLayer, linkPlugin } from '@embedpdf/react/link'
import { localEngine } from '@embedpdf/engine/portable'
import {
  ACTION_LABELS, deleteJson, endpoint, errorText, getJson, postJson, successNotice,
} from './api.js'
import {
  NoticeView, NoteReadingView, NotesList, OutlinePanel, ResizableNotePane, Toolbar, buttonStyle,
} from './components.tsx'
import {
  AnnotationManager, AnnotationPersistence, AutoHighlightSync, OutlineJumpBridge,
  SelectionActions, SmartPdfLink,
} from './embed.tsx'

export const ID = '@local/dsh-paper-reader'
export const KIND = 'paper-reader'

/** Kept as a call site for diagnostics, but production emits nothing. */
function report(..._args: unknown[]) {}

const ENGINE_FACTORY = () => localEngine()
const GENERATION_TIMEOUT_MS = 180000

/** Mirrors paper-store-v3 isOverviewNote: title 速读 or file 速读.md. */
function isOverviewEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  const title = typeof entry.title === 'string' ? entry.title.normalize('NFC').trim() : ''
  const file = typeof entry.note === 'string' ? entry.note.normalize('NFC').trim().toLowerCase() : ''
  return title === '速读' || file === '速读.md'
}

function createPlugins() {
  return [
    stagePlugin(),
    renderPlugin(),
    interactionPlugin(),
    selectionPlugin(),
    annotationPlugin(),
    searchPlugin(),
    linkPlugin(),
  ]
}

const centerBox: React.CSSProperties = {
  flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column',
  alignItems: 'center', justifyContent: 'center', gap: 9, padding: '20px 22px',
  boxSizing: 'border-box', textAlign: 'center',
}
const secondaryText: React.CSSProperties = { color: 'var(--dsw-alias-label-secondary)' }

class ReaderErrorBoundary extends Component<any, any> {
  constructor(props) {
    super(props)
    this.state = { error: null, attempt: 0 }
    this.reset = this.reset.bind(this)
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error, info) {
    report('reader render error', error, info)
  }
  reset() {
    this.setState(state => ({ error: null, attempt: state.attempt + 1 }))
    this.props.onRetry?.()
  }
  render() {
    if (this.state.error) {
      return (
        <div role="alert" data-paper-reader-error-boundary="" style={centerBox}>
          <div style={{ fontSize: 15, fontWeight: 650 }}>PDF 阅读区遇到问题</div>
          <div style={{ fontSize: 12.5, lineHeight: 1.65, ...secondaryText }}>
            {errorText(this.state.error, '界面渲染失败')}
          </div>
          <button type="button" onClick={this.reset} style={buttonStyle(false)}>重试</button>
        </div>
      )
    }
    return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>
  }
}

function parseRgb(value) {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/.exec(String(value || ''))
  if (!match) return null
  const alpha = match[4] === undefined ? 1 : (match[4].endsWith('%') ? parseFloat(match[4]) / 100 : parseFloat(match[4]))
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), alpha }
}

/** keepMounted retains hidden readers; pollers and AI materialization pause until visible. */
function readerIsActive(rootRef) {
  const el = rootRef.current
  if (!el || typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return el.getClientRects().length > 0
}

/**
 * Detect the effective DSH background under our root. Re-check on root
 * attribute mutations, color-scheme changes and a 500 ms retry loop because
 * the pane can mount before the host tokens do.
 */
function useSystemDark(rootRef) {
  const [systemDark, setSystemDark] = useState(false)
  useEffect(() => {
    let stopped = false
    const detect = () => {
      if (stopped) return
      const el = rootRef.current
      if (!el) return
      const parsed = parseRgb(window.getComputedStyle(el).backgroundColor)
      if (!parsed || parsed.alpha === 0) return
      const luminance = (0.2126 * parsed.r + 0.7152 * parsed.g + 0.0722 * parsed.b) / 255
      setSystemDark(luminance < 0.48)
    }
    detect()
    let observer = null
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(detect)
      observer.observe(document.documentElement, { attributes: true })
    }
    let media = null
    try {
      media = window.matchMedia('(prefers-color-scheme: dark)')
      media.addEventListener?.('change', detect)
    } catch {}
    const retry = setInterval(detect, 500)
    return () => {
      stopped = true
      observer?.disconnect()
      media?.removeEventListener?.('change', detect)
      clearInterval(retry)
    }
  }, [rootRef])
  return systemDark
}

function PaperReaderBody({ sessionId }) {
  const rootRef = useRef(null)
  const liveRef = useRef(true)
  const noticeTimerRef = useRef(null)
  const listSeqRef = useRef(0)
  const pdfSeqRef = useRef(0)
  const selectedRef = useRef('')
  const currentDocKeyRef = useRef(null)
  const docVersionRef = useRef(0)
  const viewSeqRef = useRef(0)
  const lastOutlineTagRef = useRef('')
  const outlineEpochRef = useRef(0)
  const [plugins] = useState(createPlugins)

  const systemDark = useSystemDark(rootRef)
  const [darkOverride, setDarkOverride] = useState(null)
  const darkPages = darkOverride ?? systemDark

  const [papers, setPapers] = useState([])
  const [selectedKey, setSelectedKey] = useState('')
  const [listStatus, setListStatus] = useState('loading')
  const [listError, setListError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [viewerDoc, setViewerDoc] = useState(null)
  const [docLoading, setDocLoading] = useState(false)
  const [docError, setDocError] = useState('')

  const [notice, setNotice] = useState(null)
  const [busyAction, setBusyAction] = useState(null)
  const [panel, setPanel] = useState(null)
  const [outline, setOutline] = useState(null)
  const [deletingOutline, setDeletingOutline] = useState(false)
  const [pendingGeneration, setPendingGeneration] = useState(null)
  const [notes, setNotes] = useState([])
  const [notesLoaded, setNotesLoaded] = useState(false)
  const [commonNotes, setCommonNotes] = useState([])
  const [commonLoaded, setCommonLoaded] = useState(false)
  const [noteView, setNoteView] = useState(null)
  const [commonView, setCommonView] = useState(null)

  const showNotice = useCallback((text, kind = 'info') => {
    if (!liveRef.current) return
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    setNotice({ id: `${Date.now()}:${Math.random()}`, text, kind })
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null
      if (liveRef.current) setNotice(null)
    }, 6000)
  }, [])
  const isActive = useCallback(() => readerIsActive(rootRef), [])

  function resetPaperState() {
    pdfSeqRef.current++
    currentDocKeyRef.current = null
    setViewerDoc(null)
    setDocError('')
    setDocLoading(false)
    setBusyAction(null)
    setPanel(null)
    setNoteView(null)
    setCommonView(null)
    setOutline(null)
    setDeletingOutline(false)
    setPendingGeneration(null)
    setNotes([])
    setNotesLoaded(false)
    lastOutlineTagRef.current = ''
    outlineEpochRef.current++
    viewSeqRef.current++
  }

  async function loadPaper(key, options = {}) {
    if (!key) {
      pdfSeqRef.current++
      currentDocKeyRef.current = null
      setViewerDoc(null)
      setDocError('')
      setDocLoading(false)
      return
    }
    const seq = ++pdfSeqRef.current
    setDocLoading(true)
    setDocError('')
    try {
      let response
      try {
        response = await fetch(endpoint('/pdf', { sessionId, paper: key }), { cache: 'no-store' })
      } catch (error) {
        throw new Error(`无法连接本地插件服务：${error?.message || String(error)}`)
      }
      if (!response.ok) {
        let message = `加载 PDF 失败（HTTP ${response.status}）`
        try {
          const data = await response.json()
          if (data?.error) message = data.error
        } catch {}
        throw new Error(message)
      }
      const buffer = await response.arrayBuffer()
      if (!liveRef.current || seq !== pdfSeqRef.current) return
      if (buffer.byteLength === 0) throw new Error('PDF 文件为空')
      currentDocKeyRef.current = key
      setViewerDoc({
        key,
        bytes: new Uint8Array(buffer),
        name: `${key}.pdf`,
        version: ++docVersionRef.current,
      })
    } catch (error) {
      if (liveRef.current && seq === pdfSeqRef.current) {
        currentDocKeyRef.current = null
        setViewerDoc(null)
        setDocError(errorText(error, 'PDF 加载失败'))
        report('pdf load failed', error)
      }
    } finally {
      if (liveRef.current && seq === pdfSeqRef.current) setDocLoading(false)
    }
  }

  async function refreshPapers(options: { silent?: boolean; forcePdf?: boolean } = {}) {
    const { silent = false, forcePdf = false } = options
    const seq = ++listSeqRef.current
    if (!silent) setRefreshing(true)
    try {
      const data = await getJson('/papers', { sessionId })
      if (!liveRef.current || seq !== listSeqRef.current) return
      const next = Array.isArray(data?.papers) ? data.papers : []
      setPapers(next)
      setListError('')
      setListStatus('ready')
      let key = selectedRef.current
      if (!key || !next.some(paper => paper.key === key)) {
        key = next[0]?.key || ''
        if (key !== selectedRef.current) {
          selectedRef.current = key
          setSelectedKey(key)
          resetPaperState()
        }
      }
      if (!key) {
        await loadPaper('', { force: true })
      } else if (forcePdf || currentDocKeyRef.current !== key) {
        await loadPaper(key, { force: forcePdf })
      }
    } catch (error) {
      if (liveRef.current && seq === listSeqRef.current) {
        setListStatus('error')
        setListError(errorText(error, '读取论文列表失败'))
        if (!silent) showNotice(`刷新论文列表失败：${errorText(error)}`, 'error')
        report('papers load failed', error)
      }
    } finally {
      if (liveRef.current && seq === listSeqRef.current) setRefreshing(false)
    }
  }

  useEffect(() => {
    liveRef.current = true
    void refreshPapers({ silent: false, forcePdf: true })
    return () => {
      liveRef.current = false
      listSeqRef.current++
      pdfSeqRef.current++
      if (noticeTimerRef.current) { clearTimeout(noticeTimerRef.current); noticeTimerRef.current = null }
    }
    // sessionId identifies an independent ReaderBody instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  function selectPaper(key) {
    if (!key || key === selectedRef.current) return
    selectedRef.current = key
    setSelectedKey(key)
    resetPaperState()
    void loadPaper(key)
  }

  function refreshAll() {
    void refreshPapers({ silent: false, forcePdf: true })
  }

  // Outline polling (1800 ms), keyed by generatedAt to avoid needless renders.
  useEffect(() => {
    lastOutlineTagRef.current = ''
    setOutline(null)
    if (!selectedKey) return undefined
    let stopped = false
    const poll = async () => {
      if (!liveRef.current || !isActive()) return
      const epoch = outlineEpochRef.current
      try {
        const data = await getJson('/outline', { sessionId, paper: selectedKey })
        if (stopped || epoch !== outlineEpochRef.current) return
        const has = Boolean(data && data.version === 1 && Array.isArray(data.items) && data.items.length > 0)
        const tag = has ? `${data.generatedAt}:${data.items.length}:${data.items[0]?.title}:${data.items[data.items.length - 1]?.title}` : ''
        if (tag === lastOutlineTagRef.current) return
        lastOutlineTagRef.current = tag
        setOutline(has ? data : null)
        if (has) {
          setPendingGeneration(current => current && current.action === 'outline' && current.paper === selectedKey ? null : current)
        }
      } catch {
        // Keep the last good outline while the local service is briefly busy.
      }
    }
    void poll()
    const timer = setInterval(poll, 1800)
    return () => { stopped = true; clearInterval(timer) }
  }, [sessionId, selectedKey, isActive])

  useEffect(() => {
    if (panel === 'outline' && !outline) setPanel(null)
  }, [panel, outline])

  // A generation click is single-flight until its artifact appears. If the
  // Agent fails or is interrupted and nothing is written, unlock after a
  // generous wait so the user can retry; an existing artifact stays locked.
  useEffect(() => {
    if (!pendingGeneration) return undefined
    const pending = pendingGeneration
    const timer = setTimeout(() => {
      if (!liveRef.current) return
      setPendingGeneration(current => current === pending ? null : current)
      if (selectedRef.current === pending.paper) {
        showNotice(pending.action === 'overview'
          ? '等待速读生成超时；请先确认主对话结果。若没有生成《速读》，现在可以重试。'
          : '等待 AI 大纲生成超时；请先确认主对话结果。若没有生成大纲，现在可以重试。', 'error')
      }
    }, GENERATION_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [pendingGeneration, showNotice])

  // Single-paper note list polling every 2 s.
  useEffect(() => {
    if (!selectedKey) return undefined
    let stopped = false
    const poll = async () => {
      if (!liveRef.current || !isActive()) return
      try {
        const data = await getJson('/notes', { sessionId, paper: selectedKey })
        if (stopped) return
        const next = Array.isArray(data?.notes) ? data.notes : []
        setNotes(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
        setNotesLoaded(true)
        if (next.some(isOverviewEntry)) {
          setPendingGeneration(current => current && current.action === 'overview' && current.paper === selectedKey ? null : current)
        }
      } catch {
        // Silent: keep the last list; user-initiated errors surface elsewhere.
      }
    }
    void poll()
    const timer = setInterval(poll, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [sessionId, selectedKey, isActive])

  // Common notes poll independently of the selected paper.
  useEffect(() => {
    let stopped = false
    const poll = async () => {
      if (!liveRef.current || !isActive()) return
      try {
        const data = await getJson('/common-notes', { sessionId })
        if (stopped) return
        const next = Array.isArray(data?.notes) ? data.notes : []
        setCommonNotes(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
        setCommonLoaded(true)
      } catch {}
    }
    void poll()
    const timer = setInterval(poll, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [sessionId, isActive])

  // Refresh the open note's body when the Agent updates it on disk.
  useEffect(() => {
    if (panel !== 'notes' || !noteView || !selectedKey) return undefined
    let stopped = false
    const noteName = noteView.note
    const timer = setInterval(async () => {
      if (!liveRef.current || !isActive()) return
      try {
        const data = await getJson('/note', { sessionId, paper: selectedKey, note: noteName })
        if (stopped || !data) return
        setNoteView(previous => {
          if (!previous || previous.note !== data.note) return previous
          if (previous.title === data.title && previous.updated === data.updated
            && previous.body === data.body && previous.content === data.content) return previous
          return { ...previous, ...data }
        })
      } catch {}
    }, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [panel, noteView?.note, selectedKey, sessionId, isActive])

  useEffect(() => {
    if (panel !== 'commonNotes' || !commonView) return undefined
    let stopped = false
    const noteName = commonView.note
    const timer = setInterval(async () => {
      if (!liveRef.current || !isActive()) return
      try {
        const data = await getJson('/common-note', { sessionId, note: noteName })
        if (stopped || !data) return
        setCommonView(previous => {
          if (!previous || previous.note !== data.note) return previous
          if (previous.title === data.title && previous.updated === data.updated
            && previous.body === data.body && previous.content === data.content) return previous
          return { ...previous, ...data }
        })
      } catch {}
    }, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [panel, commonView?.note, sessionId, isActive])

  function togglePanel(name) {
    setNoteView(null)
    setCommonView(null)
    viewSeqRef.current++
    setPanel(current => current === name ? null : name)
  }

  async function openNote(note, kind) {
    if (kind === 'common') setCommonView(null)
    else setNoteView(null)
    const seq = ++viewSeqRef.current
    try {
      let data
      if (kind === 'common') data = await getJson('/common-note', { sessionId, note: note.note })
      else {
        if (!selectedKey) return
        data = await getJson('/note', { sessionId, paper: selectedKey, note: note.note })
      }
      if (seq !== viewSeqRef.current) return
      if (kind === 'common') setCommonView(data)
      else setNoteView(data)
    } catch (error) {
      if (seq === viewSeqRef.current) showNotice(`打开笔记失败：${errorText(error)}`, 'error')
    }
  }

  function backToNoteList(kind) {
    viewSeqRef.current++
    if (kind === 'common') setCommonView(null)
    else setNoteView(null)
  }

  async function submitAction(action, extra = {}) {
    const paper = selectedRef.current
    if (!paper) {
      showNotice('请先导入并选择一篇论文', 'error')
      return false
    }
    if (!ACTION_LABELS[action]) {
      showNotice(`未知动作：${String(action)}`, 'error')
      return false
    }
    setBusyAction(action)
    try {
      const response = await postJson('/action', { sessionId, paper, action, ...extra })
      if (!response || response.accepted !== true) throw new Error('主对话未接受本次请求')
      if ((action === 'overview' || action === 'outline') && selectedRef.current === paper) {
        setPendingGeneration({ action, paper, startedAt: Date.now() })
      }
      if (selectedRef.current !== paper) {
        // The request is bound to the paper that was selected when clicked;
        // do not describe it as belonging to whichever paper is now visible.
        const tail = action === 'overview'
          ? `速读概览将写入《${paper}》的《速读.md》。`
          : '请切回该论文查看结果。'
        showNotice(`已为论文《${paper}》提交“${ACTION_LABELS[action]}”请求；${tail}`, 'info')
      } else {
        showNotice(successNotice(action), action === 'overview' ? 'success' : 'info')
      }
      return true
    } catch (error) {
      showNotice(`提交“${ACTION_LABELS[action]}”失败：${errorText(error)}`, 'error')
      report('action failed', action, error)
      return false
    } finally {
      if (liveRef.current) setBusyAction(current => current === action ? null : current)
    }
  }

  async function deleteOutline() {
    const paper = selectedRef.current
    if (!paper || deletingOutline) return
    setDeletingOutline(true)
    try {
      const result = await deleteJson('/outline', { sessionId, paper })
      if (!liveRef.current || selectedRef.current !== paper) return
      // Invalidate any in-flight poll that may still carry the deleted outline.
      outlineEpochRef.current++
      lastOutlineTagRef.current = ''
      setOutline(null)
      setPanel(null)
      showNotice(result?.deleted === false ? '未找到 AI 大纲，已刷新状态。' : '已删除 AI 大纲，现在可以重新点击“生成大纲”。', 'success')
    } catch (error) {
      if (liveRef.current) showNotice(`删除 AI 大纲失败：${errorText(error, '未知错误')}`, 'error')
    } finally {
      if (liveRef.current) setDeletingOutline(false)
    }
  }

  function jumpToOutlinePage(page) {
    setPanel(null)
    window.dispatchEvent(new CustomEvent('paper-reader:go-to-page', {
      detail: { page, sessionId, paper: selectedRef.current },
    }))
  }

  const hasOverviewNote = notes.some(isOverviewEntry)
  const outlinePending = pendingGeneration?.action === 'outline' && pendingGeneration.paper === selectedKey
  const overviewPending = pendingGeneration?.action === 'overview' && pendingGeneration.paper === selectedKey

  const rootStyle: React.CSSProperties = {
    position: 'relative', width: '100%', height: '100%', minHeight: 0, minWidth: 0,
    display: 'flex', flexDirection: 'column', overflow: 'hidden', boxSizing: 'border-box',
    background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'var(--dsw-font-markdown-base, inherit)', colorScheme: darkPages ? 'dark' : 'light',
  }

  let content = null
  if (listStatus === 'loading' && papers.length === 0) {
    content = (
      <div data-paper-reader-loading="papers" style={centerBox}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>正在读取论文工作区…</div>
        <div style={{ fontSize: 12, ...secondaryText }}>首次打开会解析 PDF 文本与原始书签</div>
      </div>
    )
  } else if (listStatus === 'error' && papers.length === 0) {
    content = (
      <div role="alert" data-paper-reader-loading="error" style={centerBox}>
        <div style={{ fontSize: 15, fontWeight: 650 }}>无法读取论文工作区</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, ...secondaryText }}>{listError}</div>
        <button type="button" style={buttonStyle(false)} onClick={refreshAll}>重试</button>
      </div>
    )
  } else if (papers.length === 0) {
    content = (
      <div data-paper-reader-empty="" style={centerBox}>
        <div aria-hidden="true" style={{
          width: 40, height: 46, borderRadius: 7, border: '1.5px solid var(--dsw-alias-border-l2)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10.5, fontWeight: 700,
          letterSpacing: '.4px', color: 'var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        }}>PDF</div>
        <div style={{ fontSize: 15, fontWeight: 650 }}>把论文 PDF 放进 papers/</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.7, maxWidth: 330, ...secondaryText }}>
          在工作区根目录的 <code style={{ fontFamily: 'ui-monospace, monospace' }}>papers/</code> 放入 PDF，然后点击刷新；
          也可以让助手用 <code style={{ fontFamily: 'ui-monospace, monospace' }}>paper_ingest</code> 导入。原始 PDF 只读，不会被改写。
        </div>
        <button type="button" data-paper-reader-action="refresh-empty" style={buttonStyle(false, { opacity: refreshing ? 0.58 : 1 })} disabled={refreshing} onClick={refreshAll}>刷新</button>
      </div>
    )
  } else if (!viewerDoc) {
    content = docError ? (
      <div role="alert" data-paper-reader-doc-error="" style={centerBox}>
        <div style={{ fontSize: 15, fontWeight: 650 }}>PDF 加载失败</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, maxWidth: 360, ...secondaryText }}>{docError}</div>
        <button type="button" style={buttonStyle(false)} onClick={refreshAll}>重试</button>
      </div>
    ) : (
      <div data-paper-reader-loading="pdf" style={centerBox}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>正在加载 PDF…</div>
        <div style={{ fontSize: 12, ...secondaryText }}>正在读取原始页面，请稍候</div>
      </div>
    )
  } else {
    content = (
      <Viewer
        key={`${viewerDoc.key}:${viewerDoc.version}`}
        engine={ENGINE_FACTORY}
        plugins={plugins}
        initialDocuments={[{ source: { kind: 'bytes', id: viewerDoc.key, bytes: viewerDoc.bytes }, name: viewerDoc.name }]}
        annotationNamePrefix="paper-reader-"
        accent="var(--dsw-alias-brand-primary)"
        page={{ background: 'var(--dsw-alias-bg-base)', shadow: '0 6px 18px rgba(0,0,0,.38)' }}
        fallback={<div data-paper-reader-loading="engine" style={centerBox}><div style={{ fontSize: 14 }}>正在启动 PDF 引擎…</div></div>}
        renderError={(error) => (
          <div role="alert" style={centerBox}>
            <div style={{ fontSize: 15, fontWeight: 650 }}>PDF 引擎启动失败</div>
            <div style={{ fontSize: 12.5, ...secondaryText }}>{errorText(error)}</div>
            <button type="button" style={buttonStyle(false)} onClick={refreshAll}>重试</button>
          </div>
        )}
      >
        <div data-paper-reader-workspace="" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0, height: '100%' }}>
          <Toolbar
            papers={papers}
            selectedKey={selectedKey}
            onSelectPaper={selectPaper}
            onRefresh={refreshAll}
            refreshing={refreshing || docLoading}
            darkPages={darkPages}
            onToggleDark={() => setDarkOverride(!darkPages)}
            panel={panel}
            onTogglePanel={togglePanel}
            onAction={(action) => { void submitAction(action) }}
            busyAction={busyAction}
            outline={outline}
            outlinePending={outlinePending}
            overviewBlocked={hasOverviewNote}
            overviewPending={overviewPending}
            notesReady={notesLoaded}
            onToolError={(error) => showNotice(`切换工具失败：${errorText(error)}`, 'error')}
          />
          <div data-paper-reader-content="" style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}>
            <div data-paper-reader-pdf-area="" style={{ position: 'relative', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
              <DocumentGate fallback={
                <div data-paper-reader-loading="document" style={{ ...centerBox, height: '100%' }}>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>正在打开 PDF 页面…</div>
                  <div style={{ fontSize: 12, ...secondaryText }}>PDFium 正在本地渲染，不会上传论文</div>
                </div>
              }>
                <>
                  <AnnotationPersistence
                    sessionId={sessionId}
                    paper={viewerDoc.key}
                    onError={(message) => showNotice(message, 'error')}
                  />
                  <AutoHighlightSync
                    sessionId={sessionId}
                    paper={viewerDoc.key}
                    isActive={isActive}
                    onError={(message) => showNotice(message, 'error')}
                  />
                  <Stage
                    className="paper-reader-stage"
                    style={{ width: '100%', height: '100%', position: 'relative' }}
                    overlay={(
                      <>
                        <SelectionActions
                          sessionId={sessionId}
                          paper={viewerDoc.key}
                          onSubmitAction={submitAction}
                          onNotice={showNotice}
                        />
                        <OutlineJumpBridge sessionId={sessionId} paper={viewerDoc.key} onNotice={showNotice} />
                      </>
                    )}
                  >
                    {() => (
                      <>
                        <div
                          data-paper-reader-pages=""
                          data-paper-reader-inverted={darkPages ? 'true' : 'false'}
                          style={{
                            position: 'absolute', inset: 0,
                            filter: darkPages ? 'invert(1) hue-rotate(180deg) brightness(.92) contrast(1.05)' : undefined,
                          }}
                        >
                          <RenderLayer />
                        </div>
                        <SelectionLayer />
                        <AnnotationLayer />
                        <LinkLayer
                          renderLink={({ link, native }) => (
                            <SmartPdfLink
                              sessionId={sessionId}
                              paper={viewerDoc.key}
                              link={link}
                              native={native}
                              onSubmitAction={submitAction}
                              onNotice={showNotice}
                            />
                          )}
                        />
                      </>
                    )}
                  </Stage>
                </>
              </DocumentGate>
            </div>
            {/* Floating popovers: absolutely positioned below the fixed
                toolbar and above the PDF. They never participate in the PDF
                area's flex layout, so opening/closing/dragging a panel cannot
                resize the viewport or trigger a PDF scroll jump. */}
            <div
              data-paper-reader-panel-layer=""
              style={{
                position: 'absolute', top: 0, left: 0, right: 0, zIndex: 70,
                display: 'flex', flexDirection: 'column', pointerEvents: 'none',
                maxHeight: '100%', minWidth: 0,
              }}
            >
              {panel === 'outline' && outline && (
                <OutlinePanel
                  outline={outline}
                  onJump={jumpToOutlinePage}
                  onDelete={() => { void deleteOutline() }}
                  deleting={deletingOutline}
                />
              )}
              {panel === 'annotations' && (
                <AnnotationManager
                  sessionId={sessionId}
                  paper={viewerDoc.key}
                  onError={(message) => showNotice(message, 'error')}
                  onNotice={showNotice}
                />
              )}
              {panel === 'notes' && (
                <ResizableNotePane kind="paper" autoHeight={!noteView}>
                  {noteView ? (
                    <NoteReadingView view={noteView} kind="paper" onBack={() => backToNoteList('paper')} />
                  ) : (
                    <NotesList notes={notes} kind="paper" loading={!notesLoaded} onOpen={(note) => { void openNote(note, 'paper') }} />
                  )}
                </ResizableNotePane>
              )}
              {panel === 'commonNotes' && (
                <ResizableNotePane kind="common" autoHeight={!commonView}>
                  {commonView ? (
                    <NoteReadingView view={commonView} kind="common" onBack={() => backToNoteList('common')} />
                  ) : (
                    <NotesList notes={commonNotes} kind="common" loading={!commonLoaded} onOpen={(note) => { void openNote(note, 'common') }} />
                  )}
                </ResizableNotePane>
              )}
            </div>
          </div>
        </div>
      </Viewer>
    )
  }

  return (
    <div
      ref={rootRef}
      data-paper-reader-root=""
      data-color-scheme={darkPages ? 'dark' : 'light'}
      data-paper-reader-dark={darkPages ? 'true' : 'false'}
      data-paper-reader-system={systemDark ? 'dark' : 'light'}
      style={rootStyle}
    >
      <ReaderErrorBoundary onRetry={refreshAll}>{content}</ReaderErrorBoundary>
      <NoticeView notice={notice} />
    </div>
  )
}

export const inject = ['slots', 'sidebarRightTabs']

export function apply(ctx) {
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID,
    kind: KIND,
    keepMounted: true,
    title: () => 'PDF',
    guide: [{
      id: 'open',
      order: 40,
      title: () => 'PDF 阅读',
      description: () => '右栏精读论文：选字提问、速读笔记、AI 大纲、彩色高亮与批注管理。',
    }],
  }), 'paper-reader: right tab type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: ID,
    inject: (sessionId) => ({ sessionId }),
  }, PaperReaderBody)), 'paper-reader: right tab body')
}

export default { inject, apply }
