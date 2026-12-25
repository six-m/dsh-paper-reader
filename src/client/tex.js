/**
 * Normalize TeX delimiters that remark-math does not understand:
 *   \( ... \) -> $...$
 *   \[ ... \] -> a display math block
 *
 * This is intentionally a small scanner, not a regex replacement. It copies
 * fenced code, inline code spans, existing dollar math and escaped backslash
 * pairs verbatim so literal examples never turn into formulas.
 */

const isNewline = char => char === '\n' || char === '\r'

function fenceOpeningAt(source, i) {
  if (i !== 0 && source[i - 1] !== '\n') return null
  let p = i
  let indent = 0
  while (p < source.length && source[p] === ' ' && indent < 4) { p++; indent++ }
  if (indent > 3) return null
  if (source[p] !== '`' && source[p] !== '~') return null
  const marker = source[p]
  let n = 0
  while (source[p + n] === marker) n++
  if (n < 3) return null
  let lineEnd = source.indexOf('\n', p)
  if (lineEnd < 0) lineEnd = source.length
  const info = source.slice(p + n, lineEnd).replace(/\r$/, '')
  if (marker === '`' && info.includes('`')) return null
  return { marker, length: n }
}

/** Return the index just past a complete fenced block, or source.length. */
function copyFence(source, i, fence) {
  // Move past the opening info-string line.
  let p = source.indexOf('\n', i)
  if (p < 0) return source.length
  p++
  while (p < source.length) {
    const lineStart = p
    let q = p
    let indent = 0
    while (q < source.length && source[q] === ' ' && indent < 4) { q++; indent++ }
    let count = 0
    while (indent <= 3 && source[q + count] === fence.marker) count++
    let rest = q + count
    while (rest < source.length && (source[rest] === ' ' || source[rest] === '\t' || source[rest] === '\r')) rest++
    const closes = indent <= 3 && count >= fence.length && (rest === source.length || source[rest] === '\n')
    const next = source.indexOf('\n', lineStart)
    p = next < 0 ? source.length : next + 1
    if (closes) return p
  }
  return source.length
}

function precedingBackslashes(source, index) {
  let n = 0
  for (let j = index - 1; j >= 0 && source[j] === '\\'; j--) n++
  return n
}

/**
 * Find an unescaped closer \\) or \\]. The backslash of the closer is escaped
 * when an odd run of backslashes precedes it; only an even run closes.
 */
function findTexCloser(source, from, closer) {
  for (let j = from; j < source.length - 1; j++) {
    if (source[j] !== '\\' || source[j + 1] !== closer) continue
    if (precedingBackslashes(source, j) % 2 === 0) return j
  }
  return -1
}

/** Find a matching closing backtick run containing exactly n backticks. */
function findCodeSpanEnd(source, from, n) {
  for (let j = from; j < source.length; j++) {
    if (source[j] !== '`') continue
    let run = 1
    while (source[j + run] === '`') run++
    if (run === n) return j
    j += run - 1
  }
  return -1
}

function findDollarClose(source, from, double) {
  for (let j = from; j < source.length; j++) {
    if (source[j] !== '$') continue
    if (precedingBackslashes(source, j) % 2 === 1) continue
    if (double) {
      if (source[j + 1] === '$') return j
    } else {
      if (source[j + 1] === '$') { j++; continue }
      return j
    }
  }
  return -1
}

function displayPrefix(out) {
  if (out.length === 0 || out.endsWith('\n\n')) return ''
  return out.endsWith('\n') ? '\n' : '\n\n'
}

function displaySuffix(source, afterCloser) {
  if (afterCloser >= source.length) return ''
  const rest = source.slice(afterCloser)
  if (rest.startsWith('\r\n\r\n') || rest.startsWith('\n\n')) return ''
  if (rest.startsWith('\r\n') || rest.startsWith('\n')) return '\n'
  return '\n\n'
}

/**
 * @param {string} source Markdown/TeX source.
 * @returns {string} Source with \\(...\\) and \\[...\\] normalized for remark-math.
 */
export function normalizeTexDelimiters(source) {
  const input = String(source ?? '')
  let out = ''
  let i = 0
  while (i < input.length) {
    const ch = input[i]

    // Fenced code (``` or ~~~) is literal all the way through its closer.
    if (i === 0 || input[i - 1] === '\n') {
      const fence = fenceOpeningAt(input, i)
      if (fence) {
        const end = copyFence(input, i, fence)
        out += input.slice(i, end)
        i = end
        continue
      }
    }

    // Inline code spans: N opening backticks pair with a run of exactly N.
    if (ch === '`') {
      let run = 1
      while (input[i + run] === '`') run++
      const close = findCodeSpanEnd(input, i + run, run)
      if (close >= 0) {
        out += input.slice(i, close + run)
        i = close + run
      } else {
        out += input.slice(i, i + run)
        i += run
      }
      continue
    }

    // Existing dollar math is left exactly as written.
    if (ch === '$') {
      const double = input[i + 1] === '$'
      const openLength = double ? 2 : 1
      const close = findDollarClose(input, i + openLength, double)
      if (close >= 0) {
        const end = close + openLength
        out += input.slice(i, end)
        i = end
      } else {
        out += ch
        i++
      }
      continue
    }

    // A link or image destination is a URL, not prose/math. Copy it
    // literally, respecting balanced parentheses and backslash escapes.
    if (ch === ']' && input[i + 1] === '(') {
      out += ']('
      i += 2
      let depth = 1
      while (i < input.length && depth > 0) {
        const c = input[i]
        if (c === '\\' && i + 1 < input.length) {
          out += input.slice(i, i + 2)
          i += 2
          continue
        }
        if (c === '(') depth++
        else if (c === ')') depth--
        out += c
        i++
      }
      continue
    }

    // Autolinks (<https://…>) and GFM literal URLs may legitimately contain
    // backslash-parenthesis sequences; keep them byte-for-byte.
    if (ch === '<') {
      const autolink = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/.exec(input.slice(i))
      if (autolink) {
        out += autolink[0]
        i += autolink[0].length
        continue
      }
    }
    if (ch === 'h' && (input.startsWith('http://', i) || input.startsWith('https://', i))) {
      const before = i === 0 ? '' : input[i - 1]
      if (before === '' || /[\s(>\[\]]/.test(before)) {
        let end = i
        while (end < input.length && !/\s/.test(input[end])) end++
        out += input.slice(i, end)
        i = end
        continue
      }
    }

    if (ch === '\\') {
      // Consume escaped backslash pairs first. This makes an even run before
      // a delimiter ordinary text, and leaves the final odd backslash as the
      // only possible opening delimiter.
      let run = 1
      while (input[i + run] === '\\') run++
      const pairs = Math.floor(run / 2)
      if (pairs > 0) {
        out += '\\\\'.repeat(pairs)
        i += pairs * 2
        if (run % 2 === 0) continue
      }

      const next = input[i + 1]
      if (next === '(' || next === '[') {
        const display = next === '['
        const closer = display ? ']' : ')'
        const close = findTexCloser(input, i + 2, closer)
        if (close < 0) {
          out += input.slice(i, i + 2)
          i += 2
          continue
        }
        const raw = input.slice(i + 2, close)
        if (!raw.trim()) {
          out += input.slice(i, i + 2)
          i += 2
          continue
        }
        if (!display && /\r?\n[ \t]*\r?\n/.test(raw)) {
          // An inline delimiter cannot span a paragraph break.
          out += input.slice(i, i + 2)
          i += 2
          continue
        }
        if (display) {
          out += displayPrefix(out)
          out += `$$\n${raw.trim()}\n$$`
          out += displaySuffix(input, close + 2)
        } else {
          out += `$${raw.trim()}$`
        }
        i = close + 2
        continue
      }

      // Ordinary escape, including a lone closing delimiter: copy the pair.
      if (next !== undefined) {
        out += input.slice(i, i + 2)
        i += 2
      } else {
        out += ch
        i++
      }
      continue
    }

    out += ch
    i++
  }
  return out
}

export const REMARK_PLUGINS_NOTE = 'remarkGfm + remarkMath; see markdown.tsx'
