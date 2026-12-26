/** Tiny same-origin client for the Host-owned Paper Reader API. */

export const API_BASE = '/paper-reader/api'

export const HIGHLIGHT_COLORS = Object.freeze({
  yellow: '#ffe16a',
  green: '#b7f7a8',
  pink: '#ffc2d4',
  blue: '#b9dcff',
})

export function endpoint(path, params = {}) {
  const url = new URL(`${API_BASE}${path}`, window.location.origin)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
  }
  return url
}

async function decode(response) {
  const raw = await response.text()
  let parsed = null
  if (raw) {
    try { parsed = JSON.parse(raw) } catch { parsed = null }
  }
  if (!response.ok) {
    const message = parsed && typeof parsed.error === 'string'
      ? parsed.error
      : (raw && raw.length < 300 ? raw : `请求失败（HTTP ${response.status}）`)
    const error: any = new Error(message)
    error.status = response.status
    throw error
  }
  return parsed
}

export async function getJson(path, params) {
  let response
  try {
    response = await fetch(endpoint(path, params), { cache: 'no-store' })
  } catch (error) {
    throw new Error(`无法连接本地插件服务：${error?.message || String(error)}`)
  }
  return decode(response)
}

export async function postJson(path, body, method = 'POST') {
  let response
  try {
    response = await fetch(endpoint(path), {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
  } catch (error) {
    throw new Error(`无法连接本地插件服务：${error?.message || String(error)}`)
  }
  return decode(response)
}

export async function deleteJson(path, params) {
  let response
  try {
    response = await fetch(endpoint(path, params), { method: 'DELETE', cache: 'no-store' })
  } catch (error) {
    throw new Error(`无法连接本地插件服务：${error?.message || String(error)}`)
  }
  return decode(response)
}

export function errorText(error, fallback = '操作失败') {
  return error instanceof Error && error.message ? error.message : fallback
}

export const ACTION_LABELS = Object.freeze({
  explain: '解释',
  translate: '翻译',
  ask: '追问',
  overview: '生成速读',
  outline: '生成大纲',
  auto_highlight: 'AI高亮',
  link_summary: '链接总结',
})

export const OVERVIEW_NOTICE = '已请求生成速读，完成后会写入当前论文的《速读.md》'

export function successNotice(action) {
  if (action === 'overview') return OVERVIEW_NOTICE
  if (action === 'outline') return '已请求生成大纲，完成后会显示在“AI大纲”中'
  if (action === 'auto_highlight') return '已请求 AI高亮，请稍候查看右侧 PDF'
  if (action === 'link_summary') return '已把链接总结请求提交到主对话'
  return `已把${ACTION_LABELS[action] || '操作'}请求提交到主对话`
}
