import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PAPER_PAGE_SIZE, clampPaperPage, filterPapers, movePaperActive,
  paperPageCount, paperPageItems, turnPaperPage,
} from '../src/client/paper-picker.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const papers = [
  { key: 'Attention Is All You Need', title: 'Attention Is All You Need' },
  { key: 'dsh-0-4-compat-smoke', title: 'DSH 0.4 Compatibility Smoke Test', scannedSuspect: true },
  { key: 'mamba-notes', title: 'Mamba：线性状态空间模型', error: 'cache failed' },
  { key: 'resnet', title: 'Deep Residual Learning' },
]

test('paper search matches normalized title/key terms and ignores case and width', () => {
  const keys = list => list.map(paper => paper.key)
  assert.deepEqual(keys(filterPapers(papers, '')), keys(papers))
  assert.deepEqual(keys(filterPapers(papers, 'ATTENTION')), ['Attention Is All You Need'])
  assert.deepEqual(keys(filterPapers(papers, 'dsh compat')), ['dsh-0-4-compat-smoke'])
  assert.deepEqual(keys(filterPapers(papers, 'residual mamba')), [])
  assert.deepEqual(keys(filterPapers(papers, 'mamba 读取失败')), ['mamba-notes'])
  assert.deepEqual(keys(filterPapers(papers, '疑似 扫描')), ['dsh-0-4-compat-smoke'])
  assert.deepEqual(keys(filterPapers(papers, 'ＤＳＨ　０．４')), ['dsh-0-4-compat-smoke'])
  assert.deepEqual(keys(filterPapers(papers, 'not-there')), [])
  assert.deepEqual(filterPapers(null, 'x'), [])
})

test('paper pagination uses eight rows per page and clamps out-of-range pages', () => {
  const list = Array.from({ length: 19 }, (_, index) => ({ key: `paper-${index}` }))
  assert.equal(PAPER_PAGE_SIZE, 8)
  assert.equal(paperPageCount(0), 1)
  assert.equal(paperPageCount(8), 1)
  assert.equal(paperPageCount(9), 2)
  assert.equal(paperPageCount(19), 3)
  assert.equal(clampPaperPage(-5, 19), 0)
  assert.equal(clampPaperPage(99, 19), 2)
  assert.deepEqual(paperPageItems(list, 0).map(item => item.key), list.slice(0, 8).map(item => item.key))
  assert.deepEqual(paperPageItems(list, 1).map(item => item.key), list.slice(8, 16).map(item => item.key))
  assert.deepEqual(paperPageItems(list, 2).map(item => item.key), list.slice(16).map(item => item.key))
  assert.equal(paperPageItems(list, 99).length, 3)
  assert.equal(paperPageItems([], 0).length, 0)
  assert.equal(turnPaperPage(0, -1, 19), null)
  assert.equal(turnPaperPage(0, 1, 19), 1)
  assert.equal(turnPaperPage(2, 1, 19), null)
  assert.equal(turnPaperPage(1, -1, 19), 0)
})

test('keyboard navigation crosses page boundaries and PageUp/PageDown jump pages', () => {
  assert.deepEqual(movePaperActive(10, 'ArrowDown', 19, 1), { index: 11, page: 1 })
  assert.deepEqual(movePaperActive(7, 'ArrowDown', 19, 0), { index: 8, page: 1 })
  assert.deepEqual(movePaperActive(8, 'ArrowUp', 19, 1), { index: 7, page: 0 })
  assert.deepEqual(movePaperActive(10, 'Home', 19, 1), { index: 0, page: 0 })
  assert.deepEqual(movePaperActive(3, 'End', 19, 0), { index: 18, page: 2 })
  assert.deepEqual(movePaperActive(3, 'PageDown', 19, 0), { index: 8, page: 1 })
  assert.deepEqual(movePaperActive(10, 'PageDown', 19, 1), { index: 16, page: 2 })
  assert.deepEqual(movePaperActive(18, 'PageDown', 19, 2), { index: 18, page: 2 })
  assert.deepEqual(movePaperActive(18, 'PageUp', 19, 2), { index: 8, page: 1 })
  assert.deepEqual(movePaperActive(3, 'PageUp', 19, 0), { index: 3, page: 0 })
  assert.deepEqual(movePaperActive(0, 'ArrowDown', 0, 0), { index: -1, page: 0 })
})

test('toolbar integrates the searchable paginated picker outside scrolling rows', async () => {
  const source = await readFile(path.join(root, 'src/client/components.tsx'), 'utf8')
  const start = source.indexOf('function usePaperPicker')
  const end = source.indexOf('export function Toolbar')
  const picker = source.slice(start, end)
  assert.ok(start > 0 && end > start)
  assert.match(picker, /data-paper-reader-paper-search=""/)
  assert.match(picker, /placeholder=\{`键入标题或 key 搜索/)
  assert.match(picker, /onChange=\{event => \{ setQuery\(event\.target\.value\); setPage\(0\); setActiveIndex\(0\) \}\}/)
  assert.match(picker, /onWheel=\{onPopupWheel\}/)
  assert.match(picker, /movePaperActive\(activeIndex, event\.key, total, safePage\)/)
  assert.match(picker, /data-paper-reader-paper-option=\{paper\.key\}/)
  assert.match(picker, /data-paper-reader-paper-pagination=""/)
  assert.match(picker, /data-paper-reader-action="paper-page-prev"/)
  assert.match(picker, /data-paper-reader-action="paper-page-next"/)
  assert.match(picker, /第 \{safePage \+ 1\} \/ \{pageCount\} 页 · \{total\} 篇/)
  assert.match(picker, /role="combobox"[\s\S]*?aria-expanded=\{open\}/)
  assert.match(picker, /setPage\(Math\.floor\(initialIndex \/ PAPER_PAGE_SIZE\)\)/)

  const toolbar = source.slice(end, source.indexOf('function clampHeight'))
  const row1End = toolbar.indexOf('data-paper-reader-row="2"')
  const row1 = toolbar.slice(toolbar.indexOf('data-paper-reader-row="1"'), row1End)
  assert.ok(!row1.includes('<select'))
  assert.match(row1, /\{paperPicker\.trigger\}/)
  assert.ok(toolbar.includes('{paperPicker.popup}'))
  assert.ok(toolbar.indexOf('{paperPicker.popup}') > toolbar.indexOf('data-paper-reader-row="2"'))
})
