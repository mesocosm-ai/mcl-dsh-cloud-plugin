/** Local-only, authenticated credential vault. No persistence path here accepts a plaintext credential as configuration. */
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const AAD = Buffer.from('mesocosm-media-studio:v1', 'utf8')
const KEYCHAIN_SERVICE = 'im.mesocosm.media-studio.keystore.v1'
const KEYCHAIN_ACCOUNT = 'master-key'
const MAX_VAULT_BYTES = 4 * 1024 * 1024
const NORMALIZED_SECRET_FIELDS = new Set(['apikey','authorization','accesstoken','refreshtoken','secret','clientsecret','password','privatekey','bearertoken','cookie','setcookie','credential','credentials','accesstoken','refreshtoken'])

export function isSecretField(name) {
  return NORMALIZED_SECRET_FIELDS.has(String(name || '').toLowerCase().replace(/[-_]/g, ''))
}

function run(command, args, { input, timeout = 8000 } = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; fail(Object.assign(new Error('system keychain timed out'), { code: 'KEYCHAIN_TIMEOUT' })) }, timeout)
    timer.unref?.()
    child.stdout.on('data', b => { stdout += b.toString('utf8') })
    child.stderr.on('data', b => { stderr = (stderr + b.toString('utf8')).slice(0, 500) })
    child.once('error', e => { clearTimeout(timer); fail(e) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) return ok(stdout)
      fail(Object.assign(new Error('system keychain operation failed'), { code, detail: stderr.replace(/[\r\n]+/g, ' ').slice(0, 120) }))
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** macOS Keychain-backed key provider. The key and credentials are never placed in process env or config. */
export function createSystemKeyProvider({ platform = process.platform, keychainService = KEYCHAIN_SERVICE, account = KEYCHAIN_ACCOUNT } = {}) {
  return {
    async getOrCreate() {
      if (platform !== 'darwin') throw Object.assign(new Error('当前平台没有已配置的系统安全密钥提供器；媒体密钥库已拒绝明文落盘。'), { code: 'KEYCHAIN_UNAVAILABLE' })
      try {
        const found = (await run('/usr/bin/security', ['find-generic-password', '-a', account, '-s', keychainService, '-w'])).trim()
        if (!/^[a-f0-9]{64}$/i.test(found)) throw Object.assign(new Error('系统钥匙串返回的密钥格式无效'), { code: 'KEYCHAIN_INVALID' })
        return Buffer.from(found, 'hex')
      } catch (error) {
        if (error.code !== 44) throw Object.assign(new Error('无法读取系统钥匙串中的媒体密钥保护密钥'), { code: 'KEYCHAIN_UNAVAILABLE' })
      }
      const key = randomBytes(32).toString('hex')
      // `security` accepts the generated KEK on its own argv only, never an upstream provider key.
      await run('/usr/bin/security', ['add-generic-password', '-a', account, '-s', keychainService, '-U', '-w', key])
      return Buffer.from(key, 'hex')
    },
    async delete() {
      if (platform !== 'darwin') return { deleted: false }
      try { await run('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', keychainService]); return { deleted: true } }
      catch (error) { if (error.code === 44) return { deleted: false }; throw Object.assign(new Error('无法删除系统媒体密钥'), { code: 'KEYCHAIN_DELETE_FAILED' }) }
    },
  }
}

function defaultBase() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Mesocosm')
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Mesocosm')
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'Mesocosm')
}

function encodeVariants(value) {
  const forms = new Set([value])
  const encoded = encodeURIComponent(value)
  forms.add(encoded)
  forms.add(encoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()))
  forms.add(encodeURIComponent(encoded))
  forms.add(Buffer.from(value, 'utf8').toString('base64'))
  forms.add(Buffer.from(value, 'utf8').toString('base64url'))
  forms.add(JSON.stringify(value).slice(1, -1))
  return [...forms].filter(x => x && x.length >= 6)
}

/** AES-256-GCM vault in its own 0700 directory; one atomic 0600 encrypted file. */
export class SecretVault {
  constructor({ stateDir, logger, keyProvider } = {}) {
    this.root = resolve(stateDir || defaultBase())
    this.dir = join(this.root, 'media-secrets')
    this.file = join(this.dir, 'secrets.enc')
    this.logger = logger
    this.keyProvider = keyProvider || createSystemKeyProvider()
    this.kek = null
    this.data = { version: 1, connections: {}, tokens: {}, updatedAt: 0 }
    this.knownSecrets = new Set()
    this.loaded = false
    this.loading = null
    this.mutation = Promise.resolve()
  }

  _assertStorage() {
    if (existsSync(this.root)) for (const candidate of [this.root, this.dir]) {
      if (!existsSync(candidate)) continue
      const s = lstatSync(candidate)
      if (s.isSymbolicLink() || !s.isDirectory()) throw Object.assign(new Error('媒体密钥库目录类型异常，已拒绝访问'), { code: 'VAULT_PATH_UNSAFE' })
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
    if (existsSync(this.file)) {
      const s = lstatSync(this.file)
      if (s.isSymbolicLink() || !s.isFile() || s.size > MAX_VAULT_BYTES) throw Object.assign(new Error('媒体密钥库文件类型或大小异常'), { code: 'VAULT_PATH_UNSAFE' })
      if ((s.mode & 0o077) !== 0) chmodSync(this.file, 0o600)
    }
  }

  async ensureKey() {
    if (this.kek) return this.kek
    this._assertStorage()
    const value = await this.keyProvider.getOrCreate()
    if (!Buffer.isBuffer(value) || value.length !== 32) throw Object.assign(new Error('系统密钥保护器未提供 256 位密钥'), { code: 'KEYCHAIN_INVALID' })
    this.kek = Buffer.from(value)
    return this.kek
  }

  _encrypt(plain) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.kek, iv, { authTagLength: 16 })
    cipher.setAAD(AAD)
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
    return { v: 1, alg: 'A256GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') }
  }

  _decrypt(envelope) {
    if (!envelope || envelope.v !== 1 || envelope.alg !== 'A256GCM' || !/^[A-Za-z0-9+/=]+$/.test(envelope.iv || '') || !/^[A-Za-z0-9+/=]+$/.test(envelope.tag || '') || !/^[A-Za-z0-9+/=]+$/.test(envelope.data || '')) throw new Error('invalid envelope')
    const iv = Buffer.from(envelope.iv, 'base64')
    const tag = Buffer.from(envelope.tag, 'base64')
    if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid envelope dimensions')
    const d = createDecipheriv('aes-256-gcm', this.kek, iv, { authTagLength: 16 })
    d.setAAD(AAD); d.setAuthTag(tag)
    return Buffer.concat([d.update(Buffer.from(envelope.data, 'base64')), d.final()])
  }

  async load() {
    if (this.loaded) return this.data
    if (this.loading) return this.loading
    this.loading = (async () => {
      this._assertStorage(); await this.ensureKey()
      if (existsSync(this.file)) {
        try {
          const raw = JSON.parse(readFileSync(this.file, 'utf8'))
          const plain = this._decrypt(raw)
          const parsed = JSON.parse(plain.toString('utf8'))
          if (!parsed || parsed.version !== 1 || typeof parsed.connections !== 'object' || typeof parsed.tokens !== 'object') throw new Error('invalid schema')
          this.data = { version: 1, connections: parsed.connections || {}, tokens: parsed.tokens || {}, updatedAt: parsed.updatedAt || 0 }
        } catch { throw Object.assign(new Error('媒体密钥库解密或完整性校验失败，未重置原密钥库'), { code: 'VAULT_CORRUPT_OR_WRONG_KEY' }) }
      }
      this._rebuild(); this.loaded = true
      return this.data
    })()
    try { return await this.loading } finally { this.loading = null }
  }

  async _persist() {
    await this.ensureKey(); this.data.updatedAt = Date.now()
    const envelope = this._encrypt(Buffer.from(JSON.stringify(this.data), 'utf8'))
    // A unique temporary file inside the protected directory; never a world-readable NamedTemporaryFile.
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' })
      chmodSync(tmp, 0o600); renameSync(tmp, this.file); chmodSync(this.file, 0o600)
    } finally { if (existsSync(tmp)) try { unlinkSync(tmp) } catch {} }
  }

  _rebuild() {
    this.knownSecrets.clear()
    const add = v => { if (typeof v === 'string' && v.trim().length >= 6) for (const x of encodeVariants(v.trim())) this.knownSecrets.add(x) }
    for (const c of Object.values(this.data.connections || {})) add(c?.apiKey)
    for (const t of Object.values(this.data.tokens || {})) for (const k of ['accessToken','refreshToken','clientSecret']) add(t?.[k])
    const keys = [...this.knownSecrets].sort((a, b) => b.length - a.length)
    this._variants = Object.fromEntries([...this.knownSecrets].map(s => [s, s]))
    this._ordered = keys
  }

  _mutate(fn) {
    const next = this.mutation.then(async () => { if (!this.loaded) await this.load(); return fn() })
    this.mutation = next.catch(() => {})
    return next
  }

  async putConnection(connectionId, { apiKey, extra } = {}) {
    return this._mutate(async () => {
      const id = String(connectionId || ''); if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('connection_id 不合法')
      const prev = this.data.connections[id] || {}
      const clean = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : (apiKey === undefined || apiKey === '' ? prev.apiKey || '' : '')
      // Never copy arbitrary extra fields into the encrypted store; only known non-secret routing metadata is held in connections.json.
      this.data.connections[id] = { apiKey: clean, updatedAt: Date.now() }
      await this._persist(); return this.describeConnection(id)
    })
  }

  getConnectionSecret(id) { return this.data.connections?.[id] || null }

  describeConnection(id) {
    const key = this.data.connections?.[id]?.apiKey
    if (!key) return { configured: false, masked_hint: '' }
    return { configured: true, masked_hint: `已配置 ****${key.slice(-4)}` }
  }

  async deleteConnection(id) {
    return this._mutate(async () => {
      const hadSecret = Boolean(this.data.connections?.[id]?.apiKey)
      const hadTokens = Boolean(this.data.tokens?.[id]?.accessToken || this.data.tokens?.[id]?.refreshToken)
      delete this.data.connections[id]; delete this.data.tokens[id]
      await this._persist(); return { deleted: true, had_secret: hadSecret, had_tokens: hadTokens }
    })
  }

  async deleteOAuth(id) { return this._mutate(async () => { delete this.data.tokens[id]; await this._persist(); return { deleted: true } }) }
  async deleteAll() { return this._mutate(async () => {
    this.data.connections = {}; this.data.tokens = {}; this._rebuild()
    if (existsSync(this.file)) { unlinkSync(this.file) }
    return { deleted: true, file_exists: existsSync(this.file), memory_cleared: true }
  }) }

  async saveOAuth(id, bundle) {
    return this._mutate(async () => {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(id))) throw new Error('connection_id 不合法')
      const fields = ['accessToken','refreshToken','tokenType','scope','expiresAt','issuer','tokenEndpoint','clientId','clientSecret','redirectUri','resource']
      const record = { savedAt: Date.now() }
      for (const k of fields) if (bundle?.[k] !== undefined) record[k] = bundle[k]
      if (!record.accessToken) throw new Error('OAuth token bundle is missing accessToken')
      this.data.tokens[id] = record; await this._persist(); return { configured: true }
    })
  }
  getOAuth(id) { return this.data.tokens?.[id] || null }

  redact(value) {
    const ordered = this._ordered || []
    const scrub = text => {
      let out = String(text ?? '')
      for (const s of ordered) if (out.includes(s)) out = out.split(s).join('***REDACTED***')
      return out
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***REDACTED***')
        .replace(/([?&](?:api_key|apikey|key|access_token|refresh_token|client_secret|password)=)[^&#\s"']+/gi, '$1***')
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '***REDACTED***')
        .replace(/\b(?:sk-|AIza)[A-Za-z0-9_-]{16,}\b/g, '***REDACTED***')
        .replace(/((?:x-goog-api-key|x-api-key)\s*[:=]\s*)[^\s,;"'}]+/gi, '$1***REDACTED***')
    }
    const seen = new WeakSet()
    const walk = v => {
      if (typeof v === 'string') return scrub(v)
      if (!v || typeof v !== 'object') return v
      if (seen.has(v)) return '[Circular]'; seen.add(v)
      if (Array.isArray(v)) return v.map(walk)
      const out = {}
      for (const [k, val] of Object.entries(v)) out[k] = isSecretField(k) ? '***REDACTED***' : walk(val)
      return out
    }
    const out = walk(value)
    for (const s of ordered) if (out === s) return '***REDACTED***'
    return out
  }

  assertNoSecretsOutbound(payload, { label = 'cloud-bound payload' } = {}) {
    const values = []
    const scanKeys = (node, depth = 0) => {
      if (depth > 64 || node === null || node === undefined) return
      if (typeof node === 'string') { values.push(node); return }
      if (typeof node !== 'object') return
      if (Array.isArray(node)) { for (const item of node) scanKeys(item, depth + 1); return }
      for (const [k, v] of Object.entries(node)) {
        if (isSecretField(k) && v !== '' && v !== null && v !== undefined && v !== '***REDACTED***' && v !== '[redacted]') throw Object.assign(new Error(`安全拦截：${label} 包含禁止的凭据字段`), { code: 'SECRET_UPLOAD_BLOCKED' })
        scanKeys(v, depth + 1)
      }
    }
    if (typeof payload === 'string') values.push(payload)
    else if (Buffer.isBuffer(payload)) values.push(payload.toString('utf8'))
    else scanKeys(payload)
    const ordered = this._ordered || []
    for (const value of values) {
      for (const s of ordered) if (value.includes(s)) throw Object.assign(new Error(`安全拦截：${label} 含本机已保存的凭据或编码变体`), { code: 'SECRET_UPLOAD_BLOCKED' })
      if (/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(value) || /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/.test(value) || /(?:[?&](?:api_key|apikey|access_token|refresh_token|client_secret)=)[^&#\s"']{4,}/i.test(value) || /\b(?:sk-|AIza)[A-Za-z0-9_-]{16,}\b/.test(value)) {
        throw Object.assign(new Error(`安全拦截：${label} 识别到云端禁止上传的鉴权凭据`), { code: 'SECRET_UPLOAD_BLOCKED' })
      }
    }
    return true
  }
}

export function vaultFingerprint(vault) { return createHash('sha256').update(vault._ordered.join('\0')).digest('hex') }
