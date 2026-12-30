/**
 * Local preset & connection registry (non-secret metadata only).
 * Stored on local disk (0600), NEVER in Cloud Space db.
 * Model configuration rows in Cloud Space `models` only carry connection_id + preset reference.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { BANANA_MODELS } from '../providers/banana.js'
import { SEEDANCE_MODELS } from '../providers/seedance.js'
import { KLING_MODELS } from '../providers/kling.js'

export const PROVIDER_PRESETS = [
  {
    id: 'banana',
    name: 'Gemini Banana',
    provider: 'banana',
    providers_label: 'Google Gemini',
    capabilities: ['image'],
    modes: ['text_to_image', 'image_to_image'],
    access_modes: [
      { value: 'api_key_rest', label: 'Gemini API Key（自备原厂 Key · 扣 API 额度）' },
    ],
    default_access_mode: 'api_key_rest',
    regions: [{ value: 'global', label: '全球（generativelanguage.googleapis.com）' }],
    default_region: 'global',
    models: BANANA_MODELS,
    supports_seed: false,
    supports_negative: false,
    supports_reference: true,
    max_references: 14,
    notes: '默认 gemini-nano-banana-3；透明背景需 png。不支持 seed 复现，不支持生视频。密钥只存本机钥匙串保护的加密库。',
  },
  {
    id: 'seedance',
    name: 'Seedance（火山方舟）',
    provider: 'seedance',
    providers_label: 'Volcengine Ark',
    capabilities: ['video'],
    modes: ['text_to_video', 'image_to_video', 'first_last_frame'],
    access_modes: [
      { value: 'api_key_rest', label: '火山方舟 API Key（按量计费 / 资源包）' },
      { value: 'agent_plan_mcp', label: 'Agent Plan 专属 Key（官方远程 MCP）' },
    ],
    default_access_mode: 'api_key_rest',
    regions: [{ value: 'cn', label: '国内（ark.cn-beijing.volces.com）' }, { value: 'intl', label: '海外 BytePlus' }],
    default_region: 'cn',
    models: SEEDANCE_MODELS,
    supports_seed: false,
    supports_negative: false,
    supports_reference: true,
    max_references: 8,
    supports_audio: true,
    notes: '国内开通门槛：账户余额 > 200 元或 ≥ 200 元资源包。首尾帧/首帧自动强制 adaptive 画幅；结果链接 24h 有效，成功立即转存到本机媒体库。',
  },
  {
    id: 'kling',
    name: 'Kling（可灵）',
    provider: 'kling',
    providers_label: 'Kling AI',
    capabilities: ['image', 'video'],
    modes: ['text_to_image', 'image_to_image', 'text_to_video', 'image_to_video'],
    access_modes: [
      { value: 'oauth_mcp', label: 'OAuth 登录可灵账号（扣灵感值 · 复用官方 MCP）' },
      { value: 'api_key_rest', label: '开放平台 API Key（扣 API 余额 · 自建适配器）' },
    ],
    default_access_mode: 'oauth_mcp',
    regions: [{ value: 'cn', label: '国内（klingai.com · 国内灵感值钱包）' }, { value: 'intl', label: '国际（kling.ai · 国际钱包）' }],
    default_region: 'cn',
    models: KLING_MODELS,
    supports_seed: false,
    supports_negative: true,
    supports_reference: true,
    max_references: 9,
    notes: '双通道并存：OAuth 走官方 MCP 扣可灵「灵感值」；API Key 走开放平台扣「API 余额」。国内与国际区账号与钱包互相隔离。',
  },
  {
    id: 'midjourney',
    name: 'Midjourney（实验 / 灰度）',
    provider: 'midjourney',
    providers_label: 'Midjourney',
    capabilities: ['image', 'video'],
    modes: ['text_to_image', 'image_to_image', 'image_to_video'],
    access_modes: [
      { value: 'oauth_mcp', label: 'OAuth 登录 Midjourney 官方 MCP（灰度资格检测）' },
    ],
    default_access_mode: 'oauth_mcp',
    regions: [{ value: 'global', label: '全球官方服务' }],
    default_region: 'global',
    models: [
      { id: 'V9', label: '图像 V9（默认）', default: true },
      { id: 'V1', label: '图生视频 V1（5s 起）' },
    ],
    supports_seed: false,
    supports_negative: false,
    supports_reference: true,
    max_references: 4,
    notes: '无公开官方 API。P1 仅做官方 MCP OAuth 资格检测，有权限启用、无权限明确提示。严禁 Discord token/cookie。第三方中转仅作显式开启的非官方选项（默认关闭）。',
  },
]

export class ConnectionRegistry {
  constructor({ vault, oauth, pool, providers, logger, stateDir }) {
    this.vault = vault
    this.oauth = oauth
    this.pool = pool
    this.providers = providers
    this.logger = logger
    const base = stateDir || join(homedir(), 'Library', 'Application Support', 'Mesocosm')
    this.stateRoot = resolve(base, 'media-studio')
    this.file = join(this.stateRoot, 'connections.json')
    this.meta = {}
    this.concurrency = { image: 4, video: 2 }
    this.imageStorageMode = 'space_library' // images into Space files by default
    this.budgetDefaults = { single_task_limit: 0, project_limit: 0 }
    this._load()
  }

  _load() {
    mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8'))
        this.meta = raw.connections || {}
        if (raw.concurrency) this.concurrency = { ...this.concurrency, ...raw.concurrency }
        if (raw.imageStorageMode) this.imageStorageMode = raw.imageStorageMode
        if (raw.budgetDefaults) this.budgetDefaults = { ...this.budgetDefaults, ...raw.budgetDefaults }
      } catch {}
    }
  }

  _save() {
    const tmp = `${this.file}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify({
      version: 1, connections: this.meta,
      concurrency: this.concurrency, imageStorageMode: this.imageStorageMode, budgetDefaults: this.budgetDefaults,
    }, null, 2), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
    chmodSync(this.file, 0o600)
  }

  preset(provider) {
    return PROVIDER_PRESETS.find(p => p.provider === provider || p.id === provider) || null
  }

  _sanitizeMeta(meta, connId) {
    const clean = { ...(meta || {}) }
    // Strip any accidental secret fields before persisting metadata
    for (const k of Object.keys(clean)) {
      if (/key|token|secret|password|authorization/i.test(k) && k !== 'key_hint') delete clean[k]
    }
    return clean
  }

  async list({ includePresets = true } = {}) {
    if (!this.vault.loaded) await this.vault.load()
    const map = new Map()
    for (const preset of PROVIDER_PRESETS) {
      map.set(preset.provider, {
        connection_id: `conn_${preset.provider}_default`,
        provider: preset.provider,
        preset: preset.id,
        label: preset.name,
        access_mode: preset.default_access_mode,
        region: preset.default_region,
        enabled: true,
        verified: false,
        verified_at: 0,
        models: preset.models.map(m => m.id),
        models_detail: preset.models,
        billing_channel: preset.default_access_mode === 'oauth_mcp' ? (preset.provider === 'kling' ? '可灵灵感值' : '官方账号额度') : preset.provider === 'banana' ? 'Gemini API 额度' : preset.provider === 'seedance' ? '火山方舟 API 余额' : 'Midjourney 官方账号',
        budget_limit: 0,
        notes: preset.notes,
      })
    }
    for (const [id, m] of Object.entries(this.meta)) {
      map.set(m.provider, { ...map.get(m.provider), ...m, connection_id: id })
    }
    const rows = []
    for (const entry of map.values()) {
      const secretInfo = this.vault.describeConnection(entry.connection_id)
      const oauthInfo = this.oauth ? this.oauth.status(entry.connection_id) : { has_tokens: false, pending: false }
      const statusLabel = entry.verified ? '已验证'
        : oauthInfo.pending ? '等待 OAuth 授权'
        : secretInfo.configured || oauthInfo.has_tokens ? '已配置凭证（待测试）' : '未配置'
      rows.push({
        ...entry,
        secret: secretInfo,
        oauth: oauthInfo,
        status_label: statusLabel,
        mcp_host_managed: true,
        mcp_executor: '当前 Mesocosm 客户端 Host',
      })
    }
    const result = {
      ok: true,
      client_managed: true,
      environment: 'mesocosm_client_host',
      connections: rows,
      concurrency: this.concurrency,
      image_storage_mode: this.imageStorageMode,
      budget_defaults: this.budgetDefaults,
      mcp_pool_size: this.pool?.size?.() || 0,
    }
    if (includePresets) {
      result.presets = PROVIDER_PRESETS.map(p => ({
        ...p,
        capabilities_label: p.capabilities.map(c => c === 'image' ? '生图' : '生视频').join(' + '),
      }))
    }
    return result
  }

  get(connectionId) {
    return Object.values(this.meta).find(m => m.connection_id === connectionId)
      || (connectionId?.startsWith('conn_') ? {
        connection_id: connectionId,
        provider: connectionId.replace(/^conn_/, '').replace(/_default$/, ''),
        access_mode: PROVIDER_PRESETS.find(p => p.provider === connectionId.replace(/^conn_/, '').replace(/_default$/, ''))?.default_access_mode,
        region: PROVIDER_PRESETS.find(p => p.provider === connectionId.replace(/^conn_/, '').replace(/_default$/, ''))?.default_region,
      } : null)
  }

  getByProvider(provider) {
    return Object.values(this.meta).find(m => m.provider === provider) || this.get(`conn_${provider}_default`)
  }

  async saveConnection(input) {
    if (!this.vault.loaded) await this.vault.load()
    const provider = String(input.provider || '').trim()
    const preset = this.preset(provider)
    if (!preset) throw Object.assign(new Error('仅支持 P1 内置四模型白名单：Banana / Seedance / Kling / Midjourney'), { code: 'PROVIDER_NOT_WHITELISTED' })
    const connectionId = input.connection_id || this.getByProvider(provider)?.connection_id || `conn_${provider}_${Date.now().toString(36)}`
    const prev = this.get(connectionId) || {}
    const accessMode = input.access_mode || prev.access_mode || preset.default_access_mode
    if (!preset.access_modes.some(m => m.value === accessMode)) {
      throw Object.assign(new Error('凭证方式不在该模型白名单内'), { code: 'ACCESS_MODE_INVALID' })
    }
    const next = {
      connection_id: connectionId,
      provider: preset.provider,
      preset: preset.id,
      label: String(input.label || prev.label || preset.name),
      access_mode: accessMode,
      region: input.region || prev.region || preset.default_region,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (prev.enabled ?? true),
      verified: prev.verified || false,
      verified_at: prev.verified_at || 0,
      models: Array.isArray(input.models) && input.models.length ? input.models.slice(0, 20) : (prev.models || preset.models.map(m => m.id)),
      models_detail: preset.models,
      billing_channel: this._billingFor(preset.provider, accessMode),
      budget_limit: Number(input.budget_limit ?? prev.budget_limit ?? 0) || 0,
      notes: String(input.notes || prev.notes || preset.notes),
      third_party_enabled: accessMode === 'third_party_mcp' ? Boolean(input.third_party_enabled) : false,
      third_party_url: accessMode === 'third_party_mcp' ? String(input.third_party_url || '').slice(0, 300) : '',
    }
    // Never store custom third party URL with embedded credentials
    if (next.third_party_url) {
      try {
        const u = new URL(next.third_party_url)
        if (u.username || u.password) throw new Error('url credentials')
      } catch {
        throw Object.assign(new Error('第三方 MCP 地址不能包含内嵌账号或密码，请单独填写 Key'), { code: 'INVALID_URL' })
      }
    }
    this.meta[connectionId] = this._sanitizeMeta(next, connectionId)
    if (input.concurrency || input.image_storage_mode || input.budget_defaults) {
      if (input.concurrency) {
        this.concurrency = {
          image: Math.max(1, Math.min(16, Number(input.concurrency.image || this.concurrency.image))),
          video: Math.max(1, Math.min(8, Number(input.concurrency.video || this.concurrency.video))),
        }
      }
      if (input.image_storage_mode) this.imageStorageMode = String(input.image_storage_mode)
      if (input.budget_defaults) this.budgetDefaults = { ...this.budgetDefaults, ...input.budget_defaults }
    }
    this._save()

    if (input.api_key !== undefined && input.api_key !== '') {
      await this.vault.putConnection(connectionId, { apiKey: String(input.api_key).trim() })
      // Reset verified when key changes so manual "已验证" dropdown is not trusted.
      next.verified = false
      next.verified_at = 0
      this.meta[connectionId] = { ...next }
      this._save()
    }
    if (accessMode === 'third_party_mcp' && input.third_party_api_key) {
      await this.vault.putConnection(`${connectionId}:third`, { apiKey: String(input.third_party_api_key).trim() })
    }
    if (accessMode === 'third_party_mcp' && next.third_party_url) {
      this.providers.midjourney?.setThirdUrl(connectionId, next.third_party_url)
    }
    return { ok: true, connection: (await this.list({ includePresets: false })).connections.find(c => c.connection_id === connectionId) }
  }

  _billingFor(provider, accessMode) {
    if (provider === 'kling') return accessMode === 'oauth_mcp' ? '可灵灵感值（消费版账号）' : '可灵开放平台 API 余额'
    if (provider === 'seedance') return accessMode === 'agent_plan_mcp' ? '火山方舟 Agent Plan 专属额度' : '火山方舟 API 余额 / 资源包'
    if (provider === 'banana') return 'Gemini API Key 额度'
    return accessMode === 'third_party_mcp' ? '第三方中转平台（非官方）' : 'Midjourney 消费版账号'
  }

  async removeConnection(connectionId) {
    this.pool?.releaseConnection(connectionId)
    await this.vault.deleteConnection(connectionId)
    this.oauth?.cancel(connectionId)
    const nextMeta = {}
    for (const [id, m] of Object.entries(this.meta)) if (id !== connectionId) nextMeta[id] = m
    this.meta = nextMeta
    this._save()
    return { ok: true, deleted: connectionId }
  }

  async testConnection(connectionId) {
    const meta = this.get(connectionId)
    if (!meta) return { ok: false, code: 'CONNECTION_NOT_FOUND', error: '连接不存在，请先保存配置。' }
    const adapter = this.providers[meta.provider]
    if (!adapter) return { ok: false, code: 'PROVIDER_UNSUPPORTED', error: '供应商适配器未加载' }
    const result = await adapter.testConnection({
      connectionId,
      accessMode: meta.access_mode,
      region: meta.region,
      customMcpUrl: meta.third_party_url,
    })
    // Persist non-secret verification status to local metadata
    const cleanResult = this.vault.redact(result)
    if (result.ok) {
      const next = { ...meta, verified: true, verified_at: Date.now(), status_text: cleanResult.status_text || '已验证', models: result.models?.length ? result.models : meta.models, verified_models: result.models || [] }
      this.meta[connectionId] = next
      this._save()
    } else {
      const next = { ...meta, verified: false, status_text: cleanResult.status_text || '验证失败' }
      this.meta[connectionId] = next
      this._save()
    }
    const conn = (await this.list({ includePresets: false })).connections.find(c => c.connection_id === connectionId)
    return { ...cleanResult, connection: conn }
  }

  /** Attach runtime references to task-runner for in-flight jobs. */
  attachToRunner(runner) {
    runner._connections = new Map()
    for (const [id, m] of Object.entries(this.meta)) runner._connections.set(id, m)
    runner._enforceVerified = false
    runner.limits.max_image = this.concurrency.image
    runner.limits.max_video = this.concurrency.video
    runner.imageStorageMode = this.imageStorageMode
    const refresh = () => {
      runner._connections = new Map()
      for (const [id, m] of Object.entries(this.meta)) runner._connections.set(id, m)
      runner.limits.max_image = this.concurrency.image
      runner.limits.max_video = this.concurrency.video
      runner.imageStorageMode = this.imageStorageMode
    }
    this._refreshRunner = refresh
  }

  refreshRunner(runner) {
    this.attachToRunner(runner)
  }
}
