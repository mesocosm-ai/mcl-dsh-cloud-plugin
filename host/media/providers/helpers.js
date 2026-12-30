/** Strict provider response normalization; untrusted text is never returned as a credential. */
export const isHttpUrl = value => { try { const u = new URL(value); return (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === '::1'))) && !u.username && !u.password } catch { return false } }
export function addUniqueHit(out, value) { if (!out.includes(value)) out.push(value) }

/** Parse v2 CallToolResult content + structuredContent into calls/artifacts without executing instructions in provider text. */
export function parseMcpMediaResult(result) {
  const out = { urls: [], base64Images: [], text: [], json: [], generationId: '', status: '', covers: [], ids: [] }
  const harvest = (value, depth = 0) => {
    if (depth > 24 || value === null || value === undefined) return
    if (typeof value === 'string') {
      if (value.length <= 8192 && isHttpUrl(value)) addUniqueHit(out.urls, value)
      return
    }
    if (Array.isArray(value)) { for (const item of value.slice(0, 80)) harvest(item, depth + 1); return }
    if (typeof value !== 'object') return
    for (const k of ['url','video_url','image_url','imageUrl','videoUrl','download_url','downloadUrl','cdnUrl','cdn_url','uri']) {
      const v = value[k]
      if (typeof v === 'string' && isHttpUrl(v)) addUniqueHit(out.urls, v)
    }
    for (const k of ['generationId','generation_id','taskId','task_id']) {
      const v = value[k]
      if (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(v)) { if (!out.generationId) out.generationId = v; addUniqueHit(out.ids, v) }
    }
    const st = typeof value.status === 'string' ? value.status : typeof value.state === 'string' ? value.state : ''
    if (st && /^(success|fail|error|cancel|complete|queued|pending|running|submitted|succeed)/i.test(st)) out.status = st
    for (const k of ['cover','cover_url','coverUrl','poster','thumbnail_url']) if (typeof value[k] === 'string' && isHttpUrl(value[k])) addUniqueHit(out.covers, value[k])
    for (const [k, v] of Object.entries(value)) {
      if (['api_key','apiKey','authorization','accessToken','refreshToken','access_token','refresh_token'].includes(k)) continue
      if (typeof v === 'string' && v.length > 8192) continue
      harvest(v, depth + 1)
    }
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') { out.json.push(result.structuredContent); harvest(result.structuredContent) }
  if (Array.isArray(result?.content)) for (const item of result.content.slice(0, 50)) {
    if (item?.type === 'image' && typeof item.data === 'string') { out.base64Images.push({ base64: item.data, mime: item.mimeType || 'image/png' }); continue }
    if (item?.type === 'resource_link') { if (typeof item.uri === 'string' && isHttpUrl(item.uri)) addUniqueHit(out.urls, item.uri); continue }
    if (item?.type === 'text' && typeof item.text === 'string') {
      const text = item.text.trim(); if (text.length > 1024 * 1024) continue
      let parsed = null
      try { parsed = JSON.parse(text) } catch {}
      if (parsed && typeof parsed === 'object') { out.json.push(parsed); harvest(parsed) }
      else for (const s of out.text) {}
      if (!parsed) { out.text.push(text.slice(0, 320)); for (const u of text.match(/https:\/\/[^\s"'<>\\)]+/gi) || []) { const clean = u.replace(/[.,;，。]+$/, ''); if (isHttpUrl(clean)) addUniqueHit(out.urls, clean) } }
    }
  }
  return out
}

export function toolError(error, code = 'GENERATION_FAILED') {
  const message = String(error?.message || error || '请求失败')
  const status = error?.status || error?.statusCode
  const auth = status === 401 || status === 403 || error?.code === 'AUTH_FAILED'
  return Object.assign(new Error(message), { code: error?.code || (auth ? 'AUTH_FAILED' : code), status })
}

export function httpFailure(provider, status, detail = '') {
  const codes = status === 401 || status === 403 ? 'AUTH_FAILED' : status === 402 || status === 429 ? 'QUOTA_OR_RATE_LIMIT' : status === 404 ? 'ENDPOINT_OR_MODEL_NOT_FOUND' : `HTTP_${status}`
  const hint = codes === 'AUTH_FAILED' ? '请检查 Key 是否属于该区域且未过期。' : codes === 'QUOTA_OR_RATE_LIMIT' ? '请检查余额、资源包、配额或稍后重试。' : ''
  return Object.assign(new Error(`${provider} 返回 HTTP ${status}：${String(detail).slice(0, 240)} ${hint}`.trim()), { code: codes, status })
}

export function firstPrompt(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value
  const items = Array.isArray(value) ? value : []
  return items.map(x => x?.text || '').join(' ').trim() || fallback
}
