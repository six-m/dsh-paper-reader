import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('release version is 0.1.0 across manifest and lockfile', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.version, '0.1.0')
  assert.equal(lock.version, '0.1.0')
  assert.equal(lock.packages[''].version, '0.1.0')
  assert.equal(pkg.private, true)
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.files.includes('node_modules'), false)
})

test('Paper Reading preset supplies every required plugin config', async () => {
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: paper-reader\b[\s\S]*?name: '@local\/dsh-paper-reader'/)
  assert.match(patch, /id: preset-paper-reading\b[\s\S]*?id: paper-reading\b[\s\S]*?name: 论文精读/)
  // DSH Desktop 0.3.0-rc.5 rejects the whole preset when this boolean is omitted.
  assert.match(patch, /id: tool-fs-search\b[\s\S]*?sampleOverCapGlobResults: false/)
  assert.match(patch, /id: tool-paper-reader\b[\s\S]*?name: '@local\/dsh-paper-reader\/paper-tools'/)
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
