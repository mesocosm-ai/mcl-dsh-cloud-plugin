/** Gemini Banana native image API. No mcp, no stdio and no max_output_tokens. */
import { httpFailure, addUniqueHit, firstPrompt } from './helpers.js'
import { safeDecodeBase64 } from '../net-safe.js'
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
export const BANANA_MODELS = [
  { id: 'gemini-nano-banana-3', label: 'Nano Banana 3（默认，1K/2K/4K/8K）', default: true, sizes: ['1K','2K','4K','8K'], price_hint_usd: 0.0336, max_duration: 0 },
  { id: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1（多轮/参考图）', sizes: ['1K','2K','4K'], price_hint_usd: 0.0336, max_duration: 0 },
  { id: 'gemini-3.1-flash-lite-image', label: 'Gemini 3.1 Flash Lite Image（轻量）', sizes: ['1K'], price_hint_usd: 0.02, max_duration: 0 },
  { id: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image（文字与细节）', sizes: ['1K','2K','4K'], price_hint_usd: 0.134, max_duration: 0 },
]
export class BananaAdapter {
  constructor({ vault, logger, fetchImpl = fetch }) { this.vault = vault; this.logger = logger; this.fetchImpl = fetchImpl }
  _key(id) { return this.vault.getConnectionSecret(id)?.apiKey || '' }
  async testConnection({ connectionId, region = 'global' }) {
    const key = this._key(connectionId); if (!key) return { ok: false, code: 'KEY_MISSING', error: '尚未配置 Gemini API Key。' }
    if (region !== 'global') return { ok: false, code: 'REGION_INVALID', error: 'Gemini Banana 只使用全球官方地址。' }
    try {
      const res = await this.fetchImpl('https://generativelanguage.googleapis.com/v1beta/models', { headers: { accept: 'application/json', 'x-goog-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(20000) })
      if (!res.ok) return { ok: false, code: res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : `HTTP_${res.status}`, error: `Gemini API ${res.status===401||res.status===403?'Key 校验失败，请检查 Key 与 Generative Language API 是否启用':`返回 HTTP ${res.status}`}` }
      const data = await res.json().catch(() => null); const raw = Array.isArray(data?.models) ? data.models : []
      if (!Array.isArray(data?.models)) return { ok: false, code: 'INVALID_RESPONSE', error: 'Gemini 返回了不可识别的模型列表' }
      // Only intersect with supported names/methods. Account listing is evidence, not a promise of generative access.
      const names = raw.filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.some(x => x === 'generateContent' || x === 'generateImages')).map(m => String(m.name || '').replace(/^models\//, ''))
      const matched = BANANA_MODELS.filter(m => names.includes(m.id))
      if (!matched.length) return { ok: false, code: 'MODEL_UNAVAILABLE', error: '当前 Key 的模型列表中未找到白名单 Banana 图像模型，请检查 Google 账号/项目或区域。', models: [] }
      return { ok: true, models: matched.map(m => m.id), models_detail: matched, account_summary: `Gemini API 鉴权通过，白名单图像模型可用 ${matched.length} 个`, billing_channel: 'Gemini API 额度（你的私钥）', no_charge: true, mcp_tool: 'native_rest' }
    } catch (error) { return { ok: false, code: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR', error: `Gemini API 连接异常：${this.vault.redact(error?.message || String(error)).slice(0,180)}` } }
  }
  buildRequest({ modelId, prompt, negativePrompt, params = {}, references = [] }) {
    const model = modelId || BANANA_MODELS[0].id
    const allowed = BANANA_MODELS.find(m => m.id === model); if (!allowed) throw Object.assign(new Error('Banana 模型不在内置白名单'), { code: 'MODEL_NOT_ALLOWED' })
    const imageConfig = { aspectRatio: params.aspect_ratio || '16:9', imageSize: String(params.image_size || '1K').toUpperCase() }
    if (!/^(1:1|2:3|3:2|3:4|4:3|4:5|5:4|9:16|16:9|21:9)$/.test(imageConfig.aspectRatio)) throw Object.assign(new Error('不支持的画幅'), { code: 'INVALID_PARAM' })
    if (!allowed.sizes.includes(imageConfig.imageSize)) throw Object.assign(new Error(`${model} 不支持该分辨率`), { code: 'INVALID_PARAM' })
    const text = prompt + (negativePrompt ? `\n请避免：${negativePrompt}` : '')
    const input = [{ type: 'text', text }]
    let bytes = 0
    for (const ref of references) {
      if (references.length > 14) break
      if (ref.mimeType && ref.base64) { bytes += Buffer.byteLength(ref.base64, 'base64'); input.push({ type: 'image', mime_type: ref.mimeType, data: ref.base64 }) }
    }
    if (references.length > 14 || bytes >= 14 * 1024 * 1024) throw Object.assign(new Error('参考图上限 14 张、内联合计须小于 14MB'), { code: 'REFERENCE_LIMIT' })
    const body = { model, input, response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: imageConfig.aspectRatio, image_size: imageConfig.imageSize } }
    if (params.previous_interaction_id) { body.previous_interaction_id = String(params.previous_interaction_id); body.store = true }
    return { url: `${GEMINI_BASE}/interactions`, body, imageConfig, model }
  }
  async submit({ connectionId, region = 'global', modelId, prompt, negativePrompt, params = {}, references = [] }) {
    const key = this._key(connectionId); if (!key) throw Object.assign(new Error('尚未配置 Gemini API Key'), { code: 'KEY_MISSING' })
    if (region !== 'global') throw Object.assign(new Error('Gemini Banana 区域必须为全球'), { code: 'REGION_INVALID' })
    const req = this.buildRequest({ modelId, prompt, negativePrompt, params, references })
    const res = await this.fetchImpl(req.url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'x-goog-api-key': key, accept: 'application/json' }, body: JSON.stringify(req.body), signal: AbortSignal.timeout(90000) })
    if (!res.ok) { const raw = await res.text().catch(() => ''); const msg = this.vault.redact(raw.slice(0, 1000)); throw httpFailure('Gemini Banana', res.status, msg) }
    const data = await res.json().catch(() => null); if (!data || typeof data !== 'object') throw Object.assign(new Error('Gemini 返回体不是对象'), { code: 'INVALID_RESPONSE' })
    const images = []; const seen = new Set(); const add = (b64, mime) => { if (typeof b64 !== 'string' || !b64 || seen.has(b64)) return; const buffer = safeDecodeBase64(b64, 50 * 1024 * 1024); images.push({ type: 'image', base64: b64, mimeType: mime || 'image/png', bytes: buffer.length }) }
    if (data.output_image?.type === 'image' || data.output_image?.data) add(data.output_image.data, data.output_image.mime_type || data.output_image.mimeType)
    if (data.output_image?.type === 'image' && data.output_image?.mime_type) add(data.output_image.data, data.output_image.mime_type)
    for (const step of Array.isArray(data.steps) ? data.steps : []) for (const part of Array.isArray(step?.content) ? step.content : []) if (part?.type === 'image') add(part.data, part.mime_type || part.mimeType)
    for (const part of Array.isArray(data.outputs) ? data.outputs : []) if (part?.type === 'image') add(part.data, part.mime_type || part.mimeType)
    if (!images.length) {
      const reason = data.error?.message || data.promptFeedback?.blockReason || data.status || firstPrompt(data.steps || data.outputs, '仅返回文本或安全拦截')
      const err = new Error(`BLOCKED：Gemini 未返回图片（${this.vault.redact(reason).slice(0,140)}）。请调整提示词后重试。`); err.code = 'BLOCKED'; throw err
    }
    return { status: 'succeeded', provider_task_id: data.id || data.responseId || `local-${Date.now()}`, artifacts: images, applied_params: req.imageConfig, usage: data.usage || { images: images.length }, notices: ['图片为原厂返回的 base64，仅在 Host 解码存盘'] }
  }
  async poll() { return { status: 'running' } }
  async cancel() { return { cancelled: false, message: 'Gemini 同步生图由上游处理，取消不保证免扣费。' } }
}
