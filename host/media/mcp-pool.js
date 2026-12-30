/** Current Host's controlled MCP Client pool. Never dispatched through Agent tools or into an environment-backed child. */
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
let sdkPromise
export async function loadMcpSdk() {
  if (!sdkPromise) sdkPromise = (async () => {
    try { return await import('@modelcontextprotocol/client') } catch {}
    const dirs = [process.env.DSH_INSTALL_DIR, here.includes('/Resources/mesocosm-client/') ? resolve(here, '../../../dsh') : null].filter(Boolean)
    for (const dir of dirs) {
      const file = dir.includes('node_modules') ? resolve(dir, '@modelcontextprotocol/client/dist/index.mjs') : resolve(dir, 'node_modules/@modelcontextprotocol/client/dist/index.mjs')
      if (existsSync(file)) return import(pathToFileURL(file).href)
    }
    throw Object.assign(new Error('当前客户端未提供 @modelcontextprotocol/client v2'), { code: 'MCP_SDK_UNAVAILABLE' })
  })().catch(error => { sdkPromise = undefined; throw error })
  return sdkPromise
}

export class McpPool {
  constructor({ vault, logger, maxConnections = 8 } = {}) { this.vault = vault; this.logger = logger; this.pool = new Map(); this.maxConnections = maxConnections; this.inflight = new Map() }

  async release(key) {
    const hit = this.pool.get(key); if (!hit) return
    this.pool.delete(key)
    try { await hit.client?.close?.() } catch {}
    try { await hit.transport?.close?.() } catch {}
  }

  async releaseConnection(connectionId) { for (const key of [...this.pool.keys()]) if (key.startsWith(`${connectionId}::`)) await this.release(key) }

  async getClient({ connectionId, serverUrl, tokenKind = 'default', tokenProvider, headerName = 'Authorization', clientInfo }) {
    const url = new URL(serverUrl); if (url.protocol !== 'https:') throw Object.assign(new Error('远程 MCP 仅允许 HTTPS'), { code: 'MCP_URL_INVALID' })
    const key = `${connectionId}::${url.href}::${tokenKind}::${headerName.toLowerCase()}`
    if (this.pool.has(key)) return this.pool.get(key)
    if (this.inflight.has(key)) return this.inflight.get(key)
    const connect = async () => {
      const { Client, StreamableHTTPClientTransport } = await loadMcpSdk()
      const token = await tokenProvider()
      if (typeof token !== 'string' || !token) throw Object.assign(new Error('未获取到有效访问令牌或 API Key'), { code: 'AUTH_REQUIRED' })
      const authProvider = { token: async () => { const next = await tokenProvider(); if (!next) throw Object.assign(new Error('访问令牌不可用，请重新授权'), { code: 'AUTH_REQUIRED' }); return next } }
      const requestInit = headerName.toLowerCase() === 'authorization' ? {} : { headers: { [headerName]: token } }
      const transport = new StreamableHTTPClientTransport(url, { authProvider, requestInit })
      const client = new Client(clientInfo || { name: '@mcl-space/media-studio', version: '1.0.0' }, { capabilities: {} })
      try {
        await client.connect(transport)
        const entry = { client, transport, key, serverUrl: url.href, connectionId, connectedAt: Date.now(), tools: null, headerName }
        this.pool.set(key, entry)
        while (this.pool.size > this.maxConnections) await this.release(this.pool.keys().next().value)
        return entry
      } catch (error) {
        try { await transport.close?.() } catch {}
        const status = error?.status || error?.statusCode || error?.data?.status || error?.statusCode
        const message = this.vault.redact(error?.message || String(error))
        throw Object.assign(new Error(`MCP 连接失败：${message}`), { code: status === 401 || status === 403 ? 'AUTH_FAILED' : (error?.code || 'MCP_CONNECT_FAILED'), status: status || undefined })
      }
    }
    const pending = connect(); this.inflight.set(key, pending)
    try { return await pending } finally { this.inflight.delete(key) }
  }

  async listTools(entry, { refresh = false } = {}) {
    if (entry.tools && !refresh) return entry.tools
    const res = await entry.client.listTools({}, { timeout: 30000 })
    entry.tools = Array.isArray(res?.tools) ? res.tools : []
    return entry.tools
  }

  async callTool(entry, name, args = {}, { timeoutMs = 30000 } = {}) {
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name)) throw Object.assign(new Error('MCP 工具名不合法'), { code: 'MCP_TOOL_INVALID' })
    try { return await entry.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs }) }
    catch (error) {
      const status = error?.status || error?.statusCode
      if (status === 401 || status === 403) await this.release(entry.key)
      throw Object.assign(new Error(`MCP 调用失败 (${name})：${this.vault.redact(error?.message || String(error)).slice(0, 350)}`), { code: status === 401 || status === 403 ? 'AUTH_FAILED' : (error?.code || 'MCP_CALL_FAILED'), status: status || undefined })
    }
  }

  size() { return this.pool.size }
  async dispose() { for (const key of [...this.pool.keys()]) await this.release(key) }
}
