/**
 * Spill an over-budget tool result into the Agent workspace.
 *
 * The Host's own tool-result retention writes to a private temp root; that is
 * readable but not where the model expects to look, and the task that produced
 * this module had to parse it through a shell heredoc. This helper puts the
 * full JSON under `<session workspace>/.dsh/spill/` instead, so the ordinary
 * `read` / `grep` tools can open it directly.
 *
 * Spilling is best effort: callers keep the summary result when the write
 * fails. File names are generated (never caller-supplied) and writes are
 * owner-only.
 *
 * @module @mcl-space/dsh-cloud-plugin/host/result-spill
 */

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Workspace-relative spill directory. */
export const SPILL_DIR = Object.freeze(['.dsh', 'spill'])
/** Directory used when the Host cannot name the session workspace. */
export const FALLBACK_SPILL_DIR = 'dsh-cloud-space-spill'

/**
 * The workspace path of the DSH session that dispatched a Tool call.
 * `exec.agent.session.header.cwd` is what the Agent loop itself uses; the other
 * fields keep a bare test harness working.
 *
 * @param {object} exec tool execution context
 * @returns {string} absolute path, or `''`
 */
export function workspaceOf(exec) {
  const candidates = [
    exec?.agent?.session?.header?.cwd,
    exec?.session?.header?.cwd,
    exec?.cwd,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const path = candidate.trim()
    if (path && isAbsolute(path)) return path
  }
  return ''
}

function safeSegment(value, fallback) {
  const text = String(value ?? '').trim().toLowerCase()
  const cleaned = text.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 48) || fallback
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
}

/**
 * Write the full result and return the locator the model should read.
 *
 * @param {object} options
 * @param {object} options.exec tool execution context (workspace source)
 * @param {object} [options.space] Space summary (`slug` / `id`)
 * @param {string} [options.action] inspect action name, used in the file name
 * @param {string} options.text complete payload to persist
 * @param {number} [options.now] clock override for tests
 * @returns {Promise<{path: string, bytes: number, inWorkspace: boolean, hint: string}>}
 */
export async function spillResult({ exec, space, action = 'inspect', text, now = Date.now() }) {
  const workspace = workspaceOf(exec)
  const dir = workspace ? join(workspace, ...SPILL_DIR) : join(tmpdir(), FALLBACK_SPILL_DIR)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const name = [
    'cloud-space',
    safeSegment(space?.slug || space?.id, 'space'),
    safeSegment(action, 'inspect'),
    stamp(now),
    randomUUID().slice(0, 8),
  ].join('-') + '.json'
  const path = join(dir, name)
  const content = String(text ?? '')
  await writeFile(path, content, { mode: 0o600 })
  const bytes = Buffer.byteLength(content, 'utf8')
  return {
    path,
    bytes,
    inWorkspace: Boolean(workspace),
    hint: 'The full JSON is at this path; open it with read (offset/limit) or grep it. '
      + 'The summary in this result already says which target holds what.',
  }
}
