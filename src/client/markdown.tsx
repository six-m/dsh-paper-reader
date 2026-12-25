/**
 * Safe, self-contained Markdown + GFM + KaTeX renderer for the right pane.
 * Raw HTML is never rendered; images are limited to remote/data images; every
 * style comes from the notes' scoped CSS or DSH theme tokens.
 */

import React from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { normalizeTexDelimiters } from './tex.js'

declare const __KATEX_CSS__: string

export { normalizeTexDelimiters }

const REMARK_PLUGINS: any = [remarkGfm, remarkMath]
const REHYPE_PLUGINS: any = [[rehypeKatex, {
  throwOnError: false,
  strict: 'ignore',
  errorColor: 'var(--dsw-alias-state-error-primary,#e5484d)',
}]]

function safeHref(href) {
  if (typeof href !== 'string') return undefined
  const trimmed = href.trim()
  if (!trimmed) return undefined
  // react-markdown already applies its default URL transform. Keep the
  // allow-list narrow as a second line of defence for hand-written Markdown.
  if (/^(?:javascript|vbscript|file|data):/i.test(trimmed)) return undefined
  return trimmed
}

function remoteImage(src) {
  if (typeof src !== 'string') return false
  const value = src.trim()
  return /^https?:\/\//i.test(value) || /^\/\//.test(value) || /^data:image\//i.test(value)
}

/**
 * Keep react-markdown's protocol allow-list, with one deliberate exception:
 * embedded data:image payloads are allowed only as image sources. Links with
 * javascript:/data:/vbscript: or other unsafe protocols still lose their href.
 */
function safeUrlTransform(url: string, key: string, node: any) {
  if (key === 'src' && node?.tagName === 'img' && typeof url === 'string' && /^data:image\//i.test(url.trim())) {
    return url
  }
  return defaultUrlTransform(url)
}

const COMPONENTS = {
  a({ node: _node, href, children, ...props }) {
    const safe = safeHref(href)
    if (!safe) return <a {...props}>{children}</a>
    if (safe.startsWith('#')) return <a {...props} href={safe}>{children}</a>
    return <a {...props} href={safe} target="_blank" rel="noopener noreferrer">{children}</a>
  },
  img({ node: _node, src, alt, ...props }) {
    if (!remoteImage(src)) {
      return <span className="paper-reader-image-placeholder" role="img" aria-label={String(alt || '本地图片')}>
        [图片：{String(alt || '')}]
      </span>
    }
    return <img {...props} src={src} alt={String(alt || '')} loading="lazy" referrerPolicy="no-referrer" />
  },
  table({ node: _node, children, ...props }) {
    return <div className="paper-reader-table-wrap"><table {...props}>{children}</table></div>
  },
}

export const NOTE_MARKDOWN_CSS = `
.paper-reader-md {
  min-width: 0;
  max-width: 100%;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-markdown-base, inherit);
  font-size: 13.5px;
  line-height: 1.72;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.paper-reader-md > :first-child { margin-top: 0; }
.paper-reader-md > :last-child { margin-bottom: 0; }
.paper-reader-md h1, .paper-reader-md h2, .paper-reader-md h3,
.paper-reader-md h4, .paper-reader-md h5, .paper-reader-md h6 {
  font-weight: 650;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary);
  margin: 1.05em 0 .48em;
}
.paper-reader-md h1 { font-size: 1.48em; padding-bottom: .28em; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.paper-reader-md h2 { font-size: 1.24em; }
.paper-reader-md h3 { font-size: 1.08em; }
.paper-reader-md h4, .paper-reader-md h5, .paper-reader-md h6 { font-size: 1em; }
.paper-reader-md p { margin: .68em 0; }
.paper-reader-md strong { font-weight: 650; }
.paper-reader-md em { font-style: italic; }
.paper-reader-md del { text-decoration: line-through; color: var(--dsw-alias-label-secondary); }
.paper-reader-md ul, .paper-reader-md ol { margin: .62em 0; padding-left: 1.65em; }
.paper-reader-md ul { list-style: disc outside; }
.paper-reader-md ol { list-style: decimal outside; }
.paper-reader-md li { margin: .22em 0; }
.paper-reader-md li > p { margin: .3em 0; }
.paper-reader-md li::marker { color: var(--dsw-alias-label-secondary); }
.paper-reader-md ul.contains-task-list { padding-left: .35em; }
.paper-reader-md li.task-list-item { list-style: none; }
.paper-reader-md li.task-list-item input[type="checkbox"] {
  margin: 0 .42em 0 0;
  vertical-align: middle;
  accent-color: var(--dsw-alias-brand-primary);
}
.paper-reader-md blockquote {
  margin: .78em 0;
  padding: .38em .8em;
  border-left: 3px solid var(--dsw-alias-brand-primary);
  border-radius: 0 5px 5px 0;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-secondary);
}
.paper-reader-md blockquote > :first-child { margin-top: 0; }
.paper-reader-md blockquote > :last-child { margin-bottom: 0; }
.paper-reader-md a { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.paper-reader-md a:hover { text-decoration: underline; }
.paper-reader-md hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l1); margin: 1.05em 0; }
.paper-reader-md code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: .9em;
  padding: .12em .36em;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.paper-reader-md pre {
  margin: .75em 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  overflow-x: auto;
  max-width: 100%;
  line-height: 1.58;
  tab-size: 2;
}
.paper-reader-md pre code {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: .9em;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.paper-reader-table-wrap {
  display: block;
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  margin: .78em 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 7px;
}
.paper-reader-md table {
  border-collapse: collapse;
  border-spacing: 0;
  width: max-content;
  min-width: 100%;
  max-width: none;
  font-size: .96em;
  line-height: 1.58;
}
.paper-reader-md th, .paper-reader-md td {
  padding: 5px 9px;
  border-right: 1px solid var(--dsw-alias-border-l1);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  text-align: left;
  vertical-align: top;
}
.paper-reader-md th:last-child, .paper-reader-md td:last-child { border-right: 0; }
.paper-reader-md tbody tr:last-child td { border-bottom: 0; }
.paper-reader-md th {
  font-weight: 650;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
  white-space: nowrap;
}
.paper-reader-md img { display: block; max-width: 100%; height: auto; margin: .6em 0; border-radius: 5px; }
.paper-reader-md .paper-reader-image-placeholder {
  display: inline-block;
  max-width: 100%;
  padding: .1em .45em;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: .92em;
}
.paper-reader-md .katex { font-size: 1.08em; color: var(--dsw-alias-label-primary); }
.paper-reader-md .katex-display {
  display: block;
  max-width: 100%;
  margin: .78em 0;
  padding: .22em 0 .32em;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
}
.paper-reader-md .katex-display > .katex { display: inline-block; min-width: max-content; white-space: nowrap; text-align: left; }
.paper-reader-md .katex-error { color: var(--dsw-alias-state-error-primary, #e5484d) !important; }
`

export function Markdown({ source }) {
  const normalized = normalizeTexDelimiters(String(source ?? ''))
  return (
    <>
      <style>{__KATEX_CSS__}</style>
      <style>{NOTE_MARKDOWN_CSS}</style>
      <div className="paper-reader-md" data-paper-reader-markdown="">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={COMPONENTS}
          urlTransform={safeUrlTransform}
        >
          {normalized}
        </ReactMarkdown>
      </div>
    </>
  )
}

export default Markdown
