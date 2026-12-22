import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

/**
 * The panel must not present the cloud's "edit main.mcl" scaffold as if it
 * were the Space's UI, and a static page without `init` must not raise the
 * METHOD_NOT_FOUND action banner.
 *
 * The browser half is a single module-shaped script, so the pure predicate is
 * evaluated from its own source instead of being duplicated in the test.
 */
async function loadBlankSpaceHelper() {
  const source = await readFile(new URL('../client-src/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('// A blank Space is seeded')
  const end = source.indexOf('function isStrongPassword')
  assert.ok(start >= 0 && end > start, 'blank Space helper moved; update this test')
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const factory = new Function(
    'isRecord',
    `${source.slice(start, end)}
return { isBlankSpacePage, BLANK_SPACE_TEXT }`,
  )
  return factory(isRecord)
}

function scaffoldArtifact(text) {
  return {
    script_methods: [],
    local_methods: {},
    ir: {
      node_type: 'container',
      children: [{
        node_type: 'container',
        children: [{
          node_type: 'component',
          component_name: 'page',
          children: [
            { node_type: 'component', component_name: 'heading', textContent: 'test space', children: [] },
            { node_type: 'component', component_name: 'text', textContent: text, children: [] },
          ],
        }],
      }],
    },
  }
}

test('the seeded blank-space scaffold is recognised as empty', async () => {
  const { isBlankSpacePage, BLANK_SPACE_TEXT } = await loadBlankSpaceHelper()
  assert.equal(isBlankSpacePage(scaffoldArtifact(BLANK_SPACE_TEXT)), true)
})

test('real content, a method, or a heading-only page is not treated as empty', async () => {
  const { isBlankSpacePage, BLANK_SPACE_TEXT } = await loadBlankSpaceHelper()
  assert.equal(isBlankSpacePage(scaffoldArtifact('A page the owner wrote')), false)
  assert.equal(isBlankSpacePage({ ...scaffoldArtifact(BLANK_SPACE_TEXT), script_methods: ['init'] }), false)
  assert.equal(isBlankSpacePage({
    script_methods: [],
    local_methods: {},
    ir: {
      node_type: 'component',
      component_name: 'page',
      children: [{ node_type: 'component', component_name: 'heading', textContent: 'Only a heading', children: [] }],
    },
  }), false)
})

test('the built client bundle carries the empty state and the missing-init guard', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('The current space is empty.'))
  assert.ok(source.includes('You can ask Agent to develop or modify this space.'))
  assert.ok(source.includes("isPageInit && error.code === 'METHOD_NOT_FOUND'"))
  assert.ok(source.includes("scriptMethods.has('init')"))
})
