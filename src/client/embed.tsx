/**
 * EmbedPDF-backed headless pieces of the Paper Reader:
 * annotation sidecar persistence, AI-highlight queue sync, selection actions,
 * outline page jumps, smart link cards and annotation management.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { usePageList } from '@embedpdf/react/runtime'
import { useStage } from '@embedpdf/react/stage'
import {
  AnnotationTransfer, useAnnotation, useAnnotationEvent, useAnnotationList,
} from '@embedpdf/react/annotation'
import { useSelection, useSelectionState } from '@embedpdf/react/selection'
import { SelectionMenu } from '@embedpdf/react/selection'
import { useSearch } from '@embedpdf/react/search'
import { useLink } from '@embedpdf/react/link'
import {
  HIGHLIGHT_COLORS, endpoint, errorText, getJson, postJson,
} from './api.js'

export function normQuote(value) {
  return String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
}

function plainText(value) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  if (typeof value.text === 'string') return value.text
  if (Array.isArray(value.paragraphs)) {
    return value.paragraphs.map(paragraph => {
      if (typeof paragraph === 'string') return paragraph
      if (typeof paragraph?.text === 'string') return paragraph.text
      if (Array.isArray(paragraph?.runs)) return paragraph.runs.map(run => typeof run === 'string' ? run : run?.text || '').join('')
      return plainText(paragraph)
    }).join('\n')
  }
  if (Array.isArray(value.runs)) return value.runs.map(run => typeof run === 'string' ? run : run?.text || '').join('')
  return typeof value.plainText === 'string' ? value.plainText : ''
}

function annotationContents(annotation) {
  if (!annotation) return ''
  for (const key of ['contents', 'content', 'note', 'text']) {
    const value = plainText(annotation[key])
    if (value) return value
  }
  return plainText(annotation.richText?.text ?? annotation.richText) || ''
}

// Shared between AnnotationPersistence and AutoHighlightSync, which are
// siblings under DocumentGate. AutoHighlightSync calls flush() to wait until
// the newly created highlights have actually reached annotations.json before
// it acknowledges the durable queue.
const persistenceControllers = new Map()
const persistenceKey = (sessionId, paper) => `${sessionId}\u0000${paper}`

/**
 * Restore this plugin's EmbedPDF v1 bundle once the document is ready, then
 * persist only annotations whose `nm` this plugin owns. Saves are debounced
 * 650 ms and serialized with pending/dirty merging so concurrent writes can
 * never overwrite each other.
 */
export function AnnotationPersistence({ sessionId, paper, onError }) {
  const annotation = useAnnotation()
  const liveRef = useRef(true)
  const loadedRef = useRef(false)
  const ownedRef = useRef(new Set())
  const ownedByRefRef = useRef(new Map())
  const timerRef = useRef(null)
  const retryTimerRef = useRef(null)
  const savingRef = useRef(false)
  const dirtyRef = useRef(false)
  const waitersRef = useRef([])
  const failureNotifiedRef = useRef(false)
  const errorRef = useRef(onError)
  errorRef.current = onError
  const saveRef = useRef(null)
  const flushRef = useRef(null)

  saveRef.current = async () => {
    if (!liveRef.current || !loadedRef.current) {
      const waiters = waitersRef.current.splice(0)
      for (const waiter of waiters) waiter.reject(new Error('批注持久化尚未就绪'))
      return
    }
    if (savingRef.current) {
      dirtyRef.current = true
      return
    }
    savingRef.current = true
    let failure = null
    try {
      while (liveRef.current && loadedRef.current) {
        dirtyRef.current = false
        try {
          const refs = annotation.list()
            .filter(item => ownedRef.current.has(item.nm) && item.subtype !== 'link' && item.subtype !== 'popup')
            .map(item => item.ref)
          const bundle = await annotation.export({ refs })
          if (!liveRef.current) throw new Error('批注组件已卸载')
          const text = await AnnotationTransfer.stringify(bundle)
          if (!liveRef.current) throw new Error('批注组件已卸载')
          await postJson('/annotations', { sessionId, paper, text }, 'PUT')
          failureNotifiedRef.current = false
        } catch (error) {
          failure = error
          dirtyRef.current = true
          break
        }
        if (!dirtyRef.current) break
      }
    } catch (error) {
      failure = error
    } finally {
      savingRef.current = false
      const waiters = waitersRef.current.splice(0)
      if (failure) {
        const reason = failure instanceof Error ? failure : new Error(String(failure))
        for (const waiter of waiters) waiter.reject(reason)
        if (liveRef.current && loadedRef.current) {
          if (!failureNotifiedRef.current) {
            failureNotifiedRef.current = true
            errorRef.current?.(`保存批注失败：${errorText(failure, '无法写入 annotations.json')}。将自动重试，请保持页面打开或稍后刷新。`)
          }
          // Keep the dirty bundle and retry with a short backoff; a later
          // successful PUT resets the notification guard.
          if (!retryTimerRef.current) {
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null
              if (liveRef.current && loadedRef.current && dirtyRef.current) void saveRef.current?.()
            }, 1600)
          }
        }
      } else if (!liveRef.current || !loadedRef.current) {
        for (const waiter of waiters) waiter.reject(new Error('批注组件已卸载，写入未完成'))
      } else {
        for (const waiter of waiters) waiter.resolve(true)
      }
    }
  }

  flushRef.current = () => new Promise((resolve, reject) => {
    if (!liveRef.current || !loadedRef.current) {
      reject(new Error('批注持久化尚未就绪'))
      return
    }
    waitersRef.current.push({ resolve, reject })
    dirtyRef.current = true
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
    if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null }
    void saveRef.current?.()
  })

  const scheduleSave = useCallback(() => {
    if (!liveRef.current || !loadedRef.current) return
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      dirtyRef.current = true
      void saveRef.current?.()
    }, 650)
  }, [])

  const refKey = (ref) => {
    try { return JSON.stringify(ref) } catch { return '' }
  }

  useAnnotationEvent(annotation => annotation.onCreated, (event) => {
    const created: any = (event as any)?.annotation ?? event
    if (typeof created?.nm === 'string' && created.nm) {
      ownedRef.current.add(created.nm)
      ownedByRefRef.current.set(refKey(created.ref), created.nm)
    }
    if (loadedRef.current) scheduleSave()
  })
  useAnnotationEvent(annotation => annotation.onUpdated, (event) => {
    const updated: any = (event as any)?.annotation ?? event
    if (typeof updated?.nm === 'string' && updated.nm) {
      const key = refKey(updated.ref)
      const previous = ownedByRefRef.current.get(key)
      if (previous && previous !== updated.nm) {
        // AI highlights are renamed with the paper-reader-ai prefix after
        // creation; keep exporting the same annotation under its new name.
        ownedRef.current.delete(previous)
        ownedRef.current.add(updated.nm)
        ownedByRefRef.current.set(key, updated.nm)
      } else if (previous || ownedRef.current.has(updated.nm)) {
        ownedByRefRef.current.set(key, updated.nm)
      }
    }
    if (loadedRef.current) scheduleSave()
  })
  useAnnotationEvent(annotation => annotation.onDeleted, (event) => {
    const refs = Array.isArray((event as any)?.refs) ? (event as any).refs : []
    for (const ref of refs) {
      const key = refKey(ref)
      const nm = ownedByRefRef.current.get(key)
      if (nm) ownedRef.current.delete(nm)
      ownedByRefRef.current.delete(key)
    }
    if (loadedRef.current) scheduleSave()
  })
  useAnnotationEvent(annotation => annotation.onReordered, () => {
    if (loadedRef.current) scheduleSave()
  })

  useEffect(() => {
    liveRef.current = true
    loadedRef.current = false
    ownedRef.current = new Set()
    ownedByRefRef.current = new Map()
    savingRef.current = false
    dirtyRef.current = false
    failureNotifiedRef.current = false
    waitersRef.current = []
    const controller = {
      flush: () => flushRef.current?.() ?? Promise.reject(new Error('批注持久化尚未就绪')),
      claim: (nm: string) => { if (typeof nm === 'string' && nm) ownedRef.current.add(nm) },
    }
    persistenceControllers.set(persistenceKey(sessionId, paper), controller)
    let readyTimer = null
    let loadFailed = false
    ;(async () => {
      try {
        let response
        try {
          response = await fetch(endpoint('/annotations', { sessionId, paper }), { cache: 'no-store' })
        } catch (error) {
          throw new Error(`无法连接本地插件服务：${error?.message || String(error)}`)
        }
        if (!response.ok) throw new Error(`读取 annotations 失败（HTTP ${response.status}）`)
        const raw = await response.text()
        if (!liveRef.current) return
        if (raw && raw.trim() && raw.trim() !== 'null') {
          const bundle = await AnnotationTransfer.parse(raw)
          if (!liveRef.current) return
          for (const item of bundle.items || []) {
            const nm = item?.data?.nm
            if (typeof nm === 'string' && nm) {
              ownedRef.current.add(nm)
              ownedByRefRef.current.set(refKey(item.data.ref), nm)
            }
          }
          if (Array.isArray(bundle.items) && bundle.items.length > 0) {
            await annotation.import(bundle, { pages: 'by-position' })
          }
        }
      } catch (error) {
        loadFailed = true
        if (liveRef.current) {
          errorRef.current?.(`恢复批注失败：${errorText(error, 'annotations.json 无法读取')}。为避免覆盖旧批注，本次只读不自动写入；请点工具栏“刷新”重试。`)
        }
      } finally {
        if (liveRef.current && !loadFailed) {
          // Let import-triggered events settle before enabling writes.
          readyTimer = setTimeout(() => {
            if (!liveRef.current) return
            loadedRef.current = true
            window.dispatchEvent(new CustomEvent('paper-reader:annotations-ready', {
              detail: { paperKey: paper, sessionId },
            }))
          }, 250)
        }
      }
    })()
    return () => {
      liveRef.current = false
      loadedRef.current = false
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
      if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null }
      if (readyTimer) clearTimeout(readyTimer)
      if (persistenceControllers.get(persistenceKey(sessionId, paper)) === controller) {
        persistenceControllers.delete(persistenceKey(sessionId, paper))
      }
      const waiters = waitersRef.current.splice(0)
      for (const waiter of waiters) waiter.reject(new Error('批注组件已卸载，写入未完成'))
    }
  }, [sessionId, paper, annotation])

  return null
}

/**
 * Poll the durable AI highlight queue every 1100 ms after annotations loaded.
 * Every ack is awaited sequentially. User-dismissed items are skipped forever;
 * transient locate/create failures retry up to five ticks.
 */
export function AutoHighlightSync({ sessionId, paper, onError, isActive = () => true }) {
  const annotation = useAnnotation()
  const selection = useSelection()
  const search = useSearch()
  const liveRef = useRef(true)
  const readyRef = useRef(false)
  const runningRef = useRef(false)
  const processedRef = useRef(new Set())
  const attemptsRef = useRef(new Map())
  const tickRef = useRef(null)
  const errorRef = useRef(onError)
  errorRef.current = onError
  const activeRef = useRef(isActive)
  activeRef.current = isActive

  const persistAnnotations = async () => {
    const controller = persistenceControllers.get(persistenceKey(sessionId, paper))
    if (!controller) throw new Error('批注持久化组件尚未就绪')
    await controller.flush()
  }
  const claimOwned = (nm: string) => {
    persistenceControllers.get(persistenceKey(sessionId, paper))?.claim(nm)
  }

  tickRef.current = async () => {
    if (!liveRef.current || !readyRef.current || runningRef.current || !activeRef.current?.()) return
    runningRef.current = true
    try {
      const queue = await getJson('/highlights', { sessionId, paper })
      if (!liveRef.current) return
      const items = Array.isArray(queue?.items) ? queue.items : []
      if (!items.length) return
      const processed = processedRef.current
      const attempts = attemptsRef.current
      // Existing restored/applied annotations count as materialized.
      const applied = new Set()
      for (const item of annotation.list()) {
        if (!item || item.subtype === 'link' || item.subtype === 'popup') continue
        const quote = normQuote(annotationContents(item)).toLowerCase()
        if (quote) applied.add(quote)
      }
      for (const item of items) {
        if (!liveRef.current) return
        const id = item?.id
        if (typeof id !== 'string' || !id || processed.has(id)) continue
        if (item.status === 'applied' || item.status === 'dismissed') {
          processed.add(id)
          continue
        }
        const quote = normQuote(item.quote)
        if (!quote) { processed.add(id); continue }
        const key = quote.toLowerCase()
        if (applied.has(key)) {
          // Queue entries from before statuses existed, or a write that raced
          // a reload: make sure the restored annotation is durable before
          // acknowledging the queue.
          try {
            await persistAnnotations()
            const acknowledged = await postJson('/highlights/ack', { sessionId, paper, ids: [id], status: 'applied' })
            if (acknowledged?.changed === 0) {
              // A dismissal won the race. Remove any stale AI-marked copy so
              // the tombstone and the rendered document agree.
              const stale = annotation.list().filter(candidate =>
                candidate
                && candidate.subtype !== 'link'
                && candidate.subtype !== 'popup'
                && typeof candidate.nm === 'string'
                && candidate.nm.startsWith('paper-reader-ai')
                && normQuote(annotationContents(candidate)).toLowerCase() === key)
              for (const candidate of stale) {
                try { await annotation.delete(candidate.ref) } catch {}
              }
              if (stale.length && liveRef.current) {
                try { await persistAnnotations() } catch {}
              }
            }
            processed.add(id)
          } catch (error) {
            throw new Error(`确认已有高亮失败：${errorText(error)}`)
          }
          continue
        }
        if ((attempts.get(id) || 0) >= 5) {
          processed.add(id)
          continue
        }
        try {
          const hits = await search.findAll({ text: item.quote, ignoreWhitespace: true }, { snippets: false })
          if (!liveRef.current) return
          const hit = Array.isArray(hits)
            ? hits.find(candidate => Number.isFinite(candidate?.start) && candidate?.count > 0)
            : null
          if (!hit) throw new Error('PDF 搜索未定位到这条原文')
          selection.select(hit)
          const createdResult = await annotation.createFromSelection('highlight')
          if (!liveRef.current) return
          const created = createdResult?.annotations || []
          if (!created.length) throw new Error('未能从选区创建高亮批注')
          for (let index = 0; index < created.length; index++) {
            const createdAnnotation = created[index]
            const aiName = `paper-reader-ai-${id}-${index + 1}`
            await annotation.update(createdAnnotation.ref, {
              contents: quote,
              color: item.color || HIGHLIGHT_COLORS.yellow,
              // Mark the durable record as AI-selected for paper_get_annotations.
              nm: aiName,
            })
            // Do not depend on event delivery order for ownership: if the
            // component unmounts before onUpdated reaches the handler, the
            // next mount restores this record under its new AI-prefixed name.
            claimOwned(aiName)
          }
          if (!liveRef.current) return
          try {
            // Durable order matters: annotations.json must contain the new
            // highlight before the queue can say "applied". Flush bypasses
            // the 650 ms UI debounce and waits for the actual PUT.
            await persistAnnotations()
            if (!liveRef.current) return
            const acknowledged = await postJson('/highlights/ack', { sessionId, paper, ids: [id], status: 'applied' })
            if (acknowledged?.changed === 0) {
              // The user dismissed this pending item while it was being
              // created. Roll the freshly created annotations back, persist
              // the rollback, and never acknowledge it as applied.
              for (const createdAnnotation of created) {
                try { await annotation.delete(createdAnnotation.ref) } catch {}
              }
              if (liveRef.current) {
                try { await persistAnnotations() } catch {}
              }
              processed.add(id)
              attempts.delete(id)
              continue
            }
            applied.add(key)
            attempts.delete(id)
            processed.add(id)
          } catch (error) {
            throw new Error(`高亮已创建但落盘或确认队列失败：${errorText(error)}`)
          }
        } catch (error) {
          if (!liveRef.current) return
          const count = (attempts.get(id) || 0) + 1
          attempts.set(id, count)
          if (count >= 5) {
            processed.add(id)
            errorRef.current?.(`AI 高亮创建失败（已尝试 5 次）：${errorText(error, '未知错误')}`)
          }
        }
      }
    } catch (error) {
      if (liveRef.current) errorRef.current?.(`同步 AI 高亮失败：${errorText(error, '队列读取失败')}`)
    } finally {
      runningRef.current = false
    }
  }

  useEffect(() => {
    liveRef.current = true
    readyRef.current = false
    runningRef.current = false
    processedRef.current = new Set()
    attemptsRef.current = new Map()
    const onReady = (event) => {
      const detail = event?.detail
      if (!detail || detail.paperKey !== paper || detail.sessionId !== sessionId) return
      readyRef.current = true
      void tickRef.current?.()
    }
    window.addEventListener('paper-reader:annotations-ready', onReady)
    const interval = setInterval(() => { void tickRef.current?.() }, 1100)
    return () => {
      liveRef.current = false
      readyRef.current = false
      clearInterval(interval)
      window.removeEventListener('paper-reader:annotations-ready', onReady)
    }
  }, [sessionId, paper])

  return null
}

const selectionButton: React.CSSProperties = {
  font: 'inherit', fontSize: 12, fontWeight: 500, lineHeight: '18px', padding: '3px 7px',
  borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', whiteSpace: 'nowrap',
  cursor: 'pointer', flexShrink: 0, boxSizing: 'border-box',
}

/**
 * Floating selection strip. Mounted once in Stage overlay. “取消选区” only
 * clears the selection and never touches any stored annotation.
 */
const MAX_ASK_HEIGHT = 200

export function SelectionActions({ sessionId, paper, onSubmitAction, onNotice }) {
  const selection = useSelection()
  const annotation = useAnnotation()
  const { hasSelection } = useSelectionState()
  const [asking, setAsking] = useState(false)
  const [question, setQuestion] = useState('')
  const [working, setWorking] = useState(false)
  const inputRef = useRef(null)
  const menuRef = useRef(null)
  const [menuWidth, setMenuWidth] = useState(null)

  useEffect(() => {
    if (!hasSelection) {
      setAsking(false)
      setQuestion('')
    }
  }, [hasSelection])
  useEffect(() => {
    if (asking) inputRef.current?.focus()
  }, [asking])
  // Remember the compact action strip's own natural width once it appears.
  // Opening 追问 keeps that width instead of jumping to the right-pane width;
  // only the textarea height grows.
  useLayoutEffect(() => {
    if (asking || !hasSelection) return
    const el = menuRef.current
    if (!el) return
    const width = Math.round(el.getBoundingClientRect().width)
    if (width > 0) setMenuWidth(previous => previous === width ? previous : width)
  }, [asking, hasSelection])
  // Grow the multiline composer with its content. At the cap it scrolls
  // internally instead of covering the whole PDF.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!asking || !el) return
    el.style.height = 'auto'
    const next = Math.min(Math.max(el.scrollHeight, 36), MAX_ASK_HEIGHT)
    el.style.height = `${next}px`
    el.style.overflowY = el.scrollHeight > MAX_ASK_HEIGHT ? 'auto' : 'hidden'
  }, [asking, question])

  const readSelection = async () => {
    try {
      const text = (await selection.readText()).trim()
      if (!text) onNotice?.('没有可用的选中文本，请先用选择工具拖选一段原文', 'error')
      return text
    } catch (error) {
      onNotice?.(`读取选中原文失败：${errorText(error)}`, 'error')
      return ''
    }
  }

  const askAction = async (action, extra = {}) => {
    const text = await readSelection()
    if (!text) return false
    setWorking(true)
    try {
      return await onSubmitAction(action, { text, ...extra })
    } finally {
      setWorking(false)
    }
  }

  const sendQuestion = async () => {
    if (working) return
    const q = question.trim()
    if (!q) { inputRef.current?.focus(); return }
    const ok = await askAction('ask', { question: q })
    if (ok) { setQuestion(''); setAsking(false) }
  }

  const mark = async (kind, color: string | undefined = undefined) => {
    const text = await readSelection()
    if (!text) return
    setWorking(true)
    try {
      const result = await annotation.createFromSelection(kind)
      const created = result?.annotations || []
      if (!created.length) {
        onNotice?.('未能在选区上创建标记，请重新拖选原文', 'error')
        return
      }
      for (const item of created) {
        await annotation.update(item.ref, color ? { contents: text, color } : { contents: text })
      }
      const colorName = Object.keys(HIGHLIGHT_COLORS).find(name => HIGHLIGHT_COLORS[name] === color)
      onNotice?.(kind === 'underline' ? '已添加下划线批注' : `已添加${({ yellow: '黄色', green: '绿色', pink: '粉色', blue: '蓝色' })[colorName] || ''}高亮`, 'success')
    } catch (error) {
      onNotice?.(`添加批注失败：${errorText(error)}`, 'error')
    } finally {
      setWorking(false)
    }
  }

  return (
    <SelectionMenu placement="top" gap={8}>
      <div
        ref={menuRef}
        data-paper-reader-selection-menu=""
        onMouseDown={(event) => event.stopPropagation()}
        style={{
          display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', justifyContent: 'center',
          width: menuWidth ? `${menuWidth}px` : 'max-content',
          maxWidth: 'min(440px, 92vw)', padding: '4px 5px', borderRadius: 9,
          border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-overlay)',
          boxShadow: '0 6px 20px rgba(0,0,0,.28)', boxSizing: 'border-box',
          fontFamily: 'var(--dsw-font-markdown-base, inherit)',
        }}
      >
        <button type="button" data-paper-reader-action="explain" style={selectionButton} disabled={working}
          onClick={() => askAction('explain')}>解释</button>
        <button type="button" data-paper-reader-action="translate" style={selectionButton} disabled={working}
          onClick={() => askAction('translate')}>翻译</button>
        <button type="button" data-paper-reader-action="ask" aria-expanded={asking} style={{ ...selectionButton, ...(asking ? { border: '1px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-bg-layer-2)' } : {}) }} disabled={working}
          onClick={() => setAsking(value => !value)}>追问</button>
        {[['yellow', '黄色'], ['green', '绿色'], ['pink', '粉色'], ['blue', '蓝色']].map(([name, label]) => (
          <button
            key={name}
            type="button"
            data-paper-reader-action={`highlight-${name}`}
            title={`${label}高亮`}
            aria-label={`${label}高亮`}
            disabled={working}
            onClick={() => mark('highlight', HIGHLIGHT_COLORS[name])}
            style={{ ...selectionButton, padding: 3, width: 26, height: 26, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <span aria-hidden="true" style={{ display: 'block', width: 15, height: 15, borderRadius: 4, background: HIGHLIGHT_COLORS[name], boxShadow: 'inset 0 0 0 1px rgba(0,0,0,.16)' }} />
          </button>
        ))}
        <button type="button" data-paper-reader-action="underline" style={selectionButton} disabled={working}
          onClick={() => mark('underline')}>下划线</button>
        <button type="button" data-paper-reader-action="cancel-selection" title="仅取消当前选区，不删除任何批注" style={selectionButton} disabled={working}
          onClick={() => { try { selection.clear() } catch {} setAsking(false) }}>取消选区</button>
        {asking && (
          <textarea
            ref={inputRef}
            data-paper-reader-ask-input=""
            rows={1}
            value={question}
            disabled={working}
            placeholder="追问什么？Enter 换行，Ctrl+Enter 发送"
            aria-label="对选中原文的追问"
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void sendQuestion() }
              else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setAsking(false); setQuestion('') }
            }}
            style={{
              font: 'inherit', fontSize: 12.5, lineHeight: '19px', padding: '7px 9px',
              flex: '0 0 100%', width: '100%', minWidth: 0, minHeight: 36, height: 36,
              borderRadius: 7, border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)', color: 'inherit', outline: 'none',
              boxSizing: 'border-box', resize: 'none', overflowY: 'hidden', whiteSpace: 'pre-wrap',
            }}
          />
        )}
      </div>
    </SelectionMenu>
  )
}

/** The single Stage-overlay navigation listener; goToPage uses a 0-based index. */
export function OutlineJumpBridge({ sessionId, paper, onNotice }) {
  const stage = useStage()
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  useEffect(() => {
    const onJump = (event) => {
      const detail = event?.detail
      // keepMounted retains other Reader instances in the same window. A jump
      // is addressed to one session+paper so a background PDF never moves.
      if (detail?.sessionId !== undefined && detail.sessionId !== sessionId) return
      if (detail?.paper !== undefined && detail.paper !== paper) return
      const page = detail?.page
      if (!Number.isInteger(page) || page < 1) {
        noticeRef.current?.('大纲页码无效', 'error')
        return
      }
      try {
        stage.goToPage(page - 1, { behavior: 'instant' })
        noticeRef.current?.(`已跳转到第 ${page} 页`, 'info')
      } catch (error) {
        noticeRef.current?.(`跳转失败：${errorText(error)}`, 'error')
      }
    }
    window.addEventListener('paper-reader:go-to-page', onJump)
    return () => window.removeEventListener('paper-reader:go-to-page', onJump)
  }, [stage, sessionId, paper])
  return null
}

const cardStyle: React.CSSProperties = {
  width: 280, maxWidth: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-overlay)',
  boxShadow: '0 6px 20px rgba(0,0,0,.30)', color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'var(--dsw-font-markdown-base, inherit)', fontSize: 12, lineHeight: 1.55,
  textAlign: 'left',
}

function SmartLinkCard({ sessionId, paper, resolution, pageNumber, rect, onClose, onSubmitAction, onNotice }) {
  const [summary, setSummary] = useState(null)
  const [loading, setLoading] = useState(false)
  const [summaryError, setSummaryError] = useState('')
  const [working, setWorking] = useState(false)
  const isInternal = resolution?.kind === 'destination'
  const uri = resolution?.kind === 'uri' ? resolution.uri : ''
  const external = /^https?:\/\//i.test(uri)
  useEffect(() => {
    if (!isInternal || !pageNumber || summary !== null) return undefined
    let cancelled = false
    setLoading(true)
    setSummaryError('')
    getJson('/page-text', { sessionId, paper, page: pageNumber })
      .then(data => { if (!cancelled) setSummary(data?.text || '') })
      .catch(error => { if (!cancelled) setSummaryError(errorText(error, '读取失败')) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [isInternal, pageNumber, summary, sessionId, paper])
  if (!isInternal && !external) return null
  const submit = async () => {
    setWorking(true)
    try { await onSubmitAction('link_summary', { url: uri }) }
    finally { setWorking(false) }
  }
  return (
    <div
      data-paper-reader-link-card={isInternal ? 'internal' : 'external'}
      onMouseEnter={() => {}}
      onMouseDown={(event) => event.stopPropagation()}
      style={cardStyle}
    >
      {isInternal ? (
        <>
          <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 3 }}>
            内部链接 · 第 {pageNumber || '?'} 页
          </div>
          <div style={{ maxHeight: 132, overflowY: 'auto', overflowWrap: 'anywhere' }}>
            {loading ? '正在读取目标页摘要…' : (summaryError ? `摘要读取失败：${summaryError}` : (summary || '目标页没有可抽取的文本。'))}
          </div>
        </>
      ) : (
        <>
          <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 3 }}>外部链接</div>
          <div title={uri} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 6 }}>{uri}</div>
          <button
            type="button"
            data-paper-reader-action="link-summary"
            disabled={working}
            onClick={submit}
            style={{ ...selectionButton, fontSize: 11.5, padding: '2px 8px', opacity: working ? 0.58 : 1 }}
          >总结链接</button>
        </>
      )}
      <button
        type="button"
        aria-label="关闭链接预览"
        title="关闭"
        onMouseDown={(event) => event.stopPropagation()}
        onClick={onClose}
        style={{ position: 'absolute', top: 4, right: 5, border: 0, background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: 13, lineHeight: '16px', padding: 2 }}
      >×</button>
    </div>
  )
}

/**
 * Wraps EmbedPDF's native link anchor without replacing activation. Internal
 * goto links preview the target page; HTTP(S) URI cards can delegate a
 * link_summary request to the current Agent.
 */
export function SmartPdfLink({ sessionId, paper, link, native, onSubmitAction, onNotice }) {
  const linkCapability = useLink()
  const pageList = usePageList()
  const [card, setCard] = useState(null) // {left, top, rect}
  const hideTimer = useRef(null)
  let resolution = null
  try { resolution = linkCapability.resolve(link.target) } catch {}
  let pageNumber = null
  if (resolution?.kind === 'destination') {
    try {
      const targetKey = JSON.stringify(resolution.destination.page)
      const index = pageList.findIndex(page => JSON.stringify(page.ref) === targetKey)
      if (index >= 0) pageNumber = index + 1
    } catch {}
  }
  const cancelHide = () => { if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null } }
  const scheduleHide = () => {
    cancelHide()
    hideTimer.current = setTimeout(() => { hideTimer.current = null; setCard(null) }, 320)
  }
  const showFrom = (element) => {
    cancelHide()
    const root = element?.closest?.('[data-paper-reader-root]') || document.querySelector('[data-paper-reader-root]')
    if (!root || !element) return
    const rr = root.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    const width = Math.min(280, Math.max(180, rr.width - 16))
    const left = Math.max(8, Math.min(rect.left - rr.left, rr.width - width - 8))
    let top = rect.bottom - rr.top + 4
    const estimated = 170
    if (top + estimated > rr.height - 8) top = Math.max(8, rect.top - rr.top - estimated - 4)
    setCard({ left, top, width, root, rect: { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right } })
  }
  useEffect(() => () => cancelHide(), [])
  if (!resolution || !(resolution.kind === 'destination' || (resolution.kind === 'uri' && /^https?:\/\//i.test(resolution.uri)))) {
    return native
  }
  const original = native?.props || {}
  const wrapped = React.cloneElement(native, {
    onPointerEnter: (event) => { original.onPointerEnter?.(event); showFrom(event.currentTarget) },
    onPointerLeave: (event) => { original.onPointerLeave?.(event); scheduleHide() },
    onFocus: (event) => { original.onFocus?.(event); showFrom(event.currentTarget) },
    onBlur: (event) => { original.onBlur?.(event); scheduleHide() },
  })
  const root = card?.root || null
  const floating = card && root ? createPortal(
    <div
      data-paper-reader-link-layer=""
      onMouseEnter={cancelHide}
      onMouseLeave={scheduleHide}
      style={{ position: 'absolute', left: card.left, top: card.top, width: card.width, zIndex: 95 }}
    >
      <SmartLinkCard
        sessionId={sessionId}
        paper={paper}
        resolution={resolution}
        pageNumber={pageNumber}
        rect={card.rect}
        onClose={() => { cancelHide(); setCard(null) }}
        onSubmitAction={onSubmitAction}
        onNotice={onNotice}
      />
    </div>,
    root,
  ) : null
  return <>{wrapped}{floating}</>
}

const TYPE_LABELS = {
  highlight: '高亮',
  underline: '下划线',
  strikeout: '删除线',
  squiggly: '波浪线',
  text: '便签',
  note: '便签',
  freetext: '文本框',
  'free-text': '文本框',
  ink: '手写',
  square: '矩形',
  circle: '圆形',
  line: '线条',
  stamp: '图章',
}

function annotationId(annotation) {
  if (typeof annotation?.nm === 'string' && annotation.nm) return annotation.nm
  try { return JSON.stringify(annotation?.ref) } catch { return '' }
}

function annotationPage(annotation, pageList) {
  try {
    const key = JSON.stringify(annotation?.page)
    const index = pageList.findIndex(page => JSON.stringify(page.ref) === key)
    return index >= 0 ? index + 1 : null
  } catch {
    return null
  }
}

const managerPanel: React.CSSProperties = {
  margin: '4px 8px', maxHeight: 230, overflowY: 'auto', flexShrink: 0,
  border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)', boxShadow: '0 8px 24px rgba(0,0,0,.28)',
  boxSizing: 'border-box', minWidth: 0, padding: '5px 5px 6px', pointerEvents: 'auto',
}

const tinyButton: React.CSSProperties = {
  font: 'inherit', fontSize: 11, lineHeight: '17px', padding: '1px 6px', borderRadius: 5,
  border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap',
}

async function dismissQuotes(sessionId, paper, quotes) {
  if (!Array.isArray(quotes) || quotes.length === 0) return
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await postJson('/highlights/ack', { sessionId, paper, quotes, status: 'dismissed' })
      return
    } catch (error) {
      lastError = error
      await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)))
    }
  }
  throw lastError
}

/**
 * Live list of annotations with per-item delete and confirmed clear-all.
 * A local removedKeys set hides stale snapshots from `useAnnotationList`.
 */
export function AnnotationManager({ sessionId, paper, onError, onNotice }) {
  const annotation = useAnnotation()
  const list = useAnnotationList()
  const pageList = usePageList()
  const [removed, setRemoved] = useState(() => new Set())
  const [confirmClear, setConfirmClear] = useState(false)
  const [working, setWorking] = useState(false)
  const errorRef = useRef(onError)
  errorRef.current = onError
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  const visible = (Array.isArray(list) ? list : []).filter(item => {
    if (!item || item.subtype === 'link' || item.subtype === 'popup') return false
    const id = annotationId(item)
    return !id || !removed.has(id)
  })
  const markRemoved = (ids) => {
    setRemoved(current => {
      const next = new Set(current)
      for (const id of ids) if (id) next.add(id)
      return next
    })
  }
  const removeOne = async (item) => {
    if (working) return
    setWorking(true)
    const id = annotationId(item)
    const contents = annotationContents(item)
    let deleted = false
    try {
      try {
        await annotation.delete(item.ref)
        deleted = true
        markRemoved([id])
      } catch (error) {
        errorRef.current?.(`删除批注失败：${errorText(error, '无法删除这条批注')}`)
        return
      }
      if (!deleted) return
      try {
        await dismissQuotes(sessionId, paper, contents ? [contents] : [])
      } catch (error) {
        errorRef.current?.(`批注已从页面删除，但同步 AI 高亮队列失败：${errorText(error)}`)
      }
    } finally {
      setWorking(false)
    }
  }
  const clearAll = async () => {
    if (working) return
    setWorking(true)
    const snapshot = visible.slice()
    const quotes = []
    const failed = []
    const removedIds = []
    try {
      for (const item of snapshot) {
        try {
          await annotation.delete(item.ref)
          removedIds.push(annotationId(item))
          const contents = annotationContents(item)
          if (contents) quotes.push(contents)
        } catch (error) {
          failed.push(errorText(error, '删除失败'))
        }
      }
      if (removedIds.length) markRemoved(removedIds)
      try {
        await dismissQuotes(sessionId, paper, quotes)
      } catch (error) {
        errorRef.current?.(`部分批注已从页面删除，但同步 AI 高亮队列失败：${errorText(error)}`)
      }
      if (failed.length) {
        errorRef.current?.(`清除全部批注未完全成功：${failed[0]}`)
      } else if (snapshot.length > 0) {
        noticeRef.current?.('已清除全部批注', 'success')
      }
    } finally {
      setConfirmClear(false)
      setWorking(false)
    }
  }
  return (
    <div data-paper-reader-panel="annotations" style={managerPanel}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '1px 3px 5px', minHeight: 23 }}>
        <span style={{ flex: 1, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>
          {visible.length ? '点击每条右侧“删除”可移除批注' : '暂无可管理的批注'}
        </span>
        {visible.length > 0 && (
          <button
            type="button"
            className="paper-reader-small-btn"
            data-paper-reader-action={confirmClear ? 'confirm-clear-all' : 'clear-all'}
            disabled={working}
            onClick={() => { if (confirmClear) void clearAll(); else setConfirmClear(true) }}
            style={{
              ...tinyButton, opacity: working ? 0.55 : 1,
              ...(confirmClear ? { border: '1px solid var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-bg-overlay)' } : {}),
            }}
          >{confirmClear ? '确认清除全部' : '清除全部'}</button>
        )}
        {confirmClear && !working && (
          <button type="button" className="paper-reader-small-btn" style={tinyButton} onClick={() => setConfirmClear(false)}>取消</button>
        )}
      </div>
      <div data-paper-reader-annotation-list="" style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {visible.map((item, index) => {
          const id = annotationId(item) || `annotation-${index}`
          const page = annotationPage(item, pageList)
          const type = TYPE_LABELS[item.subtype] || item.subtype || '批注'
          const contents = annotationContents(item).replace(/\s+/g, ' ').trim()
          const color = typeof item.color === 'string' ? item.color : ''
          return (
            <div key={id} data-paper-reader-annotation-row={id} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '3px 3px', borderRadius: 5, fontSize: 12, lineHeight: '19px' }}>
              <span aria-hidden="true" style={{ width: 12, height: 12, flexShrink: 0, borderRadius: 3, border: '1px solid var(--dsw-alias-border-l1)', background: color || 'var(--dsw-alias-label-secondary)' }} />
              <span style={{ flexShrink: 0, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' }}>{page ? `p.${page}` : 'p.?'}</span>
              <span style={{ flexShrink: 0, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>{type}</span>
              <span title={contents} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{contents || '（无摘录）'}</span>
              <button type="button" className="paper-reader-small-btn" data-paper-reader-action="delete-annotation" title="删除这条批注" disabled={working} style={{ ...tinyButton, opacity: working ? 0.55 : 1 }} onClick={() => void removeOne(item)}>删除</button>
            </div>
          )
        })}
      </div>
    </div>
  )
}
