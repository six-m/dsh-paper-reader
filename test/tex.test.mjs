import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeTexDelimiters } from '../src/client/tex.js'

const n = normalizeTexDelimiters

test('inline and display backslash delimiters normalize for remark-math', () => {
  assert.equal(n('欧拉公式 \\(e^{i\\pi}+1=0\\) 很优雅。'), '欧拉公式 $e^{i\\pi}+1=0$ 很优雅。')
  assert.equal(n('  \\( x^2 + y^2 \\)  '), '  $x^2 + y^2$  ')
  assert.equal(n('\\[\\frac{a}{b}\\]'), '$$\n\\frac{a}{b}\n$$')
  assert.equal(n('前文\n\\[\n\\sum_{i=1}^n i\n\\]\n后文'), '前文\n\n$$\n\\sum_{i=1}^n i\n$$\n\n后文')
  assert.equal(n('A \\[x\\] B'), 'A \n\n$$\nx\n$$\n\n B')
  assert.equal(n('\\[a\n\nb\\]'), '$$\na\n\nb\n$$')
})

test('existing dollar math is copied verbatim', () => {
  const inline = 'Keep $a+\\(b\\)$ and $$x_1 + y_1$$ exactly.'
  assert.equal(n(inline), inline)
  const block = 'Before\n$$\n\\begin{aligned}a&=b\\\\c&=d\\end{aligned}\n$$\nAfter \\(z\\)'
  assert.equal(n(block), 'Before\n$$\n\\begin{aligned}a&=b\\\\c&=d\\end{aligned}\n$$\nAfter $z$')
  // Escaped dollars are not math delimiters.
  assert.equal(n('cost \\$5, and \\(x\\)'), 'cost \\$5, and $x$')
})

test('fenced code blocks are skipped including their closing detection', () => {
  const backtick = '```tex\n\\(not math\\)\n\\[nor this\\]\n```\n\\(real\\)'
  assert.equal(n(backtick), '```tex\n\\(not math\\)\n\\[nor this\\]\n```\n$real$')
  const tilde = '~~~\n\\(still code\\)\n~~~\n\\(x\\)'
  assert.equal(n(tilde), '~~~\n\\(still code\\)\n~~~\n$x$')
  // A four-backtick fence needs at least four on the closer; three do not close it.
  const nested = '````md\n```\n\\(inside\\)\n```\n\\(still inside\\)\n````\n\\(outside\\)'
  assert.equal(n(nested), '````md\n```\n\\(inside\\)\n```\n\\(still inside\\)\n````\n$outside$')
  // Unterminated fence stays literal through EOF.
  const unterminated = '```\n\\(unterminated\\)'
  assert.equal(n(unterminated), unterminated)
  // A tilde fence does not close with backticks.
  const mismatch = '~~~\n\\(a\\)\n```\n\\(b\\)'
  assert.equal(n(mismatch), mismatch)
})

test('inline code spans with exact matching backtick run lengths are literal', () => {
  assert.equal(n('Literal `\\(x\\)` but \\(y\\) converts.'), 'Literal `\\(x\\)` but $y$ converts.')
  assert.equal(n('``code with ` and \\(x\\)`` \\(y\\)'), '``code with ` and \\(x\\)`` $y$')
  assert.equal(n('```\\(inline triple\\)``` and \\(z\\)'), '```\\(inline triple\\)``` and $z$')
  // An unmatched single backtick does not swallow the rest of the paragraph.
  assert.equal(n('a ` unmatched and \\(x\\)'), 'a ` unmatched and $x$')
})

test('escaped backslashes and delimiters are copied as pairs', () => {
  assert.equal(n('\\\\(x\\\\)'), '\\\\(x\\\\)')
  assert.equal(n('\\\\(x\\)'), '\\\\(x\\)')
  assert.equal(n('\\\\\\(y\\)'), '\\\\$y$')
  assert.equal(n('a \\\\(b\\\\) c \\(d\\)'), 'a \\\\(b\\\\) c $d$')
  // Three backslashes before the closing parenthesis form the closer; the
  // first two are literal TeX line-break backslashes inside the formula.
  assert.equal(n('\\(x\\\\\\)'), '$x\\\\$')
})

test('invalid or unclosed delimiters survive unchanged', () => {
  for (const raw of [
    'unclosed \\(x+y',
    'unclosed \\[x+y',
    'blank content \\(   \\)',
    'blank display \\[\n\t \\]',
    'inline paragraph break \\(a\n\nb\\) then text',
    'a lone backslash at end \\',
  ]) {
    assert.equal(n(raw), raw, raw)
  }
})

test('link, image and autolink destinations keep literal backslashes', () => {
  assert.equal(n('[paper](https://example.com/a/\\(v1\\))'), '[paper](https://example.com/a/\\(v1\\))')
  assert.equal(n('![fig](assets/\\(v1\\).png)'), '![fig](assets/\\(v1\\).png)')
  assert.equal(n('<https://example.com/a/\\(v1\\)>'), '<https://example.com/a/\\(v1\\)>')
  assert.equal(n('见 https://example.com/a/\\(v1\\) 完'), '见 https://example.com/a/\\(v1\\) 完')
  // Balanced parentheses in a destination do not end the skip early.
  const nested = '[p](https://example.com/a_(b)/\\(c\\) "title")'
  assert.equal(n(nested), nested)
  // Link *text* is prose and still gets formula normalization.
  assert.equal(n('[see \\(x\\)](https://example.com/\\(v1\\))'), '[see $x$](https://example.com/\\(v1\\))')
})

test('mixed notes normalize only real TeX delimiters', () => {
  const source = [
    '# 公式笔记',
    '',
    '行内 \\(\\alpha + \\beta\\)，已有 $c = \\sqrt{a^2+b^2}$，代码 `\\(literal\\)`。',
    '',
    '\\[',
    '\\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V',
    '\\]',
    '',
    '```python',
    's = r"\\(raw string\\)" # \\[ not display \\]',
    '```',
  ].join('\n')
  const result = n(source)
  assert.match(result, /行内 \$\\alpha \+ \\beta\$，已有 \$c = \\sqrt\{a\^2\+b\^2\}\$，代码 `\\\(literal\\\)`。/)
  assert.match(result, /\n\n\$\$\n\\mathrm\{softmax\}.*\n\$\$\n\n/)
  assert.match(result, /s = r"\\\(raw string\\\)" # \\\[ not display \\\]/)
  assert.doesNotMatch(result, /\\\(\\alpha/)
})
