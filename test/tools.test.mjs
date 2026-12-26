import assert from 'node:assert/strict'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import * as store from '../src/host/paper-store-v3.js'
import { buildPaperTools, inject, apply } from '../paper-tools.js'
import { makePdf, putPdf, tempWorkspace } from './helpers.mjs'

test('paper tools expose the documented 18 schemas and inject services', () => {
  assert.deepEqual(inject, ['tools', 'workingDirectory'])
  const tools = buildPaperTools()
  assert.equal(tools.length, 18)
  assert.deepEqual(tools.map(tool => tool.name), [
    'paper_list', 'paper_ingest', 'paper_info', 'paper_read', 'paper_search',
    'paper_get_annotations', 'paper_mark_highlights', 'paper_set_outline',
    'paper_discussion_list', 'paper_save_discussion_summary',
    'paper_note_list', 'paper_note_read', 'paper_note_save', 'paper_note_rename',
    'common_note_list', 'common_note_read', 'common_note_save', 'common_note_rename',
  ])
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(typeof tool.parameters.properties, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
    assert.ok(tool.description.length > 20)
  }
  const save = tools.find(tool => tool.name === 'paper_note_save')
  assert.deepEqual(save.parameters.properties.mode.enum, ['append', 'replace'])
  assert.deepEqual(save.parameters.required, ['paper', 'content'])
  const marks = tools.find(tool => tool.name === 'paper_mark_highlights')
  assert.equal(marks.parameters.properties.highlights.type, 'array')
  assert.equal(marks.parameters.properties.highlights.items.required[0], 'quote')
  const summary = tools.find(tool => tool.name === 'paper_save_discussion_summary')
  assert.deepEqual(summary.parameters.required, ['paper', 'title', 'content'])
  assert.equal('mode' in summary.parameters.properties, false)
  assert.match(summary.description, /每次调用.*新建.*新笔记/)
})

test('all 18 agent tools execute against one local workspace', async () => {
  const cwd = await tempWorkspace('paper-reader-tools-')
  const external = await tempWorkspace('paper-reader-tools-src-')
  const pdf = makePdf({
    pages: [
      { title: 'Tool Paper', lines: [
        'Attention mechanisms let the model focus on relevant tokens in a sentence.',
        'This second sentence is useful for checking phrase search across the paper.',
      ] },
      { title: 'Experiments', lines: [
        'Our experiments show improved translation quality with multi head attention.',
      ] },
    ],
    authors: undefined,
  })
  const source = await putPdf(external, 'tool-paper.pdf', pdf)
  const registered = new Map()
  const effects = []
  apply({
    tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } },
    workingDirectory: { ensure: async (agent, signal) => { assert.deepEqual(agent, { id: 'agent' }); return cwd } },
    effect(fn, label) { effects.push(label); return fn() },
  })
  assert.equal(effects.length, 18)
  assert.equal(registered.size, 18)
  const signal = new AbortController().signal
  const exec = { agent: { id: 'agent' }, signal }
  const call = (name, args = {}) => registered.get(name).execute(args, exec)
  const textOf = (name, args, value) => registered.get(name).output.render(args, value)[0].text

  assert.equal((await call('paper_list')).count, 0)
  const ing = await call('paper_ingest', { source_path: source })
  assert.equal(ing.key, 'Tool Paper')
  assert.equal(ing.created, true)
  assert.equal(ing.pageCount, 2)
  const list = await call('paper_list')
  assert.equal(list.count, 1)
  assert.equal(list.papers[0].key, 'Tool Paper')
  const info = await call('paper_info', { paper: 'Tool Paper' })
  assert.equal(info.title, 'Tool Paper')
  assert.equal(info.pageCount, 2)
  assert.equal(info.scannedSuspect, false)
  const readArgs = { paper: 'tool paper', start_page: 1, end_page: 1 }
  const read = await call('paper_read', readArgs)
  assert.equal(read.pages.length, 1)
  assert.equal(read.nextStartPage, 2)
  const rendered = textOf('paper_read', readArgs, read)
  assert.match(rendered, /\[p\.1\]/)
  assert.match(rendered, /Attention mechanisms/)
  assert.match(rendered, /start_page=2/)
  const searched = await call('paper_search', { paper: 'Tool Paper', query: 'attention', limit: 5 })
  assert.ok(searched.matches.length >= 1)
  assert.ok(searched.matches.every(match => match.page === 1 || match.page === 2))
  assert.equal((await call('paper_get_annotations', { paper: 'Tool Paper' })).count, 0)

  const quote = 'Attention mechanisms let the model focus on relevant tokens in a sentence.'
  const marks = await call('paper_mark_highlights', { paper: 'Tool Paper', highlights: [{ quote, color: 'blue' }] })
  assert.equal(marks.accepted.length, 1)
  assert.equal(marks.accepted[0].page, 1)
  assert.equal(marks.pending, 1)
  const outline = await call('paper_set_outline', {
    paper: 'Tool Paper',
    items: [{ title: '引言', page: 1, depth: 0 }, { title: '实验', page: 2, depth: 1 }],
  })
  assert.equal(outline.items.length, 2)
  assert.equal((await store.readAiOutline(cwd, 'Tool Paper')).items[1].title, '实验')

  // Paper annotations visible to the Agent are the real saved bundle.
  const pageRef = { uid: 'tool-ref' }
  await store.saveAnnotationsText(cwd, 'Tool Paper', {
    format: 'embedpdf/annotations', version: 1,
    pages: [{ page: pageRef, position: 0 }],
    items: [{ data: { subtype: 'highlight', page: pageRef, contents: 'manual excerpt', color: '#ffe16a', nm: 'owned-manual' }, resources: {} }],
    resources: {},
  })
  const annotations = await call('paper_get_annotations', { paper: 'Tool Paper', page: 1 })
  assert.equal(annotations.count, 1)
  assert.equal(annotations.annotations[0].contents, 'manual excerpt')
  assert.equal(annotations.annotations[0].ai, false)
  assert.equal((await call('paper_get_annotations', { paper: 'Tool Paper', page: 2 })).count, 0)

  assert.equal((await call('paper_note_list', { paper: 'Tool Paper' })).notes.length, 0)
  const overview = '## 3 行总结（恰好 3 条）\n\n1. 第一条\n2. 第二条\n3. 第三条\n\n## 完整摘要（问题、方法/创新、实验结论、局限）\n\n正文。'
  const saved = await call('paper_note_save', { paper: 'Tool Paper', title: '速读', mode: 'replace', content: overview })
  assert.equal(saved.note, '速读.md')
  let notes = await call('paper_note_list', { paper: 'Tool Paper' })
  assert.equal(notes.notes.length, 1)
  assert.equal(notes.notes[0].note, '速读.md')
  assert.equal(notes.notes[0].title, '速读')
  let note = await call('paper_note_read', { paper: 'Tool Paper', note: '速读.md' })
  assert.equal(note.title, '速读')
  assert.equal(note.content, overview)
  assert.doesNotMatch(note.content, /^---/)
  // 《速读》is single-shot: the Agent cannot overwrite, append or rename it to bypass the lock.
  for (const args of [
    { paper: 'Tool Paper', title: '速读', note: '速读.md', mode: 'replace', content: '新版唯一概览' },
    { paper: 'Tool Paper', title: '速读', content: '追加段', mode: 'append' },
  ]) {
    await assert.rejects(call('paper_note_save', args), error => error.status === 409 && error.code === 'OVERVIEW_EXISTS')
  }
  await assert.rejects(call('paper_note_rename', { paper: 'Tool Paper', note: '速读.md', new_title: '改个名字' }), error => error.code === 'OVERVIEW_EXISTS')
  assert.equal((await call('paper_note_read', { paper: 'Tool Paper', note: '速读.md' })).content, overview)
  // Only a direct file deletion (outside the tools) unlocks a fresh generation.
  await unlink(path.join(cwd, 'notes', 'Tool Paper', '速读.md'))
  notes = await call('paper_note_list', { paper: 'Tool Paper' })
  assert.equal(notes.notes.some(item => item.title === '速读' || item.note === '速读.md'), false)
  const regenerated = await call('paper_note_save', { paper: 'Tool Paper', title: '速读', mode: 'replace', content: '重新生成的概览' })
  assert.equal(regenerated.note, '速读.md')
  notes = await call('paper_note_list', { paper: 'Tool Paper' })
  assert.equal(notes.notes.length, 1)
  assert.equal((await call('paper_note_read', { paper: 'Tool Paper', note: '速读.md' })).content, '重新生成的概览')
  const second = await call('paper_note_save', { paper: 'Tool Paper', title: '方法笔记', content: '第一段' })
  assert.equal(second.note, '方法笔记.md')
  await call('paper_note_save', { paper: 'Tool Paper', title: '方法笔记', content: '第二段' })
  assert.equal((await call('paper_note_read', { paper: 'Tool Paper', note: '方法笔记.md' })).content, '第一段\n\n第二段')
  const renamed = await call('paper_note_rename', { paper: 'Tool Paper', note: '方法笔记.md', new_title: '方法复盘' })
  assert.equal(renamed.note, '方法复盘.md')
  assert.equal((await call('paper_note_read', { paper: 'Tool Paper', note: '方法复盘.md' })).title, '方法复盘')

  // Follow-up anchor → discussion summary note → automatic source highlight.
  const followupQuote = 'This second sentence is useful for checking phrase search across the paper.'
  const anchor = await store.recordPdfQuestion(cwd, 'Tool Paper', { text: followupQuote, question: '这句话和检索验证有什么关系？' })
  const anchors = await call('paper_discussion_list', { paper: 'Tool Paper' })
  assert.equal(anchors.total, 1)
  assert.equal(anchors.items[0].id, anchor.id)
  assert.equal(anchors.items[0].page, 1)
  const summary = await call('paper_save_discussion_summary', {
    paper: 'Tool Paper',
    title: '检索验证中的追问',
    content: '# 检索验证中的追问\n\n- 用户追问：' + anchors.items[0].question + '\n- 讨论结论：用原文第二句检验短语检索。',
    anchors: [anchor.id],
  })
  assert.equal(summary.note, '检索验证中的追问.md')
  assert.equal(summary.title, '检索验证中的追问')
  assert.equal(summary.createdNew, true)
  assert.deepEqual(summary.anchors.map(item => item.id), [anchor.id])
  assert.equal(summary.highlights.accepted.length, 1)
  assert.equal(summary.highlights.accepted[0].quote, followupQuote)
  assert.equal(summary.highlights.accepted[0].color, '#ffe16a')
  assert.equal(summary.highlights.accepted[0].page, 1)
  assert.match((await call('paper_note_read', { paper: 'Tool Paper', note: '检索验证中的追问.md' })).content, /讨论结论：用原文第二句检验短语检索/)
  const queued = await store.readAiHighlights(cwd, 'Tool Paper')
  assert.ok(queued.items.some(item => item.quote === followupQuote && item.status === undefined))

  assert.equal((await call('common_note_list')).notes.length, 0)
  const common = await call('common_note_save', { title: '跨论文综述', content: '第一篇与第二篇的共同点。' })
  assert.equal(common.note, '跨论文综述.md')
  assert.equal(common.scope, 'common')
  assert.equal((await call('common_note_list')).notes[0].title, '跨论文综述')
  const commonRead = await call('common_note_read', { note: '跨论文综述.md' })
  assert.equal(commonRead.content, '第一篇与第二篇的共同点。')
  assert.equal(commonRead.scope, 'common')
  const commonRenamed = await call('common_note_rename', { note: '跨论文综述.md', new_title: '跨论文研究计划' })
  assert.equal(commonRenamed.note, '跨论文研究计划.md')
  assert.equal((await call('common_note_read', { note: '跨论文研究计划.md' })).title, '跨论文研究计划')
  // Paper notes and common notes never overlap.
  assert.equal((await call('paper_note_list', { paper: 'Tool Paper' })).notes.some(item => item.title === '跨论文研究计划'), false)
  // Every non-paper_read tool returns pretty JSON text.
  const jsonText = textOf('paper_info', { paper: 'Tool Paper' }, info)
  assert.deepEqual(JSON.parse(jsonText), info)
})

test('tools require an owning Agent and propagate store errors', async () => {
  const cwd = await tempWorkspace('paper-reader-tools-errors-')
  const registered = new Map()
  apply({
    tools: { register(tool) { registered.set(tool.name, tool); return () => {} } },
    workingDirectory: { ensure: async () => cwd },
    effect(fn) { return fn() },
  })
  const list = registered.get('paper_list')
  await assert.rejects(() => list.execute({}, { signal: new AbortController().signal }), /需要由论文精读会话/)
  await assert.rejects(() => registered.get('paper_info').execute({ paper: 'missing' }, { agent: {}, signal: new AbortController().signal }), /找不到唯一匹配/)
})
