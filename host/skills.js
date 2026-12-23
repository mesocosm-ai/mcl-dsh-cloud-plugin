/**
 * Bundled authoring skills.
 *
 * The bundle ships `skills/<kebab-name>/SKILL.md` and registers each one into
 * the Harness skill registry on load, so installing `@mcl-space/dsh-cloud-plugin` in
 * a profile is enough to make the cloud authoring instructions reachable by the
 * model. There is no separate skill package and no install step to remember.
 *
 * Registration is optional: a profile without `@deepseek-ai/dsh-skill` never
 * exposes these skills, and a missing or malformed file is reported and skipped
 * instead of failing the plugin.
 *
 * Mirrors `@mcl/dsh-plugin`'s bundled-skill loader so both plugins behave the
 * same way; the two package names never resolve to the same directory.
 *
 * @module @mcl-space/dsh-cloud-plugin/skills
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directory that holds one sub-directory per bundled skill. */
const SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills')

/**
 * @typedef {object} BundledSkill
 * @property {string} name
 * @property {string} description
 * @property {string} [whenToUse]
 * @property {string} content
 * @property {string} path
 * @property {'bundled'} source
 * @property {{ modelInvocable: boolean, userInvocable: boolean }} invocation
 * @property {{ kind: 'directory', path: string }} resourceBase
 */

/**
 * The subset of the Harness skill registry this package needs.
 * @typedef {object} SkillRegistrar
 * @property {(skill: BundledSkill) => unknown} register
 */

function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    if ((first === '"' || first === "'") && trimmed[trimmed.length - 1] === first) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * Split a `SKILL.md` into frontmatter fields and the instruction body.
 * Only the flat `key: value` shape this package ships is supported; anything
 * else stays in the body.
 *
 * @param {string} source
 * @returns {{ frontmatter: Record<string, string | boolean>, content: string }}
 */
export function parseSkillFile(source) {
  const text = String(source).replace(/\r\n/g, '\n')
  /** @type {Record<string, string | boolean>} */
  const frontmatter = {}
  if (!text.startsWith('---\n')) return { frontmatter, content: text.trim() }

  const end = text.indexOf('\n---', 4)
  if (end === -1) return { frontmatter, content: text.trim() }

  const block = text.slice(4, end)
  const content = text.slice(text.indexOf('\n', end + 1) + 1).trim()

  for (const line of block.split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
    if (match === null) continue
    const [, rawKey, rawValue] = match
    const value = unquote(rawValue)
    if (rawKey === 'name') frontmatter.name = value
    else if (rawKey === 'description') frontmatter.description = value
    else if (rawKey === 'whenToUse') frontmatter.whenToUse = value
    else if (rawKey === 'disable-model-invocation') frontmatter.disableModelInvocation = value === 'true'
  }
  return { frontmatter, content }
}

/**
 * Read every bundled skill from `skills/`.
 * Invalid entries are skipped with a warning instead of failing the plugin.
 *
 * @param {string} [root]
 * @returns {BundledSkill[]}
 */
export function bundledSkills(root = SKILLS_ROOT) {
  if (!existsSync(root)) return []
  /** @type {BundledSkill[]} */
  const skills = []
  for (const entry of readdirSync(root).sort()) {
    const directory = join(root, entry)
    if (!statSync(directory).isDirectory()) continue
    const file = join(directory, 'SKILL.md')
    if (!existsSync(file)) {
      console.warn(`mcl-cloud-space: skill directory ${entry} has no SKILL.md`)
      continue
    }
    const { frontmatter, content } = parseSkillFile(readFileSync(file, 'utf8'))
    const name = typeof frontmatter.name === 'string' ? frontmatter.name : entry
    if (name !== entry) console.warn(`mcl-cloud-space: skill ${entry} declares the name "${name}"`)
    if (typeof frontmatter.description !== 'string' || frontmatter.description === '') {
      console.warn(`mcl-cloud-space: skill ${entry} has no description; skipped`)
      continue
    }
    if (content === '') {
      console.warn(`mcl-cloud-space: skill ${entry} has no instruction body; skipped`)
      continue
    }
    skills.push({
      name,
      description: frontmatter.description,
      ...(typeof frontmatter.whenToUse === 'string' ? { whenToUse: frontmatter.whenToUse } : {}),
      content,
      path: file,
      source: 'bundled',
      invocation: {
        modelInvocable: frontmatter.disableModelInvocation !== true,
        userInvocable: true,
      },
      resourceBase: { kind: 'directory', path: directory },
    })
  }
  return skills
}

/**
 * Register every bundled skill into a skill registry.
 *
 * @param {SkillRegistrar} service
 * @param {string} [root]
 * @returns {(() => void)[]} Disposers returned by the registry, one per skill.
 */
export function registerBundledSkills(service, root = SKILLS_ROOT) {
  /** @type {(() => void)[]} */
  const disposers = []
  for (const skill of bundledSkills(root)) {
    const dispose = service.register(skill)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}

export { SKILLS_ROOT }
