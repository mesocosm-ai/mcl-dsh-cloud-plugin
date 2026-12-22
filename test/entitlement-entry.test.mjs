import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

/**
 * The upgrade entry is a client-side decision. Load the pure helper straight
 * from the panel source so the rule itself is exercised, not just string
 * presence in the generated bundle.
 */
const source = await readFile(new URL('../client-src/client.js', import.meta.url), 'utf8')
const match = source.match(/function shouldShowUpgradeEntry\([\s\S]*?\n}\n/)
assert.ok(match, 'client-src/client.js must define shouldShowUpgradeEntry')
const shouldShowUpgradeEntry = new Function(`${match[0]}; return shouldShowUpgradeEntry;`)()

const paidLimits = (overrides = {}) => ({
  tier: 'plus',
  tier_label: 'Plus',
  max_spaces: 10,
  max_storage_bytes: 1024,
  entitlement_sources: [{ plan_kind: 'space', tier: 'plus' }],
  ...overrides,
})

test('a paid entitlement with room left hides the upgrade entry', () => {
  assert.equal(shouldShowUpgradeEntry(paidLimits(), 3), false)
  assert.equal(shouldShowUpgradeEntry(paidLimits({ entitlement_sources: [], tier: 'max' }), 9), false)
  assert.equal(
    shouldShowUpgradeEntry(
      paidLimits({ entitlement_sources: [], tier: 'max', stacked: true, max_spaces: 50 }),
      12,
    ),
    false,
  )
})

test('a paid entitlement at the quota limit still offers an upgrade', () => {
  assert.equal(shouldShowUpgradeEntry(paidLimits(), 10), true)
  assert.equal(shouldShowUpgradeEntry(paidLimits(), 11), true)
})

test('the free tier offers the upgrade entry before the limit is reached', () => {
  const free = { tier: 'free', tier_label: 'Free', max_spaces: 1, entitlement_sources: [] }
  assert.equal(shouldShowUpgradeEntry(free, 0), true)
  assert.equal(shouldShowUpgradeEntry(free, 1), true)
})

test('the entitlement card gates its upgrade button on that rule', () => {
  const start = source.indexOf('const entitlementCard')
  assert.ok(start >= 0, 'the chooser must build an entitlement card')
  const card = source.slice(start, start + 800)
  assert.match(card, /showUpgradeEntry/)
  assert.match(card, /mcl-cloud-upgrade-link/)
  assert.match(card, /t\('upgradeService'\)/)
})
