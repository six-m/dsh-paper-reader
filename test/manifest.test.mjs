import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('release version is 0.1.1 across manifest and lockfile', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.version, '0.1.1')
  assert.equal(lock.version, '0.1.1')
  assert.equal(lock.packages[''].version, '0.1.1')
  assert.equal(pkg.private, true)
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.files.includes('node_modules'), false)
})

test('DSH engine range admits 0.3.0-rc.5 and newer runtimes', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.5')
  assert.equal(lock.packages[''].engines.dsh, pkg.engines.dsh)
})

test('Paper Reading preset supplies every required plugin config', async () => {
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: paper-reader\b[\s\S]*?name: '@local\/dsh-paper-reader'/)
  assert.match(patch, /id: preset-paper-reading\b[\s\S]*?id: paper-reading\b[\s\S]*?name: 论文精读/)
  // DSH Desktop 0.3.0-rc.5 rejects the whole preset when this boolean is omitted.
  assert.match(patch, /id: tool-fs-search\b[\s\S]*?sampleOverCapGlobResults: false/)
  assert.match(patch, /id: tool-paper-reader\b[\s\S]*?name: '@local\/dsh-paper-reader\/paper-tools-v3'/)
  assert.match(patch, /id: tool-todo\b[\s\S]*?allowParallelInProgress: true/)
})

test('all right-pane panels float below the toolbar, above the PDF, without taking PDF layout space', async () => {
  const source = await readFile(path.join(root, 'src/client/index.tsx'), 'utf8')
  const start = source.indexOf('data-paper-reader-content=""')
  const pdf = source.indexOf('data-paper-reader-pdf-area=""')
  assert.ok(start > 0 && pdf > start)
  const layer = source.indexOf('data-paper-reader-panel-layer=""', pdf)
  assert.ok(layer > pdf, 'floating panel layer must be declared after the PDF area')
  const layerMarkup = source.slice(layer, source.indexOf('</div>', source.indexOf("panel === 'commonNotes'", layer)) + 6)
  assert.match(layerMarkup, /position: 'absolute'/)
  assert.match(layerMarkup, /zIndex: 70/)
  assert.match(layerMarkup, /pointerEvents: 'none'/)
  for (const marker of [
    "panel === 'outline'",
    "panel === 'annotations'",
    "panel === 'notes'",
    "panel === 'commonNotes'",
  ]) {
    const at = source.indexOf(marker, pdf)
    assert.ok(at > layer && at > pdf, `${marker} must be inside the absolutely positioned overlay layer`)
  }
  // Panels are outside the flex flow: the PDF remains the only in-flow child
  // of data-paper-reader-content and always occupies the whole area below
  // the toolbar. Opening/closing a panel therefore cannot resize/scroll it.
  assert.equal(source.indexOf('data-paper-reader-pdf-area=""', pdf + 1), -1)
  assert.equal((source.slice(start, pdf).match(/panel === '(?:outline|annotations|notes|commonNotes)'/g) || []).length, 0)
})

test('generation buttons are locked by existing artifacts and outline exposes an explicit delete', async () => {
  const toolbar = await readFile(path.join(root, 'src/client/components.tsx'), 'utf8')
  assert.match(toolbar, /disabled=\{busy \|\| outlineUnavailable\}/)
  assert.match(toolbar, /disabled=\{busy \|\| overviewUnavailable\}/)
  assert.match(toolbar, /Boolean\(outline\) \|\| outlinePending/)
  assert.match(toolbar, /overviewBlocked \|\| overviewPending \|\| !notesReady/)
  assert.match(toolbar, /data-paper-reader-action="delete-outline"/)
  assert.match(toolbar, />\{deleting \? '删除中…' : '删除'\}</)
  const index = await readFile(path.join(root, 'src/client/index.tsx'), 'utf8')
  assert.match(index, /deleteJson\('\/outline'/)
  assert.match(index, /notes\.some\(isOverviewEntry\)/)
  assert.match(index, /action === 'overview' \|\| action === 'outline'/)
})

test('toolbar labels and grouped row order match the reading workflow', async () => {
  const toolbar = await readFile(path.join(root, 'src/client/components.tsx'), 'utf8')
  const start = toolbar.indexOf('export function Toolbar')
  const end = toolbar.indexOf('function clampHeight')
  const body = toolbar.slice(start, end)
  const row1 = body.slice(body.indexOf('data-paper-reader-row="1"'), body.indexOf('data-paper-reader-row="2"'))
  const row2 = body.slice(body.indexOf('data-paper-reader-row="2"'))
  const read = html => [...html.matchAll(/<button\b([\s\S]*?)<\/button>/g)].map(match => {
    const action = /data-paper-reader-action="([^"]+)"/.exec(match[1])?.[1]
    return [action, match[1].slice(match[1].lastIndexOf('>') + 1).trim()]
  })
  assert.deepEqual(read(row1), [
    ['refresh', '刷新'], ['dark', '暗色'], ['select', '选择'], ['note', '便签'],
  ])
  assert.deepEqual(read(row2), [
    ['outline', '生成大纲'], ['ai-outline', 'AI大纲'], ['overview', '生成速读'],
    ['auto-highlight', 'AI高亮'], ['annotations', '批注管理'],
    ['common-notes', '公共笔记'], ['notes', '本文笔记'],
  ])
  assert.ok(!row1.includes('data-paper-reader-action="notes"'))
})

test('follow-up keeps the original compact action-strip width while its multiline textarea grows', async () => {
  const embed = await readFile(path.join(root, 'src/client/embed.tsx'), 'utf8')
  assert.match(embed, /import React, \{ useCallback, useEffect, useLayoutEffect, useRef, useState \}/)
  assert.match(embed, /export function SelectionActions\(\{ sessionId, paper, onSubmitAction, onNotice \}\)/)
  assert.match(embed, /<textarea[\s\S]*?data-paper-reader-ask-input=""[\s\S]*?rows=\{1\}/)
  assert.match(embed, /ref=\{menuRef\}[\s\S]*?data-paper-reader-selection-menu=""/)
  assert.match(embed, /if \(asking \|\| !hasSelection\) return/)
  assert.match(embed, /el\.getBoundingClientRect\(\)\.width/)
  assert.match(embed, /width: menuWidth \? `\$\{menuWidth\}px` : 'max-content'/)
  assert.match(embed, /maxWidth: 'min\(440px, 92vw\)'/)
  assert.ok(!embed.includes('toolbarWidth'))
  assert.match(embed, /flex: '0 0 100%', width: '100%'/)
  assert.match(embed, /el\.style\.height = 'auto'/)
  assert.match(embed, /el\.scrollHeight, 36\), MAX_ASK_HEIGHT/)
  assert.match(embed, /event\.key === 'Enter' && \(event\.ctrlKey \|\| event\.metaKey\)/)
  assert.match(embed, /Enter 换行，Ctrl\+Enter 发送/)
  const index = await readFile(path.join(root, 'src/client/index.tsx'), 'utf8')
  assert.ok(!index.includes('toolbarWidth'))
  assert.ok(!index.includes('new ResizeObserver(measure)'))
  const api = await readFile(path.join(root, 'src/client/api.ts'), 'utf8')
  assert.match(api, /overview: '生成速读'/)
})

test('paper preset bundles the 总结 skill and its anchor → summary → highlight contract', async () => {
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: tool-paper-reader\s+name: '@local\/dsh-paper-reader\/paper-tools-v3'/)
  assert.match(patch, /id: tool-skill\s+name: '@deepseek-ai\/dsh-tool-skill'/)
  const skill = await readFile(path.join(root, 'src/host/summary-skill.js'), 'utf8')
  assert.match(skill, /SUMMARY_SKILL_NAME = 'summarize'/)
  assert.ok(!skill.includes('zongjie'))
  assert.ok(!patch.includes('zongjie'))
  assert.match(skill, /最近一次 PDF 追问.*全部主会话讨论/)
  assert.match(skill, /提供了范围[^\n]*严格按该范围/)
  assert.match(skill, /paper_save_discussion_summary/)
  assert.match(skill, /每一次总结都必须生成一篇新笔记/)
  assert.match(skill, /title: "<简短清晰的新笔记标题>"/)
  assert.match(skill, /不会追加或覆盖任何旧笔记/)
  assert.ok(!skill.includes('讨论总结.md'))
  assert.match(skill, /不要[^\n]*同一锚点原文调用[^\n]*paper_mark_highlights/)
})
