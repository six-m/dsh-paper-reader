/** Right-pane controls that do not depend on EmbedPDF capabilities. */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useInteraction, useInteractionState } from '@embedpdf/react/interaction'
import { Markdown } from './markdown.tsx'
import {
  PAPER_PAGE_SIZE, clampPaperPage, filterPapers, movePaperActive,
  paperPageCount, paperPageItems, turnPaperPage,
} from './paper-picker.js'

export const NOTE_HEIGHT_KEY = 'paper-reader:note-panel-height:v1'

const BTN: React.CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  fontWeight: 500,
  lineHeight: '18px',
  padding: '3px 7px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'inherit',
  whiteSpace: 'nowrap',
  boxSizing: 'border-box',
  cursor: 'pointer',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontFamily: 'inherit',
  appearance: 'none',
  margin: 0,
}

/**
 * Default look is BTN. Active state replaces the complete border shorthand
 * and background — never only borderColor, which caused currentColor fallback.
 */
export function buttonStyle(active = false, extra: React.CSSProperties = {}): React.CSSProperties {
  return {
    ...BTN,
    ...(active ? {
      border: '1px solid var(--dsw-alias-brand-primary)',
      background: 'var(--dsw-alias-bg-layer-2)',
    } : {}),
    ...extra,
  }
}

const TOOLBAR_CSS = `
[data-paper-reader-toolbar] { container-type: inline-size; }
[data-paper-reader-row] { scrollbar-width: thin; scrollbar-color: var(--dsw-alias-border-l2) transparent; }
[data-paper-reader-row]::-webkit-scrollbar { height: 4px; }
[data-paper-reader-row]::-webkit-scrollbar-track { background: transparent; }
[data-paper-reader-row]::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l2); border-radius: 999px; }
/* DSH's right dock can shrink to 300px. Preserve the fixed two rows and full
   labels: tighten spacing at narrow widths and keep any remaining overflow
   horizontally reachable with a thin, subdued scrollbar instead of clipping. */
@container (max-width: 379px) {
  [data-paper-reader-toolbar] button { padding-left: 3px !important; padding-right: 3px !important; }
  [data-paper-reader-toolbar] select { padding-left: 3px !important; padding-right: 3px !important; }
  [data-paper-reader-row] { gap: 2px !important; }
}
[data-paper-reader-toolbar] button:focus,
[data-paper-reader-toolbar] select:focus { outline: none !important; }
[data-paper-reader-toolbar][data-keyboard-nav="true"] button:focus-visible,
[data-paper-reader-toolbar][data-keyboard-nav="true"] select:focus-visible {
  outline: 1px dashed var(--dsw-alias-border-l2) !important;
  outline-offset: 2px;
}
[data-paper-reader-toolbar] option {
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
}
[data-paper-reader-paper-picker] input::placeholder { color: var(--dsw-alias-label-secondary); opacity: .72; }
[data-paper-reader-paper-picker] input:focus { border-color: var(--dsw-alias-brand-primary) !important; outline: none; }
.paper-reader-paper-option[data-active="true"] { background: var(--dsw-alias-bg-layer-2) !important; }
.paper-reader-paper-option:hover { background: var(--dsw-alias-bg-layer-2) !important; }
.paper-reader-paper-option:focus-visible { outline: 1px dashed var(--dsw-alias-border-l2); outline-offset: -2px; }
.paper-reader-note-row { font: inherit; color: inherit; }
.paper-reader-note-row:hover { background: var(--dsw-alias-bg-layer-2) !important; }
.paper-reader-note-row:focus-visible, .paper-reader-outline-row:focus-visible, .paper-reader-small-btn:focus-visible {
  outline: 1px dashed var(--dsw-alias-border-l2); outline-offset: -1px;
}
.paper-reader-outline-row:hover { background: var(--dsw-alias-bg-layer-2) !important; }
.paper-reader-note-pill:hover { background: var(--dsw-alias-label-secondary); }
[data-paper-reader-note-resizer]:focus-visible { outline: 1px dashed var(--dsw-alias-border-l2); outline-offset: -3px; border-radius: 6px; }
`

const Separator = () => (
  <span aria-hidden="true" style={{ opacity: 0.38, userSelect: 'none', flexShrink: 0, lineHeight: '18px' }}>│</span>
)

/**
 * Controlled searchable paper picker used in toolbar row 1. The trigger is a
 * compact combobox in the title-bar flow; its popup is an absolute child of
 * the toolbar (sibling of both scrolling rows), so it is never clipped by the
 * rows' horizontal overflow and can float above the PDF viewer.
 */
function usePaperPicker({ papers, selectedKey, onSelectPaper }) {
  const pickerId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const listboxId = `paper-picker-list-${pickerId}`
  const optionId = index => `paper-picker-option-${pickerId}-${index}`
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [position, setPosition] = useState({ top: 0, left: 8, width: 360 })
  const triggerRef = useRef(null)
  const popupRef = useRef(null)
  const inputRef = useRef(null)
  const optionRefs = useRef(new Map())
  const wheelRef = useRef({ delta: 0, last: 0, direction: 0 })

  const filtered = React.useMemo(() => filterPapers(papers, query), [papers, query])
  const total = filtered.length
  const pageCount = paperPageCount(total)
  const safePage = clampPaperPage(page, total)
  const pageItems = paperPageItems(filtered, safePage)
  const selectedPaper = (papers || []).find(paper => paper.key === selectedKey)
  const paperLabel = paper => paper.error
    ? `${paper.key}（读取失败）`
    : `${paper.title || paper.key}${paper.scannedSuspect ? ' · 疑似扫描' : ''}`
  const selectedLabel = selectedPaper ? paperLabel(selectedPaper) : (papers.length ? '选择论文…' : '还没有论文')

  const placePopup = useCallback(() => {
    const trigger = triggerRef.current
    const toolbar = trigger?.closest('[data-paper-reader-toolbar]')
    if (!trigger || !toolbar) return
    const triggerRect = trigger.getBoundingClientRect()
    const toolbarRect = toolbar.getBoundingClientRect()
    const width = Math.max(200, Math.min(440, Math.floor(toolbarRect.width - 16)))
    const maxLeft = Math.max(8, toolbarRect.width - width - 8)
    const left = Math.max(8, Math.min(triggerRect.left - toolbarRect.left, maxLeft))
    setPosition(current => {
      const next = { top: Math.max(0, Math.round(toolbarRect.bottom - toolbarRect.top + 2)), left: Math.round(left), width: Math.round(width) }
      return current.top === next.top && current.left === next.left && current.width === next.width ? current : next
    })
  }, [])

  const closePicker = useCallback((restoreFocus = false) => {
    wheelRef.current = { delta: 0, last: 0, direction: 0 }
    setOpen(false)
    if (restoreFocus) window.requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  const openPicker = useCallback((seed = '') => {
    const selected = (papers || []).findIndex(paper => paper.key === selectedKey)
    const initialIndex = seed ? 0 : (selected >= 0 ? selected : 0)
    setQuery(seed)
    // Reopening on a paper from a later page should reveal the page holding
    // the current selection, not an unhighlighted first page.
    setPage(Math.floor(initialIndex / PAPER_PAGE_SIZE))
    setActiveIndex(initialIndex)
    setOpen(true)
  }, [papers, selectedKey])

  // Keep the floating list below both toolbar rows and within the right dock.
  React.useLayoutEffect(() => {
    if (!open) return undefined
    placePopup()
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    const toolbar = triggerRef.current?.closest('[data-paper-reader-toolbar]')
    const observer = typeof ResizeObserver !== 'undefined' && toolbar ? new ResizeObserver(placePopup) : null
    if (toolbar && observer) observer.observe(toolbar)
    window.addEventListener('resize', placePopup)
    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', placePopup)
    }
  }, [open, placePopup])

  // Click/focus outside closes the popup. Pointerdown keeps trigger clicks
  // working (they are inside triggerRef); focusin closes when Tab exits.
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = event => {
      if (triggerRef.current?.contains(event.target) || popupRef.current?.contains(event.target)) return
      closePicker(false)
    }
    const onFocusIn = event => {
      if (triggerRef.current?.contains(event.target) || popupRef.current?.contains(event.target)) return
      closePicker(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [open, closePicker])

  // A background refresh can shorten the result set while the list is open.
  useEffect(() => {
    if (!open) return
    const nextPage = clampPaperPage(page, total)
    if (nextPage !== page) setPage(nextPage)
    if (total === 0) {
      if (activeIndex !== -1) setActiveIndex(-1)
    } else if (activeIndex < 0 || activeIndex >= total) {
      setActiveIndex(nextPage * PAPER_PAGE_SIZE)
    }
  }, [open, total, page, activeIndex])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    optionRefs.current.get(activeIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex, safePage])

  const choose = paper => {
    if (!paper) return
    onSelectPaper(paper.key)
    closePicker(true)
  }

  const goToPage = target => {
    if (target === null || target === undefined || target === safePage) return
    setPage(target)
    setActiveIndex(target * PAPER_PAGE_SIZE)
    wheelRef.current = { delta: 0, last: 0, direction: 0 }
  }

  const onSearchKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closePicker(true)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      choose(filtered[activeIndex])
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = movePaperActive(activeIndex, event.key, total, safePage)
    setActiveIndex(next.index)
    setPage(next.page)
  }

  const onTriggerKeyDown = event => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      openPicker('')
      return
    }
    if (!open && event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      openPicker(event.key)
    }
  }

  // One wheel/trackpad gesture turns one page. Accumulating small deltas keeps
  // high-resolution trackpads from skipping several pages at once.
  const onPopupWheel = event => {
    if (total <= PAPER_PAGE_SIZE) return
    const unit = event.deltaMode === 1 ? 32 : (event.deltaMode === 2 ? PAPER_PAGE_SIZE * 32 : 1)
    const delta = event.deltaY * unit
    if (!delta) return
    const direction = Math.sign(delta)
    const wheel = wheelRef.current
    if (direction !== wheel.direction) {
      wheel.delta = 0
      wheel.direction = direction
    }
    wheel.delta += delta
    const now = Date.now()
    if (Math.abs(wheel.delta) < 40 || now - wheel.last < 180) return
    wheel.delta = 0
    wheel.last = now
    goToPage(turnPaperPage(safePage, direction, total))
  }

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      data-paper-reader-action="paper-select"
      role="combobox"
      aria-label="选择论文"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open ? listboxId : undefined}
      title="选择论文：点击后可键入标题或 key 搜索，使用滚轮、上下键或翻页按钮浏览"
      disabled={papers.length === 0}
      style={buttonStyle(open, {
        flex: '1 1 120px', minWidth: 0, width: 0, justifyContent: 'space-between',
        gap: 6, padding: '2px 6px', textAlign: 'left', cursor: papers.length ? 'pointer' : 'default',
      })}
      onClick={() => { if (open) closePicker(false); else openPicker('') }}
      onKeyDown={onTriggerKeyDown}
    >
      <span data-paper-reader-selected-title="" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selectedLabel}</span>
      <span aria-hidden="true" style={{ flex: 'none', fontSize: 10, opacity: 0.72 }}>{open ? '▴' : '▾'}</span>
    </button>
  )

  const popup = open ? (
    <div
      ref={popupRef}
      data-paper-reader-paper-picker=""
      onWheel={onPopupWheel}
      style={{
        position: 'absolute', top: position.top, left: position.left, width: position.width, zIndex: 90,
        display: 'flex', flexDirection: 'column', gap: 0, padding: 6, boxSizing: 'border-box',
        borderRadius: 10, border: '1px solid var(--dsw-alias-border-l2)',
        // bg-overlay can be a translucent light scrim in dark DSH themes; the
        // solid raised surface keeps white text legible in both themes.
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 10px 30px rgba(0,0,0,.34)', fontSize: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 5 }}>
        <span aria-hidden="true" style={{ flex: 'none', width: 18, textAlign: 'center', opacity: 0.62, fontSize: 13 }}>⌕</span>
        <input
          ref={inputRef}
          data-paper-reader-paper-search=""
          type="text"
          role="combobox"
          aria-label="搜索论文"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={total > 0 && activeIndex >= 0 ? optionId(activeIndex) : undefined}
          value={query}
          onChange={event => { setQuery(event.target.value); setPage(0); setActiveIndex(0) }}
          onKeyDown={onSearchKeyDown}
          placeholder={`键入标题或 key 搜索（共 ${papers.length} 篇）…`}
          autoComplete="off"
          spellCheck={false}
          style={{
            flex: '1 1 auto', minWidth: 0, height: 28, boxSizing: 'border-box', padding: '3px 8px',
            borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
            font: 'inherit', fontSize: 12,
          }}
        />
        {query ? (
          <button
            type="button"
            data-paper-reader-action="paper-search-clear"
            title="清空搜索"
            aria-label="清空搜索"
            style={buttonStyle(false, { padding: '2px 6px', fontSize: 11 })}
            onClick={() => { setQuery(''); setPage(0); setActiveIndex(0); inputRef.current?.focus() }}
          >清空</button>
        ) : null}
      </div>
      <div
        id={listboxId}
        role="listbox"
        aria-label="论文列表"
        style={{ display: 'flex', flexDirection: 'column', gap: 1, minHeight: total ? undefined : 58 }}
      >
        {total === 0 ? (
          <div role="status" data-paper-reader-paper-empty="" style={{ padding: '10px 8px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.6 }}>
            没有匹配的论文<br /><span style={{ opacity: 0.74 }}>换个关键词，或清空搜索查看全部 {papers.length} 篇</span>
          </div>
        ) : pageItems.map((paper, offset) => {
          const index = safePage * PAPER_PAGE_SIZE + offset
          const active = index === activeIndex
          const selected = paper.key === selectedKey
          const label = paperLabel(paper)
          return (
            <button
              key={paper.key}
              ref={node => { if (node) optionRefs.current.set(index, node); else optionRefs.current.delete(index) }}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={selected}
              tabIndex={-1}
              data-paper-reader-paper-option={paper.key}
              data-active={active ? 'true' : 'false'}
              className="paper-reader-paper-option"
              title={label}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={event => event.preventDefault()}
              onClick={() => choose(paper)}
              style={{
                ...BTN, width: '100%', justifyContent: 'space-between', gap: 8, padding: '5px 8px',
                border: '1px solid transparent', background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                borderRadius: 5, fontWeight: selected ? 650 : 450, textAlign: 'left', minHeight: 30,
              }}
            >
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
              {selected ? <span aria-hidden="true" style={{ flex: 'none', color: 'var(--dsw-alias-brand-primary)', fontSize: 11 }}>✓</span> : null}
            </button>
          )
        })}
      </div>
      <div
        data-paper-reader-paper-pagination=""
        style={{
          display: 'flex', alignItems: 'center', gap: 4, marginTop: 6, paddingTop: 6,
          borderTop: '1px solid var(--dsw-alias-border-l1)',
        }}
      >
        <button
          type="button"
          data-paper-reader-action="paper-page-prev"
          title="上一页（PageUp，或向上滚动）"
          aria-label="上一页论文"
          disabled={safePage <= 0}
          onMouseDown={event => event.preventDefault()}
          onClick={() => goToPage(turnPaperPage(safePage, -1, total))}
          style={buttonStyle(false, { padding: '2px 6px', fontSize: 11, opacity: safePage > 0 ? 1 : 0.38, cursor: safePage > 0 ? 'pointer' : 'default' })}
        >▲ 上一页</button>
        <span
          data-paper-reader-page-status=""
          aria-live="polite"
          style={{ flex: '1 1 auto', minWidth: 0, textAlign: 'center', fontSize: 11, opacity: 0.78, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
        >第 {safePage + 1} / {pageCount} 页 · {total} 篇</span>
        <button
          type="button"
          data-paper-reader-action="paper-page-next"
          title="下一页（PageDown，或向下滚动）"
          aria-label="下一页论文"
          disabled={safePage >= pageCount - 1}
          onMouseDown={event => event.preventDefault()}
          onClick={() => goToPage(turnPaperPage(safePage, 1, total))}
          style={buttonStyle(false, { padding: '2px 6px', fontSize: 11, opacity: safePage < pageCount - 1 ? 1 : 0.38, cursor: safePage < pageCount - 1 ? 'pointer' : 'default' })}
        >下一页 ▼</button>
      </div>
    </div>
  ) : null

  return { trigger, popup }
}

/**
 * Fixed two-row toolbar. Every label is constant through open/close/busy and
 * only genuinely active controls get the brand border.
 */
export function Toolbar({
  papers, selectedKey, onSelectPaper, onRefresh, refreshing,
  darkPages, onToggleDark, panel, onTogglePanel, onAction, busyAction,
  outline, outlinePending = false, overviewBlocked = false, overviewPending = false,
  notesReady = true, onToolError,
}) {
  const { activeToolId } = useInteractionState()
  const interaction = useInteraction()
  const [keyboardNav, setKeyboardNav] = useState(false)
  const paperPicker = usePaperPicker({ papers, selectedKey, onSelectPaper })

  useEffect(() => {
    const onKeyDown = (event) => { if (event.key === 'Tab') setKeyboardNav(true) }
    const onPointerDown = () => setKeyboardNav(false)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [])

  const activateTool = (id) => {
    try {
      interaction.activateTool(id)
    } catch (error) {
      onToolError?.(error)
    }
  }
  const busy = busyAction !== null && busyAction !== undefined
  const outlineUnavailable = Boolean(outline) || outlinePending
  const overviewUnavailable = overviewBlocked || overviewPending || !notesReady
  const actionStyle = (action, blocked = false) => buttonStyle(false, {
    opacity: blocked ? 0.48 : (busy ? 0.55 : 1),
    cursor: blocked || busy ? 'default' : 'pointer',
  })

  return (
    <>
      <style>{TOOLBAR_CSS}</style>
      <div
        data-paper-reader-toolbar=""
        data-keyboard-nav={keyboardNav ? 'true' : 'false'}
        style={{
          display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0,
          padding: '6px 8px 2px', boxSizing: 'border-box', minWidth: 0, position: 'relative', zIndex: 20,
          containerType: 'inline-size',
        }}
      >
        <div data-paper-reader-row="1" style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap', minWidth: 0, overflowX: 'auto', overflowY: 'hidden', padding: '2px 3px', margin: '-2px -3px', scrollbarWidth: 'thin', scrollbarColor: 'var(--dsw-alias-border-l2) transparent' }}>
          {paperPicker.trigger}
          <button
            type="button" data-paper-reader-action="refresh" title="刷新论文列表与当前 PDF"
            style={buttonStyle(false, { opacity: refreshing ? 0.58 : 1 })}
            disabled={refreshing}
            onClick={onRefresh}
          >刷新</button>
          <button
            type="button" data-paper-reader-action="dark" title={darkPages ? '当前为暗色纸张（点击暂时切回白纸）' : '当前为白纸（点击切到暗色）'}
            aria-pressed={darkPages}
            style={buttonStyle(Boolean(darkPages))}
            onClick={onToggleDark}
          >暗色</button>
          <Separator />
          <button
            type="button" data-paper-reader-action="select" title="选择工具：拖选原文以解释、翻译、追问或标记"
            aria-pressed={activeToolId === 'pointer'}
            style={buttonStyle(activeToolId === 'pointer')}
            onClick={() => activateTool('pointer')}
          >选择</button>
          <button
            type="button" data-paper-reader-action="note" title="便签工具：在 PDF 页面上点击放置便签"
            aria-pressed={activeToolId === 'note'}
            style={buttonStyle(activeToolId === 'note')}
            onClick={() => activateTool('note')}
          >便签</button>
        </div>

        <div data-paper-reader-row="2" style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap', minWidth: 0, overflowX: 'auto', overflowY: 'hidden', padding: '2px 3px', margin: '-2px -3px', scrollbarWidth: 'thin', scrollbarColor: 'var(--dsw-alias-border-l2) transparent' }}>
          <button
            type="button" data-paper-reader-action="outline"
            title={outline
              ? '当前论文已有 AI 大纲；请打开“AI大纲”并点击“删除”后才能重新生成'
              : (outlinePending ? '正在生成 AI 大纲，请稍候…' : '让助手阅读论文并生成中文结构化大纲（每个大纲只生成一次）')}
            style={actionStyle('outline', outlineUnavailable)}
            disabled={busy || outlineUnavailable}
            onClick={() => onAction('outline')}
          >生成大纲</button>
          <button
            type="button" data-paper-reader-action="ai-outline" title={outline ? '查看助手生成的 AI 大纲；点击条目跳页' : '还没有 AI 大纲，请先生成大纲'}
            aria-pressed={Boolean(outline) && panel === 'outline'}
            style={buttonStyle(Boolean(outline) && panel === 'outline', { opacity: outline ? 1 : 0.48, cursor: outline ? 'pointer' : 'default' })}
            disabled={!outline}
            onClick={() => onTogglePanel('outline')}
          >AI大纲</button>
          <Separator />
          <button
            type="button" data-paper-reader-action="overview"
            title={overviewBlocked
              ? '当前论文已存在《速读》笔记，不能再次生成；如需重做，请直接在文件管理器中删除 notes 目录下的速读.md'
              : (overviewPending
                ? '速读正在生成，请稍候…'
                : (!notesReady ? '正在检查当前论文是否已有《速读》…' : '生成速读：让助手通读论文，把完整速读概览写入当前论文的《速读.md》'))}
            style={actionStyle('overview', overviewUnavailable)}
            disabled={busy || overviewUnavailable}
            onClick={() => onAction('overview')}
          >生成速读</button>
          <Separator />
          <button
            type="button" data-paper-reader-action="auto-highlight" title="让助手挑选值得关注的原文原句；右栏会自动创建彩色高亮"
            style={actionStyle('auto_highlight')}
            disabled={busy}
            onClick={() => onAction('auto_highlight')}
          >AI高亮</button>
          <button
            type="button" data-paper-reader-action="annotations" title="查看、删除本论文的批注"
            aria-pressed={panel === 'annotations'}
            style={buttonStyle(panel === 'annotations')}
            onClick={() => onTogglePanel('annotations')}
          >批注管理</button>
          <Separator />
          <button
            type="button" data-paper-reader-action="common-notes" title="全部跨论文公共笔记"
            aria-pressed={panel === 'commonNotes'}
            style={buttonStyle(panel === 'commonNotes')}
            onClick={() => onTogglePanel('commonNotes')}
          >公共笔记</button>
          <button
            type="button" data-paper-reader-action="notes" title="当前论文的单篇笔记"
            aria-pressed={panel === 'notes'}
            style={buttonStyle(panel === 'notes')}
            onClick={() => onTogglePanel('notes')}
          >本文笔记</button>
        </div>
      </div>
      {paperPicker.popup}
    </>
  )
}

function clampHeight(value, bounds) {
  return Math.min(Math.max(Math.round(value), bounds.min), bounds.max)
}

/**
 * Bottom-handle resizable notes. Lists are content-sized (`autoHeight`); a
 * reading view uses the shared remembered height. Drag down = taller.
 */
export function ResizableNotePane({ kind, autoHeight, children }) {
  const paneRef = useRef(null)
  const dragRef = useRef(null)
  const heightRef = useRef(null)
  const [height, setHeight] = useState(null)
  const [dragging, setDragging] = useState(false)
  const [, setBoundsVersion] = useState(0)

  const getBounds = useCallback(() => {
    const pane = paneRef.current
    const root = pane?.closest('[data-paper-reader-root]') || document.querySelector('[data-paper-reader-root]')
    const measured = root?.getBoundingClientRect().height || 0
    const rootHeight = measured > 0 ? measured : window.innerHeight
    const max = Math.max(128, Math.floor(rootHeight - 240))
    const min = Math.min(128, max)
    const preferred = Math.min(window.innerHeight * 0.56, 560)
    return { min, max, defaultHeight: Math.min(Math.max(preferred, min), max), rootHeight }
  }, [])

  const applyHeight = useCallback((next: number | null, options: { persist?: boolean; remove?: boolean } = {}) => {
    let value = next === null || next === undefined ? null : clampHeight(next, getBounds())
    heightRef.current = value
    setHeight(value)
    try {
      if (options.remove) localStorage.removeItem(NOTE_HEIGHT_KEY)
      else if (options.persist && value !== null) localStorage.setItem(NOTE_HEIGHT_KEY, String(value))
    } catch {}
    return value
  }, [getBounds])

  // Lists are compact. Reading views load the shared remembered height, or
  // stay on the CSS default when none was saved.
  useEffect(() => {
    if (autoHeight) {
      applyHeight(null)
      return
    }
    let saved = null
    try { saved = localStorage.getItem(NOTE_HEIGHT_KEY) } catch {}
    const parsed = saved === null ? NaN : Number(saved)
    applyHeight(Number.isFinite(parsed) && parsed > 0 ? parsed : null)
  }, [autoHeight, applyHeight])

  const finishDrag = useCallback(() => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setDragging(false)
    if (drag.prevUserSelect === undefined) document.body.style.userSelect = ''
    else document.body.style.userSelect = drag.prevUserSelect
    if (drag.prevCursor === undefined) document.body.style.cursor = ''
    else document.body.style.cursor = drag.prevCursor
    try {
      if (paneRef.current?.releasePointerCapture && drag.pointerId !== undefined) {
        if (paneRef.current.hasPointerCapture?.(drag.pointerId)) paneRef.current.releasePointerCapture(drag.pointerId)
      }
    } catch {}
    if (heightRef.current !== null) {
      try { localStorage.setItem(NOTE_HEIGHT_KEY, String(heightRef.current)) } catch {}
    }
  }, [])

  // A window-level capture fallback releases drag state even when pointer
  // capture is lost during an outside/edge drag.
  useEffect(() => {
    if (!dragging) return undefined
    const onEnd = () => finishDrag()
    window.addEventListener('pointerup', onEnd, true)
    window.addEventListener('pointercancel', onEnd, true)
    window.addEventListener('mouseup', onEnd, true)
    window.addEventListener('blur', onEnd)
    return () => {
      window.removeEventListener('pointerup', onEnd, true)
      window.removeEventListener('pointercancel', onEnd, true)
      window.removeEventListener('mouseup', onEnd, true)
      window.removeEventListener('blur', onEnd)
    }
  }, [dragging, finishDrag])

  useEffect(() => () => {
    if (dragRef.current) {
      const prev = dragRef.current
      document.body.style.userSelect = prev.prevUserSelect || ''
      document.body.style.cursor = prev.prevCursor || ''
      dragRef.current = null
    }
  }, [])

  // Re-clamp an explicit remembered height whenever the right pane resizes.
  useEffect(() => {
    const recalc = () => {
      // Re-render even without an explicit height so CSS min(56vh,560px)
      // defaults pick up fresh root-height clamping after a resize.
      setBoundsVersion(value => value + 1)
      const current = heightRef.current
      if (current === null) return
      const next = clampHeight(current, getBounds())
      if (next !== current) {
        heightRef.current = next
        setHeight(next)
        try { localStorage.setItem(NOTE_HEIGHT_KEY, String(next)) } catch {}
      }
    }
    const root = paneRef.current?.closest('[data-paper-reader-root]') || document.querySelector('[data-paper-reader-root]')
    let observer = null
    if (root && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(recalc)
      observer.observe(root)
    }
    window.addEventListener('resize', recalc)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', recalc)
    }
  }, [getBounds])

  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const bounds = getBounds()
    const startHeight = heightRef.current ?? paneRef.current?.offsetHeight ?? bounds.defaultHeight
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight,
      prevUserSelect: document.body.style.userSelect,
      prevCursor: document.body.style.cursor,
    }
    setDragging(true)
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'ns-resize'
  }

  const onPointerMove = (event) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault?.()
    const next = drag.startHeight + (event.clientY - drag.startY)
    applyHeight(next)
  }

  const onPointerEnd = (event) => {
    if (!dragRef.current || (event?.pointerId !== undefined && dragRef.current.pointerId !== event.pointerId)) return
    finishDrag()
  }

  const onKeyDown = (event) => {
    const bounds = getBounds()
    if (event.key === 'Home') {
      event.preventDefault()
      applyHeight(null, { remove: true })
      return
    }
    const deltas = { ArrowDown: 16, ArrowUp: -16, PageDown: 64, PageUp: -64 }
    if (!(event.key in deltas)) return
    event.preventDefault()
    const current = heightRef.current ?? paneRef.current?.offsetHeight ?? bounds.defaultHeight
    applyHeight(clampHeight(current + deltas[event.key], bounds), { persist: true })
  }

  const onDoubleClick = (event) => {
    event.preventDefault()
    applyHeight(null, { remove: true })
  }

  const bounds = getBounds()
  const style: React.CSSProperties = {
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    margin: '4px 8px', borderRadius: 8,
    border: `1px solid ${dragging ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
    background: dragging
      ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1))'
      : 'var(--dsw-alias-bg-layer-1)',
    boxShadow: '0 8px 24px rgba(0,0,0,.28)',
    flexShrink: 0, minWidth: 0, boxSizing: 'border-box', pointerEvents: 'auto',
  }
  if (height !== null) {
    style.height = height
  } else if (autoHeight) {
    style.height = 'auto'
    style.maxHeight = bounds.defaultHeight
  } else {
    style.height = 'min(56vh, 560px)'
    style.maxHeight = bounds.max
  }
  const attr = kind === 'common' ? { 'data-paper-reader-common-notes': 'true' } : { 'data-paper-reader-notes': 'true' }

  return (
    <>
      <style>{TOOLBAR_CSS}</style>
      <div ref={paneRef} {...attr} data-paper-reader-note-dragging={dragging ? 'true' : 'false'} style={style}>
        <div data-paper-reader-note-scroll="" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '7px 9px 8px', boxSizing: 'border-box' }}>
          {children}
        </div>
        <div
          data-paper-reader-note-resizer=""
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整笔记区高度"
          aria-valuenow={height ?? Math.round(bounds.defaultHeight)}
          aria-valuemin={bounds.min}
          aria-valuemax={bounds.max}
          title="上下拖动调整笔记区高度，双击恢复默认"
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onLostPointerCapture={onPointerEnd}
          onKeyDown={onKeyDown}
          onDoubleClick={onDoubleClick}
          style={{
            height: 15, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
            cursor: 'ns-resize', touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none',
          }}
        >
          <span
            className="paper-reader-note-pill"
            style={{
              display: 'block', width: 38, height: 4, borderRadius: 999,
              background: dragging ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)',
            }}
          />
        </div>
      </div>
    </>
  )
}

const smallButton: React.CSSProperties = {
  font: 'inherit', fontSize: 11, lineHeight: '16px', padding: '1px 6px', borderRadius: 5,
  border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap',
}

export function NotesList({ notes, kind, onOpen, loading }) {
  if (!notes.length) {
    return (
      <div data-paper-reader-note-empty="" style={{ padding: '8px 4px', fontSize: 12.5, lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary)' }}>
        {loading ? '正在加载笔记…' : (kind === 'common'
          ? '还没有公共笔记。让助手做跨论文比较、综合或研究计划时，用公共笔记保存到这里。'
          : '还没有单篇笔记。可点击“速读”，或让助手把本篇论文的阅读成果整理成笔记。')}
      </div>
    )
  }
  return (
    <div data-paper-reader-note-list="" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {notes.map(note => (
        <button
          key={note.note}
          type="button"
          className="paper-reader-note-row"
          data-paper-reader-note={note.note}
          title={`${note.title} · ${note.note}`}
          onClick={() => onOpen(note)}
          style={{
            display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0,
            padding: '5px 6px', border: 0, borderRadius: 6, background: 'transparent',
            textAlign: 'left', cursor: 'pointer',
          }}
        >
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 500 }}>
            {note.title}
          </span>
          <span style={{ flexShrink: 0, whiteSpace: 'nowrap', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>
            {note.chars} 字
          </span>
          <span style={{ flexShrink: 0, whiteSpace: 'nowrap', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' }}>
            {String(note.updated || '').slice(0, 16)}
          </span>
        </button>
      ))}
    </div>
  )
}

const noteBody: React.CSSProperties = {
  borderTop: '1px solid var(--dsw-alias-border-l1)',
  padding: '9px 8px 4px',
  minWidth: 0,
  maxWidth: '100%',
  overflowX: 'auto',
  boxSizing: 'border-box',
}

export function NoteReadingView({ view, kind, onBack }) {
  const body = view.body ?? view.content ?? ''
  return (
    <div data-paper-reader-note-view={view.note} style={{ minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 5 }}>
        <button
          type="button"
          className="paper-reader-small-btn"
          data-paper-reader-action="back-to-notes"
          style={smallButton}
          onClick={onBack}
        >← 返回列表</button>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 650 }}>
          {view.title || view.note}
        </span>
        <span style={{ flexShrink: 0, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>
          {[...body].length} 字 · {String(view.updated || '').slice(0, 16)}
        </span>
      </div>
      <div data-paper-reader-note-body="" style={noteBody}>
        {body.trim() ? <Markdown source={body} /> : <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>（空笔记）</span>}
      </div>
    </div>
  )
}

const compactPanel: React.CSSProperties = {
  margin: '4px 8px', maxHeight: 230, overflow: 'hidden', flexShrink: 0,
  border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)', boxShadow: '0 8px 24px rgba(0,0,0,.28)',
  boxSizing: 'border-box', minWidth: 0, pointerEvents: 'auto', display: 'flex', flexDirection: 'column',
}

export function OutlinePanel({ outline, onJump, onDelete, deleting = false }) {
  return (
    <div data-paper-reader-panel="outline" style={compactPanel}>
      <div data-paper-reader-outline-header="" style={{
        display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0,
        padding: '5px 6px 4px 9px', borderBottom: '1px solid var(--dsw-alias-border-l1)',
      }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>
          AI 大纲 · 点击条目跳页
        </span>
        <button
          type="button"
          className="paper-reader-small-btn"
          data-paper-reader-action="delete-outline"
          title="删除 AI 大纲；删除后“生成大纲”才可再次点击"
          disabled={deleting}
          onClick={onDelete}
          style={{ ...smallButton, opacity: deleting ? 0.55 : 1 }}
        >{deleting ? '删除中…' : '删除'}</button>
      </div>
      <div data-paper-reader-outline-list="" role="list" style={{ display: 'flex', flexDirection: 'column', padding: '4px 4px 5px', overflowY: 'auto', minHeight: 0 }}>
        {outline.items.map((item, index) => (
          <div key={`${index}:${item.page}:${item.title}`} role="listitem" style={{ minWidth: 0 }}>
            <button
              type="button"
              className="paper-reader-outline-row"
              data-paper-reader-outline-item={index}
              data-page={item.page}
              title={`跳转到第 ${item.page} 页：${item.title}`}
              onClick={() => onJump(item.page)}
              style={{
                display: 'flex', alignItems: 'baseline', gap: 8, width: '100%', minWidth: 0,
                border: 0, borderRadius: 5, background: 'transparent', color: 'inherit', font: 'inherit',
                fontSize: 12.5, lineHeight: '22px', padding: `3px 7px 3px ${8 + Math.max(0, item.depth || 0) * 15}px`,
                textAlign: 'left', cursor: 'pointer',
              }}
            >
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>
              <span style={{ flexShrink: 0, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' }}>p.{item.page}</span>
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export function NoticeView({ notice }) {
  if (!notice) return null
  const error = notice.kind === 'error'
  return (
    <div
      data-paper-reader-notice=""
      role={error ? 'alert' : 'status'}
      aria-live={error ? 'assertive' : 'polite'}
      style={{
        position: 'absolute', left: 10, right: 10, bottom: 8, zIndex: 80,
        display: 'flex', justifyContent: 'center', pointerEvents: 'none',
      }}
    >
      <div style={{
        maxWidth: '100%', boxSizing: 'border-box', padding: '6px 10px', borderRadius: 8,
        fontSize: 12, lineHeight: 1.55, color: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-overlay)',
        border: `1px solid ${error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-border-l1)'}`,
        boxShadow: '0 5px 16px rgba(0,0,0,.24)', overflowWrap: 'anywhere', pointerEvents: 'auto',
      }}>
        {notice.text}
      </div>
    </div>
  )
}
