import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

/**
 * Create-Space dialog contract.
 *
 * The dialog is plain React inside client-src/client.js, so the shape is pinned
 * by source/bundle assertions: the template picker must stay a real listbox
 * (not a native <select>, which cannot show previews), each option must carry a
 * preview image plus a monogram fallback, and the generated bundle must be
 * rebuilt after a source change.
 */
const source = await readFile(new URL('../client-src/client.js', import.meta.url), 'utf8')
const bundle = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')

test('the template picker is a listbox instead of a native select', () => {
  assert.doesNotMatch(source, /h\('select'/)
  assert.match(source, /role: 'listbox'/)
  assert.match(source, /role: 'option'/)
  assert.match(source, /'aria-selected': active \? 'true' : 'false'/)
  assert.match(source, /onTemplateOptionKeyDown/)
})

test('template options render name, description, preview image and fallback', () => {
  assert.match(source, /template\.previewUrl/)
  assert.match(source, /mcl-cloud-template-thumb-image/)
  assert.match(source, /mcl-cloud-template-thumb-letter/)
  assert.match(source, /mcl-cloud-template-name/)
  assert.match(source, /mcl-cloud-template-desc/)
})

test('both locales carry the template-picker strings', () => {
  for (const key of ['templateListLabel', 'templateCount', 'noTemplateDescription', 'optional']) {
    const occurrences = source.split(`${key}:`).length - 1
    assert.ok(occurrences >= 2, `${key} must exist in zh and en`)
  }
})

test('the generated client bundle carries the redesigned dialog', () => {
  for (const token of [
    'mcl-cloud-template-list',
    'mcl-cloud-template-option',
    'mcl-cloud-create-quota',
    'mcl-cloud-create-inline-error',
  ]) {
    assert.ok(bundle.includes(token), `bundle must include ${token}; rebuild client/client.js`)
  }
})
