import assert from 'node:assert/strict'
import { readFile, readdir, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import * as store from '../src/host/paper-store-v3.js'
import { makePdf, putPdf, tempWorkspace } from './helpers.mjs'

const KEY = 'Sample Paper Title'

async function workspaceWithPaper() {
  const cwd = await tempWorkspace()
  const pdf = makePdf({
    pages: [
      { title: 'Sample Paper Title', lines: ['This is a sample paper sentence for reading tests.', 'Attention is all you need for this experiment.'] },
      { title: 'Method', lines: ['The encoder uses scaled dot product attention.', 'The decoder also uses attention over the encoder output.'] },
    ],
    author: 'Ada Lovelace',
    subject: 'A test paper',
  })
  await putPdf(path.join(cwd, 'papers'), `${KEY}.pdf`, pdf)
  return cwd
}

test('sanitizeName and assertValidKey enforce safe names', () => {
  assert.equal(store.sanitizeName('  A:B?C*  '), 'A B C')
  assert.equal(store.sanitizeName('...Hello...World...'), 'Hello...World')
  assert.equal(store.sanitizeName('x'.repeat(100), 32).length, 32)
  assert.equal(store.sanitizeName('你好\u0000世界'), '你好 世界')
  assert.equal(store.assertValidKey('good-key.v2'), 'good-key.v2')
  for (const bad of ['', ' ', '.', '..', 'a/b', 'a\\b', 'a\0b']) assert.throws(() => store.assertValidKey(bad))
})

test('layout, lazy cache and PDF metadata/text extraction', async () => {
  const cwd = await workspaceWithPaper()
  const ws = await store.ensureLayout(cwd)
  for (const dir of [ws.papers, ws.notes, ws.commonNotes, ws.state]) assert.equal((await stat(dir)).isDirectory(), true)
  const result = await store.listPapers(cwd)
  assert.equal(result.papers.length, 1)
  const paper = result.papers[0]
  assert.equal(paper.key, KEY)
  assert.equal(paper.title, KEY)
  assert.equal(paper.authors, 'Ada Lovelace')
  assert.equal(paper.pageCount, 2)
  assert.equal(paper.scannedSuspect, false)
  assert.ok(paper.textChars > 80)
  assert.equal(paper.noteCount, 0)
  assert.equal(paper.annotationCount, 0)
  const p = store.paperPaths(cwd, KEY)
  const cache = JSON.parse(await readFile(p.cache, 'utf8'))
  assert.equal(cache.schemaVersion, 1)
  assert.equal(cache.key, KEY)
  assert.equal(cache.pages[0].page, 1)
  assert.match(cache.pages[0].text, /sample paper sentence/)
  assert.equal(cache.pages[0].chars, cache.pages[0].text.length)
  assert.equal(cache.textChars, cache.pages.reduce((n, page) => n + page.chars, 0))
  assert.equal(cache.file.size, (await stat(path.join(ws.papers, `${KEY}.pdf`))).size)
  assert.match(cache.sha256, /^[0-9a-f]{64}$/)
  assert.ok(cache.extractedAt)

  // Same size/mtime reuses the cache. Changing only mtime invalidates it.
  const firstTimestamp = cache.extractedAt
  await new Promise(resolve => setTimeout(resolve, 15))
  const reused = await store.ensureCache(cwd, KEY)
  assert.equal(reused.extractedAt, firstTimestamp)
  const future = new Date(Date.now() + 5000)
  await utimes(p.pdf, future, future)
  const rebuilt = await store.ensureCache(cwd, KEY)
  assert.notEqual(rebuilt.extractedAt, firstTimestamp)
  assert.equal(rebuilt.pages.length, 2)
})

test('scanned PDF is flagged and pages receive a placeholder', async () => {
  const cwd = await tempWorkspace()
  await putPdf(path.join(cwd, 'papers'), 'scan.pdf', makePdf({ pages: [{ title: '', lines: [] }] }))
  const info = await store.paperInfo(cwd, 'scan')
  assert.equal(info.scannedSuspect, true)
  assert.match(info.note, /扫描/)
  const pages = await store.readPages(cwd, 'scan')
  assert.equal(pages.pages[0].page, 1)
  assert.match(pages.pages[0].text, /没有可抽取的文本/)
})

test('metadata title wins; external ingest copies and never moves the source', async () => {
  const cwd = await tempWorkspace()
  await store.ensureLayout(cwd)
  const externalDir = await tempWorkspace('paper-reader-source-')
  const withMeta = makePdf({ metadataTitle: 'A Real Metadata Title', author: 'Grace Hopper', subject: 'Metadata wins' })
  const source = await putPdf(externalDir, 'incoming.pdf', withMeta)
  const result = await store.ingestPaper(cwd, source)
  assert.equal(result.created, true)
  assert.equal(result.adopted, false)
  assert.equal(result.key, 'A Real Metadata Title')
  assert.equal(result.title, 'A Real Metadata Title')
  assert.equal(result.file, 'A Real Metadata Title.pdf')
  assert.equal((await stat(source)).isFile(), true)
  assert.deepEqual(await readFile(source), withMeta)
  assert.deepEqual(await readFile(path.join(cwd, 'papers', result.file)), withMeta)
  const info = await store.paperInfo(cwd, result.key)
  assert.equal(info.authors, 'Grace Hopper')
  // Ingesting the same outside file again makes a numbered copy/key.
  const again = await store.ingestPaper(cwd, source)
  assert.equal(again.key, 'A Real Metadata Title 2')
  assert.equal(again.created, true)
  // A file already inside papers/ is adopted in place, not copied.
  const before = await readdir(path.join(cwd, 'papers'))
  const adopted = await store.ingestPaper(cwd, path.join(cwd, 'papers', 'A Real Metadata Title.pdf'))
  assert.equal(adopted.adopted, true)
  assert.equal(adopted.created, false)
  assert.equal(adopted.key, 'A Real Metadata Title')
  assert.deepEqual(await readdir(path.join(cwd, 'papers')), before)
})

test('ingest with explicit title sanitizes, validates and disambiguates collisions', async () => {
  const cwd = await tempWorkspace()
  await store.ensureLayout(cwd)
  const externalDir = await tempWorkspace('paper-reader-source-')
  const source = await putPdf(externalDir, 'draft.pdf')
  await assert.rejects(store.ingestPaper(cwd, path.join(externalDir, 'missing.pdf')), /找不到源文件/)
  const txt = path.join(externalDir, 'bad.txt')
  await writeFile(txt, 'hello')
  assert.rejects(() => store.ingestPaper(cwd, txt), /仅支持/)
  const fake = await putPdf(externalDir, 'fake.pdf', Buffer.from('not a pdf'))
  assert.rejects(() => store.ingestPaper(cwd, fake), /PDF/)
  const first = await store.ingestPaper(cwd, source, 'A:B? Study')
  assert.equal(first.key, 'A B Study')
  assert.equal(first.title, 'A:B? Study')
  assert.equal((await store.paperInfo(cwd, 'A B Study')).title, 'A:B? Study')
  const second = await store.ingestPaper(cwd, source, 'A:B? Study')
  assert.equal(second.key, 'A B Study 2')
  const third = await store.ingestPaper(cwd, source, 'A:B? Study')
  assert.equal(third.key, 'A B Study 3')
  const names = (await readdir(path.join(cwd, 'papers'))).sort()
  assert.deepEqual(names, ['A B Study 2.pdf', 'A B Study 3.pdf', 'A B Study.pdf'])
  assert.equal(await store.findPaperKey(cwd, 'a b study 2'), 'A B Study 2')
  assert.equal(await store.findPaperKey(cwd, 'Study 3'), 'A B Study 3')
  assert.equal(await store.findPaperKey(cwd, 'nonexistent'), null)
  assert.equal(await store.findPaperKey(cwd, 'Study'), null)
})

test('findPaperKey / readPages / searchPaper', async () => {
  const cwd = await workspaceWithPaper()
  assert.equal(await store.findPaperKey(cwd, KEY), KEY)
  assert.equal(await store.findPaperKey(cwd, KEY.toLowerCase()), KEY)
  assert.equal(await store.findPaperKey(cwd, 'paper title'), KEY)
  assert.equal(await store.findPaperKey(cwd, 'Sample'), KEY)
  assert.equal(await store.findPaperKey(cwd, 'missing'), null)
  const one = await store.readPages(cwd, KEY)
  assert.deepEqual(one.pages.map(page => page.page), [1, 2])
  assert.equal(one.nextStartPage, null)
  assert.equal(one.truncated, false)
  const start2 = await store.readPages(cwd, KEY, 2)
  assert.deepEqual(start2.pages.map(page => page.page), [2])
  const clamped = await store.readPages(cwd, KEY, 99, 200)
  assert.deepEqual(clamped.pages.map(page => page.page), [2])
  const phrase = await store.searchPaper(cwd, KEY, 'scaled dot product attention', 10)
  assert.equal(phrase.mode, 'phrase')
  assert.equal(phrase.matches[0].page, 2)
  assert.match(phrase.matches[0].snippet, /scaled dot product attention/i)
  const terms = await store.searchPaper(cwd, KEY, 'ENCODER decoder', 10)
  assert.equal(terms.mode, 'all-terms')
  assert.ok(terms.matches.every(match => match.page === 2))
  assert.equal((await store.searchPaper(cwd, KEY, 'encoder', 1)).matches.length, 1)
  const none = await store.searchPaper(cwd, KEY, 'irrelevant-zebra')
  assert.equal(none.matches.length, 0)
})

test('paper note lifecycle: create, append, replace, collide, rename, manual markdown', async () => {
  const cwd = await workspaceWithPaper()
  const first = await store.saveNote(cwd, KEY, { title: '阅读笔记', mode: 'replace', content: '第一版概览' })
  assert.equal(first.note, '阅读笔记.md')
  assert.equal(first.title, '阅读笔记')
  const p = store.paperPaths(cwd, KEY)
  let raw = await readFile(path.join(p.notesDir, '阅读笔记.md'), 'utf8')
  assert.match(raw, /^---\ntitle: "阅读笔记"\npaper: "Sample Paper Title"\ncreated: "/)
  assert.match(raw, /\nupdated: "/)
  let listed = await store.listNotes(cwd, KEY)
  assert.equal(listed.notes.length, 1)
  assert.equal(listed.notes[0].note, '阅读笔记.md')
  assert.equal(listed.notes[0].chars, 5)
  let read = await store.readNote(cwd, KEY, '阅读笔记')
  assert.equal(read.content, '第一版概览')
  assert.equal(read.body, '第一版概览')
  assert.doesNotMatch(read.content, /^---/)
  // Replace same title in place; no duplicate file/section.
  await store.saveNote(cwd, KEY, { title: '阅读笔记', note: '阅读笔记.md', mode: 'replace', content: '第二版概览' })
  read = await store.readNote(cwd, KEY, '阅读笔记.md')
  assert.equal(read.content, '第二版概览')
  assert.equal((await readdir(p.notesDir)).length, 1)
  assert.ok(read.updated > first.updated && read.created === first.created)
  // Default append adds a blank line between existing and new content.
  await store.saveNote(cwd, KEY, { title: '阅读笔记', content: '追加段' })
  read = await store.readNote(cwd, KEY, '阅读笔记.md')
  assert.equal(read.content, '第二版概览\n\n追加段')
  await store.saveNote(cwd, KEY, { title: '阅读笔记', content: '再追加', mode: 'append' })
  read = await store.readNote(cwd, KEY, '阅读笔记.md')
  assert.equal(read.content, '第二版概览\n\n追加段\n\n再追加')
  // Empty content rejected.
  await assert.rejects(store.saveNote(cwd, KEY, { title: '空', content: '   ' }), /不能为空/)
  // Different titles whose cleaned filenames collide never overwrite.
  const colon = await store.saveNote(cwd, KEY, { title: 'A:B', content: 'colon body' })
  assert.equal(colon.note, 'A B.md')
  const question = await store.saveNote(cwd, KEY, { title: 'A?B', content: 'question body' })
  assert.equal(question.note, 'A B 2.md')
  assert.equal((await store.readNote(cwd, KEY, 'A B.md')).content, 'colon body')
  assert.equal((await store.readNote(cwd, KEY, 'A B 2.md')).content, 'question body')
  // Explicit note + different title updates and renames, preserving created.
  const renamedBySave = await store.saveNote(cwd, KEY, { note: 'A B 2.md', title: 'Fresh Title', content: 'new body', mode: 'replace' })
  assert.equal(renamedBySave.note, 'Fresh Title.md')
  assert.equal(renamedBySave.title, 'Fresh Title')
  assert.equal(renamedBySave.renamed, true)
  await assert.rejects(readFile(path.join(p.notesDir, 'A B 2.md'), 'utf8'), { code: 'ENOENT' })
  assert.equal((await store.readNote(cwd, KEY, 'Fresh Title.md')).content, 'new body')
  const explicitRename = await store.renameNote(cwd, KEY, 'Fresh Title.md', 'New Name')
  assert.equal(explicitRename.note, 'New Name.md')
  assert.equal(explicitRename.title, 'New Name')
  await assert.rejects(readFile(path.join(p.notesDir, 'Fresh Title.md'), 'utf8'), { code: 'ENOENT' })
  assert.equal((await store.readNote(cwd, KEY, 'New Name.md')).title, 'New Name')
  // Collision on rename gets a numeric suffix and keeps the existing target.
  const collision = await store.renameNote(cwd, KEY, 'New Name.md', 'A B')
  assert.equal(collision.note, 'A B 2.md')
  assert.equal((await store.readNote(cwd, KEY, 'A B.md')).title, 'A:B')
  assert.equal((await store.readNote(cwd, KEY, 'A B.md')).content, 'colon body')
  // Handwritten plain Markdown without frontmatter is readable.
  await writeFile(path.join(p.notesDir, '手写笔记.md'), '# 手写\n\n没有 frontmatter，也能读。\n', 'utf8')
  const plain = await store.readNote(cwd, KEY, '手写笔记.md')
  assert.equal(plain.title, '手写笔记')
  assert.match(plain.content, /没有 frontmatter/)
  assert.ok((await store.listNotes(cwd, KEY)).notes.some(n => n.note === '手写笔记.md'))
  // Traversal never resolves outside the paper's notes folder.
  for (const bad of ['../x.md', '..\\x.md', 'a/b.md', '/etc/passwd', '..', '.']) {
    await assert.rejects(store.readNote(cwd, KEY, bad), /路径穿越|Markdown 文件名|找不到/)
  }
  await assert.rejects(store.readNote(cwd, KEY, 'missing.md'), /找不到笔记/)
  await assert.rejects(store.saveNote(cwd, KEY, { note: 'missing.md', title: 'x', content: 'body' }), /找不到要更新/)
})

test('《速读》is single-shot until its file is explicitly deleted', async () => {
  const cwd = await workspaceWithPaper()
  const p = store.paperPaths(cwd, KEY)
  const first = await store.saveNote(cwd, KEY, { title: '速读', mode: 'replace', content: '## 第一版速读\n\n唯一内容。' })
  assert.equal(first.note, '速读.md')
  assert.equal(first.title, '速读')
  let listed = await store.listNotes(cwd, KEY)
  assert.equal(listed.notes.length, 1)
  assert.equal(store.isOverviewNote(listed.notes[0]), true)
  assert.equal(store.isOverviewNote({ title: '其他', note: '速读.md' }), true)
  assert.equal(store.isOverviewNote({ title: '速读', note: '其他.md' }), true)
  assert.equal(store.isOverviewNote({ title: '阅读笔记', note: '阅读笔记.md' }), false)
  const rawBefore = await readFile(path.join(p.notesDir, '速读.md'), 'utf8')
  // Replace, append, implicit-title update and even supplying the filename are refused.
  for (const input of [
    { title: '速读', mode: 'replace', content: '第二版' },
    { title: '速读', note: '速读.md', mode: 'replace', content: '第二版' },
    { title: '速读', note: '速读.md', mode: 'append', content: '追加段' },
    { note: '速读.md', content: '无 title 更新' },
    { note: '速读.md', title: '换标题', mode: 'replace', content: '改名绕过' },
  ]) {
    await assert.rejects(store.saveNote(cwd, KEY, input), error => error.status === 409 && error.code === 'OVERVIEW_EXISTS')
  }
  await assert.rejects(store.renameNote(cwd, KEY, '速读.md', '重命名绕过'), error => error.status === 409 && error.code === 'OVERVIEW_EXISTS')
  assert.equal(await readFile(path.join(p.notesDir, '速读.md'), 'utf8'), rawBefore)
  assert.equal((await store.listNotes(cwd, KEY)).notes.length, 1)
  // Other note titles remain fully editable.
  const other = await store.saveNote(cwd, KEY, { title: '方法笔记', content: '可追加' })
  assert.equal(other.note, '方法笔记.md')
  await store.saveNote(cwd, KEY, { title: '方法笔记', content: '第二段' })
  await store.saveNote(cwd, KEY, { title: '方法笔记', content: '替换段', mode: 'replace' })
  assert.equal((await store.readNote(cwd, KEY, '方法笔记.md')).content, '替换段')
  // Only an out-of-band file deletion unlocks a fresh overview.
  await unlink(path.join(p.notesDir, '速读.md'))
  assert.equal((await store.listNotes(cwd, KEY)).notes.some(store.isOverviewNote), false)
  const regenerated = await store.saveNote(cwd, KEY, { title: '速读', mode: 'replace', content: '## 重新生成的速读\n\n新内容。' })
  assert.equal(regenerated.note, '速读.md')
  assert.equal((await store.readNote(cwd, KEY, '速读.md')).content, '## 重新生成的速读\n\n新内容。')
  // A hand-written 速读.md (even with another title) also blocks a second overview.
  const cwd2 = await workspaceWithPaper()
  await store.listNotes(cwd2, KEY)
  const p2 = store.paperPaths(cwd2, KEY)
  await writeFile(path.join(p2.notesDir, '速读.md'), '---\ntitle: "手写其他标题"\n---\n手写正文', 'utf8')
  assert.equal((await store.listNotes(cwd2, KEY)).notes.some(store.isOverviewNote), true)
  await assert.rejects(store.saveNote(cwd2, KEY, { title: '速读', mode: 'replace', content: '不应创建第二条' }), error => error.code === 'OVERVIEW_EXISTS')
  await assert.rejects(store.renameNote(cwd2, KEY, '速读.md', '别的名字'), error => error.code === 'OVERVIEW_EXISTS')
  assert.deepEqual((await readdir(p2.notesDir)).sort(), ['速读.md'])
})

test('PDF follow-up anchors feed discussion summaries and automatically highlight the original passage', async () => {
  const cwd = await workspaceWithPaper()
  assert.deepEqual(await store.listPdfQuestions(cwd, KEY), { key: KEY, total: 0, items: [] })
  const first = await store.recordPdfQuestion(cwd, KEY, {
    text: '  This is a sample paper sentence for reading tests.  ',
    question: '  第一问：这句话的作用？ ',
  })
  const second = await store.recordPdfQuestion(cwd, KEY, {
    text: 'Attention is all you need for this experiment.',
    question: '为什么说 attention 足够？',
    color: 'blue',
  })
  assert.match(first.id, /^[0-9a-f]{16}$/)
  assert.equal(first.page, 1)
  assert.equal(first.color, '#ffe16a')
  assert.equal(second.page, 1)
  assert.equal(second.color, '#b9dcff')
  const listed = await store.listPdfQuestions(cwd, KEY)
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.items.map(item => item.id), [second.id, first.id])
  assert.equal(listed.items[0].question, '为什么说 attention 足够？')
  assert.equal(listed.items[0].quote, 'Attention is all you need for this experiment.')

  // Omitting anchors defaults to the latest PDF follow-up. Each call creates
  // a brand-new note named by its concise title and queues source highlights.
  const content1 = '# Attention 为何足够\n\n- 讨论结论：$\\mathrm{Attention}(Q,K,V)$ 可以聚合上下文。'
  const saved1 = await store.saveDiscussionSummary(cwd, KEY, { title: 'Attention 为何足够', content: content1 })
  assert.equal(saved1.note, 'Attention 为何足够.md')
  assert.equal(saved1.title, 'Attention 为何足够')
  assert.equal(saved1.createdNew, true)
  assert.equal('mode' in saved1, false)
  assert.equal('appended' in saved1, false)
  assert.deepEqual(saved1.anchors.map(item => item.id), [second.id])
  assert.equal(saved1.highlights.accepted.length, 1)
  assert.equal(saved1.highlights.accepted[0].quote, second.quote)
  assert.equal(saved1.highlights.accepted[0].color, '#b9dcff')
  assert.equal(saved1.highlights.accepted[0].page, 1)
  assert.equal(saved1.highlights.pending, 1)
  assert.equal(saved1.highlights.alreadyHighlighted.length, 0)
  assert.equal(saved1.omittedHighlightQuotes, 0)
  let note = await store.readNote(cwd, KEY, 'Attention 为何足够.md')
  assert.equal(note.title, 'Attention 为何足够')
  assert.equal(note.content, content1)
  let queue = await store.readAiHighlights(cwd, KEY)
  assert.equal(queue.items.length, 1)
  assert.equal(queue.items[0].status, undefined)
  assert.match(queue.items[0].note, new RegExp(`PDF 追问原文（${second.id}）`))
  await store.markAiHighlights(cwd, KEY, { ids: [saved1.highlights.accepted[0].id], status: 'applied' })
  // A second summary creates another new note. The previous note is untouched;
  // its already-applied source is reported as already highlighted, not duplicated.
  const content2 = '# 缩放点积的作用\n\n- 第二轮补充。'
  const saved2 = await store.saveDiscussionSummary(cwd, KEY, { title: '缩放点积的作用', content: content2 })
  assert.equal(saved2.note, '缩放点积的作用.md')
  assert.equal(saved2.title, '缩放点积的作用')
  assert.equal(saved2.createdNew, true)
  assert.equal(saved2.highlights.accepted.length, 0)
  assert.equal(saved2.highlights.alreadyHighlighted.length, 1)
  assert.equal(saved2.highlights.pending, 0)
  assert.equal((await store.readNote(cwd, KEY, 'Attention 为何足够.md')).content, content1)
  assert.equal((await store.readNote(cwd, KEY, '缩放点积的作用.md')).content, content2)
  assert.deepEqual((await store.listNotes(cwd, KEY)).notes.map(item => item.note).sort(), ['Attention 为何足够.md', '缩放点积的作用.md'].sort())
  assert.equal((await store.readAiHighlights(cwd, KEY)).items.length, 1)
  // Explicit anchors allow an older PDF question from a user-chosen scope.
  const content3 = '# 第一问句子的作用\n\n- 回到第一问的新总结。'
  const saved3 = await store.saveDiscussionSummary(cwd, KEY, { title: '第一问句子的作用', content: content3, anchors: [first.id] })
  assert.equal(saved3.note, '第一问句子的作用.md')
  assert.equal(saved3.createdNew, true)
  assert.deepEqual(saved3.anchors.map(item => item.id), [first.id])
  assert.equal(saved3.highlights.accepted.length, 1)
  assert.equal(saved3.highlights.accepted[0].quote, first.quote)
  assert.equal(saved3.highlights.accepted[0].color, '#ffe16a')
  assert.equal((await store.readNote(cwd, KEY, '第一问句子的作用.md')).content, content3)
  assert.equal((await store.readNote(cwd, KEY, 'Attention 为何足够.md')).content, content1)
  assert.equal((await store.readAiHighlights(cwd, KEY)).items.length, 2)
  // Even reusing a title creates a separately suffixed new note rather than
  // appending to or replacing the earlier summary.
  const revisit = '# Attention 为何足够（第 2 次讨论）\n\n新的独立总结。'
  const saved4 = await store.saveDiscussionSummary(cwd, KEY, { title: 'Attention 为何足够', content: revisit })
  assert.equal(saved4.title, 'Attention 为何足够（2）')
  assert.equal(saved4.note, 'Attention 为何足够（2）.md')
  assert.equal(saved4.createdNew, true)
  assert.equal((await store.readNote(cwd, KEY, 'Attention 为何足够.md')).content, content1)
  assert.equal((await store.readNote(cwd, KEY, 'Attention 为何足够（2）.md')).content, revisit)
  assert.equal((await store.listNotes(cwd, KEY)).notes.length, 4)
  assert.equal((await store.readAiHighlights(cwd, KEY)).items.length, 2)
  await assert.rejects(
    store.saveDiscussionSummary(cwd, KEY, { title: '不能创建的笔记', content: '不应落盘', anchors: ['missing'] }),
    error => error.status === 404 && error.code === 'QUESTION_ANCHOR_NOT_FOUND',
  )
  assert.equal((await store.listNotes(cwd, KEY)).notes.length, 4)
  // Very short selections expand to their original sentence for searchable
  // highlight geometry while the stored anchor stays verbatim.
  const short = await store.recordPdfQuestion(cwd, KEY, { text: 'need', question: '这里的 need 怎么理解？' })
  assert.equal(short.quote, 'need')
  const expanded = await store.saveDiscussionSummary(cwd, KEY, { title: 'need 的语境与含义', content: '# need 的语境与含义\n\n补充。', anchors: [short.id] })
  assert.equal(expanded.note, 'need 的语境与含义.md')
  assert.equal(expanded.createdNew, true)
  assert.equal(expanded.highlights.accepted.length, 1)
  assert.ok([...expanded.highlights.accepted[0].quote].length >= 8)
  assert.match(expanded.highlights.accepted[0].quote, /need/i)
  assert.equal((await store.listNotes(cwd, KEY)).notes.length, 5)
  // A workspace with no recorded PDF question still saves an explicitly
  // requested new titled note but does not invent a highlight.
  const cwd2 = await workspaceWithPaper()
  await assert.rejects(store.saveDiscussionSummary(cwd2, KEY, { content: '没有标题不应落盘' }), error => error.status === 400 && error.code === 'INVALID_TITLE')
  await assert.rejects(store.saveDiscussionSummary(cwd2, KEY, { title: '过长'.repeat(21), content: '标题过长不应落盘' }), /最多 40 个字符/)
  const noAnchor = await store.saveDiscussionSummary(cwd2, KEY, { title: '独立讨论的结论', content: '# 独立讨论的结论\n\n没有 PDF 锚点。' })
  assert.equal(noAnchor.note, '独立讨论的结论.md')
  assert.equal(noAnchor.createdNew, true)
  assert.deepEqual(noAnchor.anchors, [])
  assert.equal(noAnchor.highlights.accepted.length, 0)
  assert.match(noAnchor.highlights.message, /没有找到可高亮的 PDF 追问锚点/)
  // Plain notes (even one literally named 讨论总结) get no magic highlight hook.
  const ordinary = await store.saveNote(cwd2, KEY, { title: '讨论总结', content: '普通手写笔记' })
  assert.equal('discussionHighlight' in ordinary, false)
  assert.equal((await store.readAiHighlights(cwd2, KEY)).items.length, 0)
})

test('common notes are separate from paper notes and support CRUD/rename', async () => {
  const cwd = await workspaceWithPaper()
  const created = await store.saveCommonNote(cwd, { title: '跨论文综述', content: '第一篇\n\n第二篇' })
  assert.equal(created.note, '跨论文综述.md')
  assert.equal(created.scope, 'common')
  const raw = await readFile(path.join(cwd, 'common-notes', '跨论文综述.md'), 'utf8')
  assert.match(raw, /title: "跨论文综述"/)
  assert.match(raw, /scope: "common"/)
  assert.equal((await store.listNotes(cwd, KEY)).notes.length, 0)
  const list = await store.listCommonNotes(cwd)
  assert.equal(list.notes.length, 1)
  assert.equal(list.notes[0].title, '跨论文综述')
  assert.equal((await store.readCommonNote(cwd, '跨论文综述.md')).content, '第一篇\n\n第二篇')
  await store.saveCommonNote(cwd, { title: '跨论文综述', content: '第三篇' })
  assert.equal((await store.readCommonNote(cwd, '跨论文综述.md')).content, '第一篇\n\n第二篇\n\n第三篇')
  await store.saveCommonNote(cwd, { title: '跨论文综述', content: '替换', mode: 'replace' })
  assert.equal((await store.readCommonNote(cwd, '跨论文综述.md')).content, '替换')
  const renamed = await store.renameCommonNote(cwd, '跨论文综述.md', '研究计划')
  assert.equal(renamed.note, '研究计划.md')
  await assert.rejects(store.readCommonNote(cwd, '跨论文综述.md'), /找不到公共笔记/)
  const second = await store.saveCommonNote(cwd, { title: '研究计划?', content: '第二份' })
  assert.equal(second.note, '研究计划 2.md')
  await assert.rejects(store.readCommonNote(cwd, '../paper-reader-design.md'), /路径穿越|Markdown 文件名/)
})

test('annotation bundles flatten opaque page refs and filter native links/popups', async () => {
  const cwd = await workspaceWithPaper()
  assert.equal(await store.readAnnotationsRaw(cwd, KEY), null)
  const empty = await store.annotationsForAgent(cwd, KEY)
  assert.equal(empty.count, 0)
  assert.ok(empty.note)
  const pageRef = (index) => ({ index, uid: `opaque-${index}` })
  const bundle = {
    format: 'embedpdf/annotations',
    version: 1,
    pages: [{ page: pageRef(0), position: 0 }, { page: pageRef(1), position: 1 }],
    items: [
      { data: { subtype: 'link', page: pageRef(0), url: 'https://example.com' }, resources: {} },
      { data: { subtype: 'highlight', page: pageRef(0), contents: 'manual highlight', color: '#ffe16a', author: 'User', createdAt: '2026-01-01T00:00:00.000Z', modifiedAt: '2026-01-01T00:00:00.000Z', nm: 'random-name' }, resources: {} },
      { data: { subtype: 'popup', page: pageRef(0), contents: 'native popup', nm: 'paper-reader-ai-popup' }, resources: {} },
      { data: { subtype: 'text', page: pageRef(1), richText: { text: 'a sticky note' }, color: '#facc15', nm: 'note-name' }, resources: {} },
      { data: { subtype: 'underline', page: pageRef(1), contents: 'AI sentence', nm: 'paper-reader-ai-123' }, resources: {} },
    ],
    resources: {},
  }
  await assert.rejects(store.saveAnnotationsText(cwd, KEY, '{"format":"wrong","version":1,"items":[],"pages":[]}'), /只接受/)
  await assert.rejects(store.saveAnnotationsText(cwd, KEY, 'not json'), /有效的 JSON/)
  await store.saveAnnotationsText(cwd, KEY, JSON.stringify(bundle))
  const raw = await store.readAnnotationsRaw(cwd, KEY)
  assert.match(raw, /\n  "format": "embedpdf\/annotations"/)
  const normalized = store.normalizeAnnotations(JSON.parse(raw))
  assert.equal(normalized.length, 3)
  assert.deepEqual(normalized.map(a => [a.subtype, a.page]), [['highlight', 1], ['text', 2], ['underline', 2]])
  assert.equal(normalized[0].contents, 'manual highlight')
  assert.equal(normalized[0].ai, false)
  assert.equal(normalized[1].contents, 'a sticky note')
  assert.equal(normalized[2].ai, true)
  const agentView = await store.annotationsForAgent(cwd, KEY)
  assert.equal(agentView.count, 3)
  assert.equal(agentView.totalCount, 3)
  assert.equal('nm' in agentView.annotations[0], false)
  const page2 = await store.annotationsForAgent(cwd, KEY, 2)
  assert.equal(page2.count, 2)
  assert.equal(page2.totalCount, 3)
  assert.ok(page2.annotations.every(a => a.page === 2))
  const listed = await store.listPapers(cwd)
  assert.equal(listed.papers[0].annotationCount, 3)
})

test('AI highlight queue validates quotes, dedupes, acks and allows dismissed re-request', async () => {
  const cwd = await workspaceWithPaper()
  const quote = 'This is a sample paper sentence for reading tests.'
  const other = 'The encoder uses scaled dot product attention.'
  // 8..420 length, existent in text, custom/preset color.
  const first = await store.addAiHighlights(cwd, KEY, [
    { quote: `  ${quote}  `, color: 'green', note: 'key claim' },
    'too short',
    { quote: 'This sentence does not exist in the paper at all.', color: 'yellow' },
    { quote: other, color: '#AbCdEf' },
    quote, // duplicate within same batch
  ])
  assert.equal(first.accepted.length, 2)
  assert.equal(first.rejected.length, 3)
  assert.equal(first.pending, 2)
  assert.match(first.accepted[0].id, /^[0-9a-f]{16}$/)
  assert.equal(first.accepted[0].quote, quote)
  assert.equal(first.accepted[0].color, '#b7f7a8')
  assert.equal(first.accepted[1].color, '#abcdef')
  assert.equal(first.accepted[0].page, 1)
  assert.equal(first.accepted[1].page, 2)
  assert.equal('status' in first.accepted[0], false)
  const queue = await store.readAiHighlights(cwd, KEY)
  assert.equal(queue.version, 1)
  assert.equal(queue.items.length, 2)
  assert.equal(queue.items[0].note, 'key claim')
  // Applied still blocks re-adding; ack by ids and quotes both work.
  const ack1 = await store.markAiHighlights(cwd, KEY, { ids: [first.accepted[0].id], status: 'applied' })
  assert.equal(ack1.changed, 1)
  assert.equal(ack1.pending, 1)
  const dupApplied = await store.addAiHighlights(cwd, KEY, [quote])
  assert.equal(dupApplied.accepted.length, 0)
  assert.equal(dupApplied.rejected.length, 1)
  // Dismiss by normalized quote; dismissed no longer blocks a new explicit request.
  const ack2 = await store.markAiHighlights(cwd, KEY, { quotes: [` ${other.replace(/ /g, '   ')} `], status: 'dismissed' })
  assert.equal(ack2.changed, 1)
  let saved = (await store.readAiHighlights(cwd, KEY)).items
  assert.equal(saved[0].status, 'applied')
  assert.equal(saved[1].status, 'dismissed')
  assert.ok(saved[1].statusAt)
  const retry = await store.addAiHighlights(cwd, KEY, [{ quote: other, color: 'yellow' }])
  assert.equal(retry.accepted.length, 1)
  assert.notEqual(retry.accepted[0].id, first.accepted[1].id)
  assert.equal(retry.pending, 1)
  saved = (await store.readAiHighlights(cwd, KEY)).items
  assert.equal(saved.length, 3)
  assert.equal(saved[1].status, 'dismissed')
  assert.equal('status' in saved[2], true === false)
  // Invalid status/too many items rejected; missing queue changed 0.
  await assert.rejects(store.markAiHighlights(cwd, KEY, { ids: [saved[2].id], status: 'pending' }), /只允许/)
  await assert.rejects(store.addAiHighlights(cwd, KEY, []), /1–12/)
  await assert.rejects(store.addAiHighlights(cwd, KEY, Array.from({ length: 13 }, () => quote)), /1–12/)
  await assert.rejects(store.markAiHighlights(cwd, KEY, { ids: Array.from({ length: 101 }, () => 'x'), status: 'applied' }), /不超过 100/)
  // Existing PDF annotation contents also block queue duplicates.
  const bundle = { format: 'embedpdf/annotations', version: 1, pages: [{ page: { uid: 1 }, position: 0 }], items: [{ data: { subtype: 'highlight', page: { uid: 1 }, contents: 'The decoder also uses attention over the encoder output.', nm: 'x' }, resources: {} }], resources: {} }
  await store.saveAnnotationsText(cwd, KEY, bundle)
  const blockedByAnnotation = await store.addAiHighlights(cwd, KEY, ['The decoder also uses attention over the encoder output.'])
  assert.equal(blockedByAnnotation.accepted.length, 0)
  assert.match(blockedByAnnotation.rejected[0].reason, /已有批注/)
  // Custom invalid color rejected in the per-item result.
  const badColor = await store.addAiHighlights(cwd, KEY, [{ quote, color: 'red' }])
  assert.match(badColor.rejected[0].reason, /color/)
})

test('markAiHighlights on a paper with no queue returns changed 0', async () => {
  const cwd = await workspaceWithPaper()
  const result = await store.markAiHighlights(cwd, KEY, { ids: ['x'], status: 'applied' })
  assert.equal(result.changed, 0)
})

test('AI queue acks are serialized and dismissed is a tombstone for late applied', async () => {
  const cwd = await workspaceWithPaper()
  const quoteA = 'This is a sample paper sentence for reading tests.'
  const quoteB = 'The encoder uses scaled dot product attention.'
  const batch = await store.addAiHighlights(cwd, KEY, [quoteA, quoteB])
  const [a, b] = batch.accepted
  // Concurrent read-modify-write acks on different items must both survive.
  const [applied, dismissed] = await Promise.all([
    store.markAiHighlights(cwd, KEY, { ids: [a.id], status: 'applied' }),
    store.markAiHighlights(cwd, KEY, { quotes: [quoteB], status: 'dismissed' }),
  ])
  assert.equal(applied.changed, 1)
  assert.equal(dismissed.changed, 1)
  let saved = (await store.readAiHighlights(cwd, KEY)).items
  assert.deepEqual(saved.map(item => item.status), ['applied', 'dismissed'])
  assert.equal(saved[0].pending ?? undefined, undefined)
  // A late applied acknowledgement must never overwrite the dismissed tombstone.
  const late = await store.markAiHighlights(cwd, KEY, { ids: [b.id], status: 'applied' })
  assert.equal(late.changed, 0)
  assert.equal(late.pending, 0)
  saved = (await store.readAiHighlights(cwd, KEY)).items
  assert.equal(saved[1].status, 'dismissed')
  // Dismissed still allows a fresh explicit request for the same sentence.
  const again = await store.addAiHighlights(cwd, KEY, [quoteB])
  assert.equal(again.accepted.length, 1)
  assert.equal(again.accepted[0].id === b.id, false)
  assert.equal((await store.readAiHighlights(cwd, KEY)).items.length, 3)
})

test('AI outline validates, clamps and reads back', async () => {
  const cwd = await workspaceWithPaper()
  assert.equal(await store.readAiOutline(cwd, KEY), null)
  await assert.rejects(store.saveAiOutline(cwd, KEY, []), /1–60/)
  await assert.rejects(store.saveAiOutline(cwd, KEY, [{ title: '   ', page: 1 }]), /不能为空/)
  const result = await store.saveAiOutline(cwd, KEY, [
    { title: '  引言\n与背景  ', page: 0.4, depth: 9 },
    { title: '方法', page: 1.6 },
    { title: '实验', page: 99, depth: -3 },
  ])
  assert.equal(result.version, 1)
  assert.equal(result.key, KEY)
  assert.equal(result.title, KEY)
  assert.ok(result.generatedAt)
  assert.deepEqual(result.items, [
    { title: '引言 与背景', page: 1, depth: 3 },
    { title: '方法', page: 2, depth: 0 },
    { title: '实验', page: 2, depth: 0 },
  ])
  const read = await store.readAiOutline(cwd, KEY)
  assert.deepEqual(read, result)
  // An existing outline is single-shot and cannot be overwritten by another run.
  await assert.rejects(
    store.saveAiOutline(cwd, KEY, [{ title: '不满意重试', page: 1 }]),
    error => error.status === 409 && error.code === 'OUTLINE_EXISTS',
  )
  assert.deepEqual(await store.readAiOutline(cwd, KEY), result)
  // Explicit deletion unlocks generation again; deleting twice is harmless.
  const deleted = await store.deleteAiOutline(cwd, KEY)
  assert.equal(deleted.key, KEY)
  assert.equal(deleted.deleted, true)
  assert.ok(deleted.deletedAt)
  assert.equal(await store.readAiOutline(cwd, KEY), null)
  assert.equal((await store.deleteAiOutline(cwd, KEY)).deleted, false)
  const regenerated = await store.saveAiOutline(cwd, KEY, [{ title: '重新生成的大纲', page: 2, depth: 1 }])
  assert.deepEqual(regenerated.items, [{ title: '重新生成的大纲', page: 2, depth: 1 }])
  assert.deepEqual(await store.readAiOutline(cwd, KEY), regenerated)
  const p = store.paperPaths(cwd, KEY)
  // A corrupt/non-v1 file is not a valid AI outline and may be replaced.
  await writeFile(p.outline, JSON.stringify({ version: 2, items: [] }))
  assert.equal(await store.readAiOutline(cwd, KEY), null)
})
