/*
 * Preview page harness.  It owns only lifecycle, routing and transport for a
 * preview.  The compiled IR is mounted by the production DOM renderer; state
 * ownership and MCS fallback remain the renderer's responsibility.
 */
import { BrowserRenderSDK } from '../../../mesocosm/mcl_sdk/browser/dist/index.js'
import {
  filterHostVisibleState,
  mergeLocalSharedPatch,
  reconcileSharedWriteBack,
} from '../../../mesocosm/website/lib/space-state-sync.ts'

const boot = window.__MCL_PREVIEW_BOOT__
const host = document.getElementById('mcl-preview-host')
const state = {
  sdk: null,
  route: '/',
  query: {},
  ownership: {},
  shadowState: {},
  artifact: null,
  epoch: 0,
  pendingRpc: 0,
  navigationPending: null,
  lastMutation: Date.now(),
  mutationCount: 0,
  ready: false,
  firstRendered: false,
  error: null,
  errors: [],
  calls: [],
  initDone: false,
  historyDepth: 0,
  destroyed: true,
}
window.__MCL_PREVIEW_STATE__ = state

function rememberError(error, phase) {
  const entry = {
    at: new Date().toISOString(), phase,
    code: String(error?.code || error?.name || 'RUNTIME_ERROR').slice(0, 80),
    message: String(error?.message || error || 'Unknown preview error').slice(0, 300),
  }
  state.errors.push(entry)
  if (state.errors.length > 12) state.errors.shift()
  return entry
}

function canonicalRoute(raw) {
  let value = String(raw || '/').split('?')[0].split('#')[0]
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value) || value.split('/').some(p => p === '..' || p === '.')) {
    return null
  }
  value = value.replace(/\/+$/, '') || '/'
  return Object.prototype.hasOwnProperty.call(boot.pages, value) ? value : null
}

function currentLocation() {
  return { route: state.route, query: { ...state.query } }
}

function logicalUrl(route, query = {}) {
  const params = new URLSearchParams()
  for (const key of Object.keys(query).sort()) {
    if (query[key] !== undefined && query[key] !== null) params.append(key, String(query[key]))
  }
  const q = params.toString()
  if (window.location.protocol === 'file:') return `#${encodeURIComponent(route)}${q ? `?${q}` : ''}`
  return `${boot.appPath}${route === '/' ? '/' : route}${q ? `?${q}` : ''}`
}

function readQuery() {
  const out = {}
  for (const [key, value] of new URL(boot.origin + window.location.pathname + window.location.search).searchParams) out[key] = value
  return out
}

function routeFromLocation() {
  if (window.location.protocol === 'file:') return boot.bootRoute || '/'
  const pathname = window.location.pathname
  if (pathname === boot.appPath || pathname === `${boot.appPath}/`) return '/'
  if (!pathname.startsWith(`${boot.appPath}/`)) return null
  return canonicalRoute(pathname.slice(boot.appPath.length))
}

function destroyMount() {
  state.destroyed = true
  state.epoch += 1
  state.ready = false
  state.firstRendered = false
  state.initDone = false
  const sdk = state.sdk
  state.sdk = null
  if (sdk) {
    try { sdk.destroy() } catch (error) { rememberError(error, 'destroy') }
  }
  host.replaceChildren()
  host.className = 'spaces-viewer-render-host'
  host.removeAttribute('style')
}

const pendingRpc = new Map()
let nextRpcId = 0
window.__mclPreviewResolve = (id, json) => {
  const entry = pendingRpc.get(id)
  if (!entry) return
  pendingRpc.delete(id)
  try { entry.resolve(JSON.parse(json)) } catch { entry.reject({ code: 'RUNTIME_ERROR', message: 'Invalid RPC response' }) }
}
async function rpc(name, body) {
  if (typeof window.__mclPreviewRpcSend !== 'function') throw { code: 'RUNTIME_ERROR', message: 'Preview bridge is unavailable' }
  const id = ++nextRpcId
  return await new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject })
    try { window.__mclPreviewRpcSend(JSON.stringify({ id, name, body })) } catch (error) { pendingRpc.delete(id); reject({ code: 'RUNTIME_ERROR', message: 'Preview bridge rejected the call' }) }
  })
}

function recordCall(entry) {
  state.calls.push({ at: new Date().toISOString(), ...entry })
  if (state.calls.length > 160) state.calls.shift()
}

function stateOwnership() { return state.ownership }

async function callPage(request, epoch) {
  if (state.destroyed || epoch !== state.epoch) {
    return { isSuccess: false, structuredError: { code: 'PREVIEW_EXPIRED', message: 'The page mount was replaced.' }, fallbackActionList: [] }
  }
  const rawName = String(request.methodName || '').trim()
  const isInit = /^(?:self\.)?init(?:\s*\(|$)/.test(rawName)
  const live = typeof state.sdk?.getSyncState === 'function' ? state.sdk.getSyncState() : state.shadowState
  const visible = filterHostVisibleState(live || state.shadowState, stateOwnership())
  const sent = JSON.parse(JSON.stringify(visible))
  const routeAtCall = state.route
  state.pendingRpc += 1
  const started = Date.now()
  try {
    const reply = await rpc('page_action', {
      previewId: boot.previewId, epoch,
      method: rawName, route: routeAtCall, query: { ...state.query }, state: sent,
      args: request.inputParameters || {}, componentId: request.currentComponentId || '',
      componentContext: request.componentContextMap || {},
      originatedFromUserGesture: request.originatedFromUserGesture === true,
      manualPoll: state.manualPoll === request.currentComponentId,
    })
    if (state.destroyed || epoch !== state.epoch || state.route !== routeAtCall) {
      recordCall({ surface: 'runtime', method: rawName, outcome: 'STALE_ROUTE_RESPONSE', ms: Date.now() - started })
      return { isSuccess: false, structuredError: { code: 'STALE_ROUTE_RESPONSE', message: 'Response belonged to a replaced page.' }, fallbackActionList: [] }
    }
    recordCall({
      surface: 'runtime', method: rawName, componentId: request.currentComponentId || '',
      outcome: reply.isSuccess ? 'OK' : (reply.structuredError?.code || 'RUNTIME_ERROR'), ms: Date.now() - started,
    })
    if (!reply.isSuccess) {
      return { isSuccess: false, structuredError: reply.structuredError || { code: 'RUNTIME_ERROR', message: 'Preview runtime rejected the action.' }, fallbackActionList: [] }
    }
    if (isInit) state.initDone = true
    const patch = reply.statePatch || {}
    const dataPatch = reply.spaceDataPatch || {}
    const removedKeys = [...(reply.stateRemovedKeys || []), ...(reply.dataRemovedRoots || [])]
    const reconciled = reconcileSharedWriteBack(patch, removedKeys, stateOwnership(), sent, state.sdk?.getSyncState?.() || sent)
    const applied = { ...reconciled.patch, ...dataPatch }
    const appliedRemoved = reconciled.removedKeys.filter(key => !Object.prototype.hasOwnProperty.call(dataPatch, key))
    for (const key of appliedRemoved) delete applied[key]
    state.shadowState = { ...state.shadowState, ...applied }
    for (const key of appliedRemoved) delete state.shadowState[key]
    state.mutationCount += 1
    return {
      isSuccess: true, returnData: applied, statePatch: applied, stateRemovedKeys: appliedRemoved,
      dataVersion: reply.dataVersion, methodReturnData: reply.methodReturnData ?? null,
      clientActionList: [], fallbackActionList: [],
    }
  } catch (error) {
    rememberError(error, 'invoke')
    recordCall({ surface: 'runtime', method: rawName, outcome: error?.code || 'RUNTIME_ERROR', ms: Date.now() - started })
    if (!isInit) state.error = error
    return { isSuccess: false, structuredError: { code: error?.code || 'RUNTIME_ERROR', message: error?.message || String(error) }, fallbackActionList: [] }
  } finally {
    state.pendingRpc = Math.max(0, state.pendingRpc - 1)

  }
}

async function mountCurrent() {
  const epoch = ++state.epoch
  const artifact = state.artifact
  state.ownership = artifact.state_ownership || {}
  state.shadowState = { ...(artifact.initial_state || {}), ...boot.data }
  state.ready = false
  state.firstRendered = false
  state.error = null
  state.destroyed = false

  const sdk = new BrowserRenderSDK({
    spaceId: boot.previewId,
    contractVersion: boot.runtime.contract_version,
    compatibilityProfileName: 'strict',
    eventDispatch: boot.runtime.event_dispatch,
    renderAdapterType: 'dom',
    enableLocalExpressionEvaluation: true,
    enableFallbackSnapshot: true,
    viewIdentityKeys: ['view_mode'],
    enableStatePatches: true,
    localExecution: 'auto',
    eventArguments: 'scope',
    bridgeExecution: true,
    autoSkeleton: false,
    initialRoutePath: state.route,
    initialRouteQuery: state.query,
    mcsBridge: async ({ method, args, kwargs }) => {
      const callEpoch = epoch
      state.pendingRpc += 1
      const started = Date.now()
      try {
        const reply = await rpc('mcs_bridge', {
          previewId: boot.previewId, epoch: callEpoch, method, route: state.route, query: { ...state.query },
          args: { __mclPositional: Array.isArray(args) ? args : [], ...(kwargs || {}) },
        })
        if (state.destroyed || state.epoch !== callEpoch) return { error: { code: 'STALE_ROUTE_RESPONSE', message: 'Preview page was replaced.' } }
        recordCall({ surface: 'runtime', kind: 'mcs-bridge', method, outcome: reply.isSuccess ? 'OK' : (reply.structuredError?.code || 'RUNTIME_ERROR'), ms: Date.now() - started })
        if (!reply.isSuccess) return { error: { code: reply.structuredError?.code || 'RUNTIME_ERROR', message: reply.structuredError?.message || 'MCS bridge failed' } }
        return { returnData: reply.methodReturnData ?? null, spaceData: reply.spaceDataPatch || undefined }
      } catch (error) {
        rememberError(error, 'mcsBridge')
        return { error: { code: error?.code || 'RUNTIME_ERROR', message: error?.message || String(error) } }
      } finally {
        state.pendingRpc = Math.max(0, state.pendingRpc - 1)

      }
    },
    onLocalStatePatch: event => {
      state.shadowState = mergeLocalSharedPatch(state.shadowState, event.patch, event.removedKeys, stateOwnership())
      state.mutationCount += 1
      recordCall({ surface: 'browser', method: event.method, outcome: 'OK', purity: event.purity })
    },
    navigationAdapter: {
      navigate: target => {
        if (state.destroyed || epoch !== state.epoch) return
        if (target.back) { void goBack(); return }
        const route = canonicalRoute(target.path)
        if (!route) { state.error = { code: 'ROUTE_NOT_FOUND', message: 'This route is not present in the fixed preview revision.' }; return }
        void changeRoute(route, target.query || {}, target.replace === true)
      },
    },
    serviceBridgeAdapter: { call: request => callPage(request, epoch) },
    onFirstRender: () => { if (epoch === state.epoch) state.firstRendered = true },
  })
  state.sdk = sdk
  await sdk.loadSource({
    mclSourceText: JSON.stringify(artifact.ir),
    initialStateData: state.shadowState,
    pageNamespace: artifact.page_namespace,
    styleText: artifact.style_text || '',
    pollManifests: (artifact.poll_manifests || []).map(m => ({ ...m, auto_start: false })),
    serverDataKeys: [],
    initialDataVersion: boot.dataVersion || 1,
    flowIrVersion: artifact.flow_ir_version,
    localMethods: artifact.local_methods,
    stateOwnership: artifact.state_ownership,
    methodInputs: artifact.method_inputs,
  })
  if (state.destroyed || epoch !== state.epoch) return
  host.replaceChildren()
  await sdk.mountToContainer(host)
  if (state.destroyed || epoch !== state.epoch) return
  sdk.setRoute(state.route, state.query)
  try { sdk.setDataPhase('ready') } catch {}
  state.ready = true
  performance.mark('mcl-preview-mounted')
  let initResult
  try { initResult = await sdk.triggerAction({ componentId: '__page_init__', eventName: 'init' }) } catch (error) { initResult = { _error: { code: error?.code || 'RUNTIME_ERROR', message: String(error) } } }
  if (initResult?._error && initResult._error.code !== 'METHOD_NOT_FOUND' && epoch === state.epoch) {
    state.error = initResult._error
    rememberError(initResult._error, 'init')
  }
  if (epoch === state.epoch) state.initDone = true
  performance.mark('mcl-preview-init-settled')
}

async function changeRoute(route, query = {}, replace = false) {
  if (state.navigationPending) await state.navigationPending.catch(() => {})
  const normalized = canonicalRoute(route)
  const work = (async () => {
    if (!normalized) throw Object.assign(new Error(`Unknown preview route: ${route}`), { code: 'ROUTE_NOT_FOUND' })
    const cleanQuery = {}
    for (const key of Object.keys(query).sort()) cleanQuery[key] = String(query[key])
    // No retained pages or cross-route cache: each navigation starts from a
    // fresh mount and the page's real init path.
    destroyMount()
    state.route = normalized
    state.query = cleanQuery
    state.artifact = boot.pages[normalized]
    if (!state.artifact) throw Object.assign(new Error(`Unknown preview route: ${route}`), { code: 'ROUTE_NOT_FOUND' })
    state.historyDepth = replace ? state.historyDepth : state.historyDepth + 1
    const method = replace ? 'replaceState' : 'pushState'
    window.history[method]({ mclPreview: true, depth: state.historyDepth, route: normalized, query: cleanQuery }, '', logicalUrl(normalized, cleanQuery))
    state.navigationPending = (async () => {
      try { await mountCurrent() } catch (error) {
        rememberError(error, 'mount')
        state.error = { code: 'RUNTIME_ERROR', message: error?.message || String(error) }
      }
    })()
    await state.navigationPending
    state.navigationPending = null

  })()
  state.navigationPending = work
  try { await work } finally { if (state.navigationPending === work) state.navigationPending = null }
}

function goBack() {
  if (state.navigationPending) return Promise.resolve({ navigated: false, reason: 'BUSY' })
  if (!(state.historyDepth > 0)) return Promise.resolve({ navigated: false, reason: 'NO_PRIOR_ROUTE' })
  window.history.back()
  return new Promise(resolve => {
    const timeout = setTimeout(() => resolve({ navigated: false, reason: 'BACK_TIMEOUT' }), Math.min(14000, boot.toolTimeoutMs || 15000))
    window.addEventListener('popstate', () => { clearTimeout(timeout); resolve({ navigated: true }) }, { once: true })
  })
}

function navigateFromAgent(target) {
  const route = canonicalRoute(target?.route || '/')
  if (!route || target?.replace !== undefined && typeof target.replace !== 'boolean') {
    return Promise.resolve({ ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'Only compiled routes of this revision are navigable.' } })
  }
  const query = target?.query || {}
  if (typeof query !== 'object' || Array.isArray(query)) return Promise.resolve({ ok: false, error: { code: 'INVALID_ARGS', message: 'query must be a flat string object.' } })
  if (Object.values(query).some(v => typeof v !== 'string')) return Promise.resolve({ ok: false, error: { code: 'INVALID_ARGS', message: 'query values must be strings.' } })
  const p = changeRoute(route, query, target?.replace === true)
  return p.then(() => ({ ok: !state.error, error: state.error || undefined }), error => ({ ok: false, error: { code: error?.code || 'ROUTE_NOT_FOUND', message: error?.message || String(error) } }))
}

async function settle(options = {}) {
  const started = Date.now()
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 6000, 200), 30000)
  const quietMs = Math.min(Math.max(Number(options.quietMs) || 220, 50), 1500)
  if (state.navigationPending) return { stable: false, pendingNavigation: true, route: state.route, query: state.query, mutationCount: state.mutationCount }
  if (state.pendingRpc > 0) return { stable: false, pendingRpc: state.pendingRpc, route: state.route, query: state.query, mutationCount: state.mutationCount }
  let stable = false
  while (Date.now() - started <= timeoutMs) {
    if (state.navigationPending) return { stable: false, pendingNavigation: true, route: state.route, query: state.query, mutationCount: state.mutationCount }
    const sdk = state.sdk
    if (!sdk || !state.ready || state.pendingRpc > 0) return { stable: false, pendingRpc: state.pendingRpc, route: state.route, query: state.query, mutationCount: state.mutationCount }
    const remaining = Math.max(90, timeoutMs - (Date.now() - started))
    let capture
    try { capture = await sdk.waitForStableViewSnapshot({ quietMs, timeoutMs: Math.min(remaining, 1800), sampleMs: 40 }) } catch (error) {
      rememberError(error, 'settle'); state.error ||= { code: 'RUNTIME_ERROR', message: error?.message || String(error) }; break
    }
    if (sdk !== state.sdk) continue
    if (capture.stable && state.pendingRpc === 0 && !state.navigationPending && state.sdk?.getDataPhase?.() !== 'loading') {
      stable = !state.error && !state.errors.some(e => e.phase === 'window' || e.phase === 'promise')
      break
    }
  }
  let environment = null
  if (stable) {
    try {
      await document.fonts.ready
      const images = Array.from(host.querySelectorAll('img'))
      await Promise.all(images.map(img => img.complete ? Promise.resolve() : new Promise(resolve => {
        const timer = setTimeout(resolve, 900); img.addEventListener('load', () => { clearTimeout(timer); resolve() }, { once: true }); img.addEventListener('error', () => { clearTimeout(timer); resolve() }, { once: true })
      })))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    } catch {}
    environment = {
      fontsStatus: document.fonts.status,
      fonts: Array.from(document.fonts).filter(f => f.status === 'loaded').slice(0, 12).map(f => ({ family: f.family, status: f.status })),
      images: Array.from(host.querySelectorAll('img')).slice(0, 32).map(img => ({ src: String(img.currentSrc || img.src || '').replace(boot.token, '<capability-redacted>').slice(0, 180), complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight })),
    }
  }
  return {
    stable, timedOut: !stable, mutationCount: state.mutationCount,
    elapsedMs: Date.now() - started,
    route: state.route, query: state.query,
    ready: state.firstRendered && state.ready, firstRender: state.firstRendered, initDone: state.initDone,
    pendingRpc: state.pendingRpc, navigationPending: Boolean(state.navigationPending),
    dataPhase: state.sdk?.getDataPhase?.() || 'unavailable',
    localExecution: state.sdk?.getLocalExecutionStats?.() || null,
    pollStates: state.sdk?.getSnapshot?.().pollRuntimeMap || {},
    rendererDiagnostics: state.sdk?.getDiagnosticsList?.().slice(-12) || [],
    error: state.error, errors: state.errors.slice(-8), calls: state.calls.slice(-24), environment,
    history: { length: window.history.length, depth: state.historyDepth },
  }
}

window.__preview = {
  navigate: navigateFromAgent,
  back: goBack,
  forward: () => {
    if (state.navigationPending) return Promise.resolve({ navigated: false, reason: 'BUSY' })
    window.history.forward()
    return new Promise(resolve => {
      const timeout = setTimeout(() => resolve({ navigated: false, reason: 'FORWARD_TIMEOUT' }), Math.min(14000, boot.toolTimeoutMs || 15000))
      window.addEventListener('popstate', () => { clearTimeout(timeout); resolve({ navigated: true }) }, { once: true })
    })
  },
  runPoll: async name => {
    if (!state.sdk || !state.ready) return { ok: false, error: 'not ready' }
    // Only a name present in this revision's registered paused manifests can
    // advance. PollManager.runOnce silently ignores unknown names; never turn
    // that no-op into an apparent successful tick.
    const known = Object.prototype.hasOwnProperty.call(state.sdk.getSnapshot?.().pollRuntimeMap || {}, name)
    if (!known) return { ok: false, error: 'UNKNOWN_POLL' }
    state.manualPoll = `poll:${name}`
    try { await state.sdk.runPollOnce(name); return { ok: true } } catch (error) { return { ok: false, error: String(error?.message || error) } } finally { state.manualPoll = null }
  },
  settle,
  reload: () => changeRoute(state.route, state.query, true),
  waitFor: async (predicate, timeoutMs) => {
    const started = Date.now()
    const limit = Math.min(Math.max(Number(timeoutMs) || 3000, 50), 12000)
    while (Date.now() - started <= limit) {
      if (state.navigationPending) await state.navigationPending.catch(() => {})
      let matched = false
      try { matched = Boolean(predicate(state)) } catch { matched = false }
      if (matched) return { matched: true, elapsedMs: Date.now() - started }
      await new Promise(r => setTimeout(r, 35))
    }
    return { matched: false, elapsedMs: Date.now() - started }
  },
  state,
  logicalLocation: currentLocation,
}

async function bootPreview() {
  const route = routeFromLocation()
  const query = window.location.protocol === 'file:' ? { ...(boot.bootQuery || {}) } : readQuery()
  state.route = route || '/'
  state.query = query
  window.history.replaceState({ mclPreview: true, depth: 0, route: state.route, query }, '', logicalUrl(state.route, query))
  if (!route) {
    state.error = { code: 'ROUTE_NOT_FOUND', message: 'Initial route does not exist in the fixed preview revision.' }
    return
  }
  state.artifact = boot.pages[route]
  try { await mountCurrent() } catch (error) { rememberError(error, 'boot'); state.error = { code: error?.code || 'RUNTIME_ERROR', message: error?.message || String(error) } }
}

window.addEventListener('popstate', event => {
  const route = window.location.protocol === 'file:' ? canonicalRoute(window.history.state?.route || boot.bootRoute) : routeFromLocation()
  const depth = Number(window.history.state?.depth)
  if (Number.isFinite(depth)) state.historyDepth = depth
  if (!route) {
    state.error = { code: 'ROUTE_NOT_FOUND', message: 'History entry is outside this preview.' }
    return
  }
  const work = (async () => {
    destroyMount()
    state.route = route
    state.query = { ...(window.history.state?.query || {}) }
    state.artifact = boot.pages[route]
    state.error = null
    try { await mountCurrent() } catch (error) {
      rememberError(error, 'history'); state.error = { code: error?.code || 'RUNTIME_ERROR', message: error?.message || String(error) }
    }
    state.navigationPending = null
    performance.mark('mcl-preview-history-mounted')
  })()
  state.navigationPending = work
})
window.addEventListener('error', event => {
  const entry = rememberError({ code: 'RUNTIME_ERROR', message: event.message || String(event.error || 'Window error') }, 'window')
  if (!state.error) state.error = entry
})
window.addEventListener('unhandledrejection', event => {
  const entry = rememberError({ code: 'RUNTIME_ERROR', message: String(event.reason?.message || event.reason || 'Unhandled rejection') }, 'promise')
  if (!state.error) state.error = entry
})
void bootPreview().catch(error => {
  state.error = { code: error?.code || 'RUNTIME_ERROR', message: String(error?.message || error) }
  rememberError(state.error, 'boot')
})
