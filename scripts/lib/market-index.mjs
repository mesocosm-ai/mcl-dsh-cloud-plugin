/**
 * Shared helpers for the market index scripts.
 *
 * The index format is owned by `@deepseek-ai/dsh-plugin-market-index`; nothing
 * here re-implements validation.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const DEFAULT_INDEX_URL = 'https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/index.json'

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * Load the format-1 validator, failing with the install command instead of a
 * bare module-resolution error.
 */
export async function loadValidator() {
  try {
    return await import('@deepseek-ai/dsh-plugin-market-index')
  } catch {
    throw new Error(
      'missing @deepseek-ai/dsh-plugin-market-index: run `npm install --ignore-scripts --no-audit --no-fund` first',
    )
  }
}
