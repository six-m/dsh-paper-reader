/**
 * Pure state helpers for the searchable paper picker. Kept dependency-free so
 * the filtering, pagination and keyboard rules are directly unit-testable.
 */

export const PAPER_PAGE_SIZE = 8

export function normalizePaperQuery(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

/** Title, stable key, and status markers are searchable. */
export function paperSearchText(paper) {
  return normalizePaperQuery([
    paper?.title,
    paper?.key,
    paper?.error ? '读取失败' : '',
    paper?.scannedSuspect ? '疑似扫描' : '',
  ].filter(Boolean).join(' '))
}

/** Whitespace-separated terms are ANDed; every term may match title or key. */
export function filterPapers(papers, query) {
  const list = Array.isArray(papers) ? papers : []
  const terms = normalizePaperQuery(query).split(' ').filter(Boolean)
  if (terms.length === 0) return list.slice()
  return list.filter(paper => {
    const haystack = paperSearchText(paper)
    return terms.every(term => haystack.includes(term))
  })
}

export function paperPageCount(total, pageSize = PAPER_PAGE_SIZE) {
  return Math.max(1, Math.ceil(Math.max(0, Number(total) || 0) / pageSize))
}

export function clampPaperPage(page, total, pageSize = PAPER_PAGE_SIZE) {
  const requested = Number.isFinite(page) ? Math.trunc(page) : 0
  return Math.min(Math.max(0, requested), paperPageCount(total, pageSize) - 1)
}

export function paperPageItems(items, page, pageSize = PAPER_PAGE_SIZE) {
  const list = Array.isArray(items) ? items : []
  const safe = clampPaperPage(page, list.length, pageSize)
  return list.slice(safe * pageSize, (safe + 1) * pageSize)
}

/**
 * Move the highlighted candidate with listbox keys, keeping it and its page in
 * sync. Arrow keys walk one row (including across page boundaries); PageUp /
 * PageDown jump a page; Home / End go to the first / last result.
 */
export function movePaperActive(currentIndex, key, total, currentPage = 0, pageSize = PAPER_PAGE_SIZE) {
  const count = Math.max(0, Number(total) || 0)
  if (count === 0) return { index: -1, page: 0 }
  const last = count - 1
  const page = clampPaperPage(Number.isFinite(currentPage) ? currentPage : 0, count, pageSize)
  const index = Math.min(Math.max(Number.isInteger(currentIndex) ? currentIndex : 0, 0), last)
  let next = index
  if (key === 'ArrowDown') next = Math.min(last, index + 1)
  else if (key === 'ArrowUp') next = Math.max(0, index - 1)
  else if (key === 'Home') next = 0
  else if (key === 'End') next = last
  else if (key === 'PageDown') {
    if (page < paperPageCount(count, pageSize) - 1) next = (page + 1) * pageSize
    else next = index
  } else if (key === 'PageUp') {
    if (page > 0) next = (page - 1) * pageSize
    else next = index
  }
  return { index: next, page: Math.floor(next / pageSize) }
}

/** Target page for the footer buttons and wheel gesture; null at a boundary. */
export function turnPaperPage(currentPage, direction, total, pageSize = PAPER_PAGE_SIZE) {
  const page = clampPaperPage(currentPage, total, pageSize)
  const target = clampPaperPage(page + Math.sign(direction), total, pageSize)
  return target === page ? null : target
}
