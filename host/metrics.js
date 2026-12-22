/**
 * In-memory perf counters for the Cloud Space tab (T6).
 *
 * The panel is a thin client over a same-origin Host bridge; the Host is the
 * only place that sees the *real* request and response bytes, so the numbers
 * that matter (upstream payload, wall time, request count) are measured here.
 * The browser half adds the local-execution split (`local` / `bridged`), which
 * only it can know.
 *
 * Everything is per-plugin-instance, bounded, and never persisted: this is a
 * development instrument, not telemetry.
 */

const INVOKE_LIMIT = 40
const PAGE_LIMIT = 40
const ARTIFACT_LIMIT = 16

export function createMetrics() {
  return {
    invokes: [],
    pages: [],
    counters: {
      invoke: 0,
      bytesUp: 0,
      bytesDown: 0,
      page: 0,
      pageBytesDown: 0,
    },
    artifacts: new Map(),
    artifactHits: 0,
    artifactMisses: 0,
  }
}

export function recordInvoke(metrics, entry) {
  metrics.counters.invoke += 1
  metrics.counters.bytesUp += entry.bytesUp || 0
  metrics.counters.bytesDown += entry.bytesDown || 0
  metrics.invokes.push(entry)
  if (metrics.invokes.length > INVOKE_LIMIT) metrics.invokes.shift()
}

export function recordPage(metrics, entry) {
  metrics.counters.page += 1
  metrics.counters.pageBytesDown += entry.bytesDown || 0
  metrics.pages.push(entry)
  if (metrics.pages.length > PAGE_LIMIT) metrics.pages.shift()
}

/** `key` is `spaceId:route:treeEtag`; a new tree etag is a new entry. */
export function readArtifact(metrics, key) {
  const value = metrics.artifacts.get(key)
  if (value === undefined) {
    metrics.artifactMisses += 1
    return undefined
  }
  // Refresh LRU order.
  metrics.artifacts.delete(key)
  metrics.artifacts.set(key, value)
  metrics.artifactHits += 1
  return value
}

export function cacheArtifact(metrics, key, value) {
  metrics.artifacts.delete(key)
  metrics.artifacts.set(key, value)
  while (metrics.artifacts.size > ARTIFACT_LIMIT) {
    const oldest = metrics.artifacts.keys().next().value
    if (oldest === undefined) break
    metrics.artifacts.delete(oldest)
  }
}

export function metricsSnapshot(metrics) {
  return {
    counters: { ...metrics.counters },
    invokes: metrics.invokes.slice(),
    pages: metrics.pages.slice(),
    artifact_cache: {
      entries: metrics.artifacts.size,
      hits: metrics.artifactHits,
      misses: metrics.artifactMisses,
    },
    limits: {
      invoke: INVOKE_LIMIT,
      page: PAGE_LIMIT,
      artifact: ARTIFACT_LIMIT,
    },
  }
}
