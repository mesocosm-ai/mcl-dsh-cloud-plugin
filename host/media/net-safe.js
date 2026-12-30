/** Egress validation for untrusted artifact references and redirects. */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export function isPrivateOrLocalIp(ip) {
  if (!ip) return true
  const family = isIP(ip)
  if (family === 4) {
    const [a,b,c] = ip.split('.').map(Number)
    if (a === 10 || a === 127 || a === 0 || a === 100 && b >= 64 && b <= 127 || a >= 224) return true
    if (a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254) return true
    if (a === 192 && b === 0 && (c === 0 || c === 2) || a === 198 && (b === 18 || b === 19) || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113) return true
    return false
  }
  if (family === 6) {
    const lower = ip.toLowerCase().split('%')[0]
    const hex = lower.split(':')
    if (lower === '::' || lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower)) return true
    // Normalize dotted-quad and IPv4-mapped IPv6; block translation prefixes used for SSRF.
    if (lower.startsWith('::ffff:') || lower.startsWith('0:0:0:0:0:ffff:')) return isPrivateOrLocalIp(lower.replace(/^(?:::ffff:|0:0:0:0:0:ffff:)/, ''))
    if (lower.startsWith('::')) return isPrivateOrLocalIp(lower.replace(/^::/, '').replace(/^ffff:/, '0:0:')) || true
    if (hex.length > 0 && lower.includes('.')) return true
    return false
  }
  return true
}

export async function assertSafeRemoteUrl(rawUrl, { allowLoopback = false, lookupImpl = lookup } = {}) {
  let url
  try { url = new URL(String(rawUrl)) } catch { throw Object.assign(new Error('下载地址不是合法 URL'), { code: 'INVALID_URL' }) }
  if (url.username || url.password) throw Object.assign(new Error('下载地址禁止内嵌凭据'), { code: 'INVALID_URL' })
  const local = url.hostname === '127.0.0.1' || url.hostname === '::1'
  if (url.protocol !== 'https:' && !(local && allowLoopback && url.protocol === 'http:')) throw Object.assign(new Error('媒体下载仅允许 HTTPS（本机回环测试地址除外）'), { code: 'SSRF_BLOCKED' })
  if (local && !allowLoopback) throw Object.assign(new Error('媒体下载不允许指向本机回环地址（SSRF 防护）'), { code: 'SSRF_BLOCKED' })
  if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    if (isPrivateOrLocalIp(url.hostname.replace(/^\[|\]$/g, '')) && !(allowLoopback && local)) throw Object.assign(new Error('媒体下载目标为内网/保留 IP'), { code: 'SSRF_BLOCKED' })
    return url
  }
  let addresses
  try { addresses = await lookupImpl(url.hostname, { all: true, verbatim: true }) } catch { throw Object.assign(new Error('媒体下载域名无法解析'), { code: 'DNS_FAILED' }) }
  if (!Array.isArray(addresses) || !addresses.length) throw Object.assign(new Error('媒体下载域名没有地址'), { code: 'DNS_FAILED' })
  if (addresses.some(e => isPrivateOrLocalIp(e.address))) throw Object.assign(new Error('媒体下载目标解析到内网/保留 IP，已按 SSRF 策略拦截'), { code: 'SSRF_BLOCKED' })
  return url
}

export function sniffMediaType(buffer, expected = 'any') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null
  let type = null
  if (buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) type = { ext:'png', mime:'image/png', kind:'image' }
  else if (buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) type = { ext:'jpg', mime:'image/jpeg', kind:'image' }
  else if (buffer.subarray(0,4).toString('ascii')==='RIFF' && buffer.subarray(8,12).toString('ascii')==='WEBP') type = { ext:'webp', mime:'image/webp', kind:'image' }
  else if (buffer.subarray(0,6).toString('ascii')==='GIF87a' || buffer.subarray(0,6).toString('ascii')==='GIF89a') type = { ext:'gif', mime:'image/gif', kind:'image' }
  else if (buffer.subarray(4,8).toString('ascii')==='ftyp') {
    const brand = buffer.subarray(8,12).toString('ascii')
    if (/qt/i.test(brand)) type = { ext:'mov', mime:'video/quicktime', kind:'video' }
    else if (!/avif|heic|heix|mif1/i.test(brand)) type = { ext:'mp4', mime:'video/mp4', kind:'video' }
  } else if (buffer.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) type = { ext:'webm', mime:'video/webm', kind:'video' }
  if (!type || (expected !== 'any' && type.kind !== expected)) return null
  return type
}

export function safeDecodeBase64(value, maxBytes) {
  const clean = String(value || '').replace(/\s/g, '')
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw Object.assign(new Error('上游返回的 base64 媒体无效'), { code: 'MEDIA_TYPE_INVALID' })
  const buf = Buffer.from(clean, 'base64')
  if (buf.length < 12 || buf.length > maxBytes) throw Object.assign(new Error('base64 媒体为空或超过大小上限'), { code: 'MEDIA_TOO_LARGE' })
  return buf
}

export async function safeFetchBuffer(rawUrl, opts = {}) {
  return (await safeFetchDetailed(rawUrl, opts)).buffer
}

export async function safeFetchDetailed(rawUrl, {
  kind = 'any', maxRedirects = 5, timeoutMs = 120000, allowLoopback = false, allowHttpOrigins = [], maxBytes: customCap, fetchImpl = fetch, lookupImpl = lookup,
} = {}) {
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) throw Object.assign(new Error('重定向检查预算无效'), { code: 'DOWNLOAD_REDIRECT_INVALID' })
  const cap = customCap ?? (kind === 'image' ? 50 * 1024 * 1024 : kind === 'video' ? 1024 * 1024 * 1024 : 128 * 1024 * 1024)
  const allowedOrigins = new Set(['https://127.0.0.1', 'http://127.0.0.1', 'https://localhost', 'http://localhost', ...allowHttpOrigins])
  let current = new URL(String(rawUrl)).href
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.()
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const url = await assertSafeRemoteUrl(current, { allowLoopback: allowedOrigins.has(new URL(current).origin) && (allowLoopback || allowedOrigins.has(new URL(current).origin)), lookupImpl })
      const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: { accept: '*/*' } })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location'); if (!loc) throw Object.assign(new Error('下载重定向缺少地址'), { code: 'DOWNLOAD_REDIRECT_INVALID' })
        if (hop === maxRedirects) throw Object.assign(new Error('媒体下载重定向次数超限'), { code: 'DOWNLOAD_TOO_MANY_REDIRECTS' })
        current = new URL(loc, current).href
        try { await res.body?.cancel?.() } catch {}
        continue
      }
      if (!res.ok) { const code = res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'DOWNLOAD_HTTP_ERROR'; try { await res.body?.cancel?.() } catch {}; throw Object.assign(new Error(`媒体下载失败（HTTP ${res.status}）`), { code, status: res.status }) }
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared > cap) { controller.abort(); try { await res.body?.cancel?.() } catch {}; throw Object.assign(new Error('媒体文件超过大小上限'), { code: 'MEDIA_TOO_LARGE', status: 413 }) }
      const chunks = []; let total = 0; let streamError
      try {
        for await (const chunk of res.body) {
          const b = Buffer.from(chunk); total += b.length
          if (total > cap) { streamError = Object.assign(new Error('媒体文件超过大小上限'), { code: 'MEDIA_TOO_LARGE', status: 413 }); controller.abort(); break }
          chunks.push(b)
        }
      } catch (error) { if (streamError) throw streamError; if (controller.signal.aborted) throw Object.assign(new Error('媒体下载超时或已中止'), { code: 'DOWNLOAD_TIMEOUT' }); throw Object.assign(new Error('媒体下载流读取中断'), { code: 'DOWNLOAD_INTERRUPTED' }) }
      if (streamError) throw streamError
      const buffer = Buffer.concat(chunks, total); const sniff = sniffMediaType(buffer, kind)
      if (!sniff) throw Object.assign(new Error('下载内容与允许的媒体格式不符（已校验文件头）'), { code: 'MEDIA_TYPE_INVALID' })
      return { buffer, ...sniff }
    }
    throw Object.assign(new Error('媒体下载重定向次数超限'), { code: 'DOWNLOAD_TOO_MANY_REDIRECTS' })
  } finally { clearTimeout(timer) }
}

/** Drop query string, fragment and embedded credentials for logs/persistent public references. */
export function stripUrlQuery(rawUrl) {
  try { const u = new URL(String(rawUrl)); if (u.username || u.password) throw new Error(); return `${u.origin}${u.pathname}` }
  catch { return '' }
}
