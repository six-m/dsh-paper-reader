import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Build a tiny valid PDF that PDF.js can parse and extract. */
export function makePdf({ pages = [{ title: 'Sample Paper Title', lines: ['This is a sample paper sentence for reading tests.'] }], author = '', subject = '', metadataTitle = '' } = {}) {
  const objects = []
  const add = (body) => { objects.push(body); return objects.length }
  // Reserve catalog/pages/font/content ids.
  add('') // catalog placeholder 1
  add('') // pages placeholder 2
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>') // font 3
  const pageIds = []
  for (const page of pages) {
    const ops = []
    if (page.title) ops.push(`BT /F1 20 Tf 72 700 Td (${escapePdf(page.title)}) Tj ET`)
    let y = 660
    for (const line of page.lines || []) {
      ops.push(`BT /F1 11 Tf 72 ${y} Td (${escapePdf(line)}) Tj ET`)
      y -= 18
    }
    const content = ops.join('\n')
    const contentId = add(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`)
    const pageId = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`)
    pageIds.push(pageId)
  }
  const infoEntries = []
  if (metadataTitle) infoEntries.push(`/Title (${escapePdf(metadataTitle)})`)
  if (author) infoEntries.push(`/Author (${escapePdf(author)})`)
  if (subject) infoEntries.push(`/Subject (${escapePdf(subject)})`)
  let infoId
  if (infoEntries.length) infoId = add(`<< ${infoEntries.join(' ')} >>`)
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'))
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoId ? ` /Info ${infoId} 0 R` : ''} >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

function escapePdf(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

export async function tempWorkspace(prefix = 'paper-reader-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

export async function putPdf(dir, name, buffer = makePdf()) {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  await writeFile(file, buffer)
  return file
}
