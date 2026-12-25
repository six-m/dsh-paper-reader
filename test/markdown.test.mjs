import assert from 'node:assert/strict'
import { readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const compiled = path.join(root, 'test', '.compiled-markdown.mjs')
let Markdown
let NOTE_MARKDOWN_CSS

test.before(async () => {
  await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, 'src/client/markdown.tsx')],
    outfile: compiled,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['react', 'react/jsx-runtime', 'react-dom/server'],
    define: { __KATEX_CSS__: JSON.stringify('/* embedded KaTeX CSS placeholder for unit render */') },
    logLevel: 'silent',
  })
  const mod = await import(`${pathToFileURL(compiled).href}?t=${Date.now()}`)
  Markdown = mod.Markdown
  NOTE_MARKDOWN_CSS = mod.NOTE_MARKDOWN_CSS
})

test.after(async () => { await rm(compiled, { force: true }) })

function render(source) {
  return renderToStaticMarkup(React.createElement(Markdown, { source }))
}

test('Markdown renders GFM structures, safe links and scoped styles', () => {
  const source = [
    '# Heading *em* **strong** ~~gone~~',
    '',
    '> quoted text',
    '',
    '- outer',
    '  - inner',
    '',
    '1. first',
    '2. second',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '---',
    '',
    'Inline `code` and [external](https://example.com) and [anchor](#part).',
    '',
    '| A | B |',
    '| :- | -: |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = 1 < 2',
    '```',
  ].join('\n')
  const html = render(source)
  assert.match(html, /<h1>Heading <em>em<\/em> <strong>strong<\/strong> <del>gone<\/del><\/h1>/)
  assert.match(html, /<blockquote>\s*<p>quoted text<\/p>\s*<\/blockquote>/)
  assert.match(html, /<ul>\s*<li>outer\s*<ul>\s*<li>inner<\/li>\s*<\/ul>\s*<\/li>\s*<\/ul>/)
  assert.match(html, /<ol>[\s\S]*?<li>first<\/li>[\s\S]*?<li>second<\/li>/)
  assert.match(html, /<input type="checkbox" disabled="" checked=""\/>/)
  assert.match(html, /<input type="checkbox" disabled=""\/>/)
  assert.match(html, /<hr\/>/)
  assert.match(html, /<code>code<\/code>/)
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">external<\/a>/)
  assert.match(html, /<a href="#part">anchor<\/a>/)
  assert.match(html, /<div class="paper-reader-table-wrap"><table><thead><tr><th[^>]*>A<\/th><th[^>]*>B<\/th><\/tr><\/thead>/)
  assert.match(html, /<pre><code class="language-js">const x = 1 &lt; 2/)
  assert.match(html, /class="paper-reader-md"/)
  // Scoped CSS uses only real DSH alias tokens plus its own scoped class names.
  const tokens = [...NOTE_MARKDOWN_CSS.matchAll(/--dsw-[a-z0-9-]+/g)].map(match => match[0])
  const allowed = new Set([
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-border-l1', '--dsw-alias-border-l2',
    '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-brand-primary', '--dsw-alias-state-error-primary',
    '--dsw-font-markdown-base',
  ])
  for (const token of tokens) assert.ok(allowed.has(token), `unexpected CSS token ${token}`)
  for (const invalid of ['--dsw-alias-bg-primary', '--dsw-alias-fg-primary', '--dsw-alias-fg-secondary', '--dsw-alias-fg-danger', '--dsw-alias-border-secondary', '--dsw-alias-bg-selected']) {
    assert.equal(NOTE_MARKDOWN_CSS.includes(invalid), false)
  }
})

test('KaTeX renders all four delimiters, table formulas and reports invalid TeX inline', () => {
  const source = [
    '行内 $a^2+b^2=c^2$ 与 \\(\\frac{1}{2}\\) 还有已有 $\\sqrt{2}$。',
    '',
    '\\[',
    '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
    '\\]',
    '',
    '$$',
    '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
    '$$',
    '',
    '| 公式 | 说明 |',
    '| --- | --- |',
    '| $\\sqrt{x}$ | 根号 |',
    '| \\(\\alpha_\\beta\\) | 希腊字母 |',
    '',
    '错误公式：$\\notacommand{x}$',
  ].join('\n')
  const html = render(source)
  assert.ok((html.match(/class="katex"/g) || []).length >= 6, 'expected KaTeX spans for inline, block, existing and table formulas')
  assert.ok((html.match(/class="katex-display"/g) || []).length >= 2, 'expected display math for \\[...\\] and $$...$$')
  assert.match(html, /<td>\s*<span class="katex">/)
  assert.match(html, /katex-error/)
  assert.match(html, /--dsw-alias-state-error-primary|#e5484d/)
  // Raw converted delimiters must not leak as source text.
  assert.equal(html.includes('\\(\\frac'), false)
  // KaTeX keeps the original TeX only in its hidden MathML accessibility
  // annotation; no raw command text is rendered visibly.
  const visibleMarkup = html.replace(/<annotation[\s\S]*?<\/annotation>/g, '')
  assert.equal(visibleMarkup.includes('\\sum_{i=1}'), false)
  assert.equal(visibleMarkup.includes('\\sqrt{2}'), false)
})

test('TeX in fenced or inline code stays literal; raw HTML never becomes active markup', () => {
  const source = [
    'Inline code `\\(x\\)` and ``a ` \\[y\\]`` remain literal.',
    '',
    '```tex',
    '\\(inside fence\\)',
    '```',
    '',
    '<script>window.__pwned = true</script>',
    '',
    '<img src="x" onerror="window.__pwned = true">',
    '',
    'After fence \\(z^2\\) works.',
  ].join('\n')
  const html = render(source)
  assert.match(html, /<code>\\\(x\\\)<\/code>/)
  assert.match(html, /<pre><code class="language-tex">\\\(inside fence\\\)/)
  assert.match(html, /After fence <span class="katex">/)
  assert.equal(html.includes('<script>'), false)
  assert.equal(html.includes('<img'), false)
  // Raw HTML is shown only as escaped text, never as an executable attribute.
  assert.equal(html.includes('onerror="window.__pwned'), false)
  assert.equal(html.includes('__pwned = true</'), false)
  assert.match(html, /&lt;script&gt;/)
})

test('images: remote and data images render, relative local images show a placeholder', () => {
  const html = render('![远程](https://example.com/pic.png)\n\n![协议相对](//cdn.example.com/p.png)\n\n![内嵌](data:image/png;base64,AAAA)\n\n![本地秘密](../../secret.png)')
  assert.match(html, /<img src="https:\/\/example.com\/pic.png" alt="远程" loading="lazy" referrerPolicy="no-referrer"\/>/)
  assert.match(html, /src="\/\/cdn.example.com\/p.png"/)
  assert.match(html, /src="data:image\/png;base64,AAAA"/)
  assert.match(html, /\[图片：本地秘密\]/)
  assert.equal(html.includes('../../secret.png'), false)
  const unsafe = render('[bad](javascript:alert(1))')
  assert.equal(unsafe.includes('javascript:'), false)
})

test('built client is one lazy module with embedded KaTeX assets and external React', async () => {
  const file = path.join(root, 'lib/client.js')
  const info = await stat(file)
  assert.ok(info.size > 9 * 1024 * 1024, 'client should embed engine WASM/worker and fonts')
  const code = await readFile(file, 'utf8')
  assert.ok(code.startsWith('window.__ModuleLoader__.load({id:"@local/dsh-paper-reader",factory(require){var module={exports:{}};var exports=module.exports;'))
  assert.ok(code.endsWith('return module.exports;}});\n'))
  assert.equal(code.includes('sourceMappingURL='), false)
  assert.ok((code.match(/data:font\/woff2;base64,/g) || []).length >= 20, 'KaTeX WOFF2 fonts should be data URLs')
  assert.equal(/url\(["']?fonts\/KaTeX/.test(code), false)
  const externals = [...new Set([...code.matchAll(/require\(["']([^"']+)["']\)/g)].map(match => match[1]))]
  for (const id of externals) assert.ok(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].includes(id), `unexpected external ${id}`)
  assert.ok(externals.includes('react'))
  // No host client primitive package is ever imported.
  assert.equal(code.includes('@deepseek-ai/dsh-client-ui-primitives'), false)
  // Package metadata points to the generated artifact.
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-paper-reader')
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(!pkg.files.includes('node_modules'))
})
