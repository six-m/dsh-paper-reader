#!/usr/bin/env node
/**
 * Build the right-pane browser artifact as one lazy CJS module understood by
 * DSH's window.__ModuleLoader__. React stays external (the host owns it);
 * KaTeX's CSS and WOFF2 fonts and EmbedPDF's portable engine are embedded.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))

async function inlineKatexCss() {
  const dist = path.join(root, 'node_modules/katex/dist')
  let css = await readFile(path.join(dist, 'katex.min.css'), 'utf8')
  let faces = 0
  css = css.replace(/@font-face\{[^}]*\}/g, (block) => {
    faces++
    const match = /url\(["']?(fonts\/[^)"']+\.woff2)["']?\)\s*format\(["']woff2["']\)/i.exec(block)
    if (!match) throw new Error(`KaTeX @font-face #${faces} has no WOFF2 source: ${block.slice(0, 160)}`)
    return block.replace(/src:[^;}]+/, () => `src:url(data:font/woff2;base64,${woff2Base64(match[1])}) format("woff2")`)
  })
  if (faces < 1) throw new Error('KaTeX CSS contained no @font-face blocks')
  const leftovers = css.match(/url\(["']?fonts\/[^)]+\)/g)
  if (leftovers) throw new Error(`KaTeX CSS still references external fonts: ${leftovers.slice(0, 3).join(', ')}`)
  if (/\.(?:woff|ttf)(?:["')])?\s*(?:format|\})/i.test(css.replace(/data:font\/woff2;base64,[A-Za-z0-9+/=]+/g, ''))) {
    throw new Error('KaTeX CSS still advertises WOFF/TTF fallbacks')
  }
  return { css, faces }
}

// Read fonts lazily so the replacement callback stays synchronous.
const fontCache = new Map()
function woff2Base64(relative) {
  if (!fontCache.has(relative)) {
    // eslint-disable-next-line no-undef
    const file = path.join(root, 'node_modules/katex/dist', relative)
    fontCache.set(relative, readFileSyncCached(file).toString('base64'))
  }
  return fontCache.get(relative)
}

import { readFileSync } from 'node:fs'
function readFileSyncCached(file) {
  return readFileSync(file)
}

const { css: katexCss, faces } = await inlineKatexCss()
if (faces !== 20) console.warn(`[build-client] expected 20 KaTeX font faces, inlined ${faces}`)

const result = await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'src/client/index.tsx')],
  outdir: path.join(root, 'lib'),
  entryNames: 'client',
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022', 'chrome120'],
  conditions: ['browser', 'import', 'default'],
  mainFields: ['browser', 'module', 'main'],
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  define: {
    'process.env.NODE_ENV': '"production"',
    __KATEX_CSS__: JSON.stringify(katexCss),
  },
  minify: false,
  legalComments: 'inline',
  charset: 'utf8',
  logLevel: 'warning',
})

const jsOutputs = result.outputFiles.filter(file => /\.(?:mjs|cjs|js)$/.test(file.path))
if (jsOutputs.length !== 1) {
  throw new Error(`expected exactly one JS output, got: ${result.outputFiles.map(file => file.path).join(', ')}`)
}
const code = jsOutputs[0].text
if (/\brequire\(["']react(?:-dom|\/jsx-runtime)?["']\)/.test(code) === false) {
  // External React is expected for JSX; fail only if it is bundled a second time.
}
if (code.includes('react.production.min.js') || code.includes('ReactCurrentDispatcher')) {
  throw new Error('React appears to have been bundled; keep it external for the DSH module table')
}

const wrapped = [
  `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory(require){var module={exports:{}};var exports=module.exports;`,
  code,
  '\nreturn module.exports;}});\n',
].join('')

const outDir = path.join(root, 'lib')
await mkdir(outDir, { recursive: true })
const outFile = path.join(outDir, 'client.js')
await writeFile(outFile, wrapped, 'utf8')
const size = (await stat(outFile)).size
const hash = createHash('sha256').update(wrapped).digest('hex').slice(0, 12)
console.log(`[build-client] ${path.relative(root, outFile)} ${(size / 1024 / 1024).toFixed(2)} MiB sha256:${hash} (${faces} KaTeX WOFF2 fonts inlined)`)
