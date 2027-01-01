// e2e/sa-territory-map.spec.ts
//
// McDonald's Territories map (docs/superpowers/plans/2026-11-11-sa-territory-map.md, A8). Two roles:
//   * ADMIN (default storage state): map + store pins, a pin popup naming the SA and "km from home", the Region select
//     narrowing the pins, an SA row's eye hiding/restoring that SA's pins, the SA list and the needs-review list.
//   * SA (the palette SA, e2e/.auth/palette-sa.json): sees only their OWN home marker, "—" for every other SA's km, and no
//     other SA's home coordinates anywhere in the page.
//
// Data: seed-db.mjs section 12 (synthetic 'E2E Terr …' McDonalds stores in Luzon + NCR, two login-less SAs with homes, one
// needs-review store) plus the palette SA's own branch and home. The ids below mirror that section.
//
// IMPORTANT: asserts DOM only (SVG pin paths, `.leaflet-marker-icon` homes, the hidden pin list), never that map tiles
// painted: the CI runner has no guaranteed network, so the basemap images won't load.

import { test, expect as baseExpect, type Page } from './fixtures/test'
import fs from 'fs'
import { createClient } from '@supabase/supabase-js'
import { gotoResilient } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

const expect = baseExpect.configure({ timeout: 20_000 })

const PAGE_URL = '/dashboard/reports/securityassistant/mcdonalds/territories'

// seed-db.mjs section 12 / section 10
const LUZON_SA = 'e2e0e3b0-0000-4000-8000-0000000000a1' // precise home
const METRO_SA = 'e2e0e3b0-0000-4000-8000-0000000000a2' // approximate home
const PALETTE_SA = 'e2e0e3b0-0000-4000-8000-0000000000f1' // the signed-in SA of the SA tests
const detId = (suffix: string) => `e2e0de70-0000-4000-8000-0000000000${suffix}`
const LUZON_1 = detId('b1')
const LUZON_2 = detId('b2') // ~36 km from its SA's home, so no home marker sits on top of the pin
const LUZON_3 = detId('b3') // no SA
const NCR_1 = detId('b4')
const NCR_2 = detId('b5')
const REVIEW_STORE = detId('b6')
const SEEDED_TERR_STORES = 6
const LUZON_SA_NAME = 'E2E Terr SA Luzon'
// Another SA's home latitudes (synthetic): must never reach an SA's page.
const FOREIGN_HOME_COORDS = ['15.4755', '120.5963', '14.6091', '121.0223']

const pins = (page: Page) => page.getByTestId('territory-pin')
const terrPins = (page: Page) => pins(page).filter({ hasText: 'E2E Terr' })
const pinPath = (page: Page, id: string) => page.locator(`path.territory-pin-${id}`)
const popup = (page: Page) => page.locator('.leaflet-popup-content')

async function openMap(page: Page, query = '') {
  await gotoResilient(page, `${PAGE_URL}${query}`, { settle: (p) => p.getByRole('heading', { name: 'Territories', level: 1 }) })
  // The map is a dynamic (ssr:false) import: wait for it, then for the seeded pins to be in the model.
  await expect(page.getByTestId('territory-map')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.leaflet-container')).toBeVisible({ timeout: 30_000 })
}

test.describe('Territory map — admin', () => {
  test('shows the map, a pin per seeded store and the SA homes', async ({ page }) => {
    await openMap(page)
    await expect(terrPins(page)).toHaveCount(SEEDED_TERR_STORES, { timeout: 30_000 })

    // Each store carries its SA's key; the unassigned one and the review store have their own keys.
    const pinFor = (id: string) => page.locator(`[data-testid="territory-pin"][data-store-id="${id}"]`)
    await expect(pinFor(LUZON_1)).toHaveAttribute('data-sa-key', LUZON_SA, { timeout: 15_000 })
    await expect(pinFor(LUZON_2)).toHaveAttribute('data-sa-key', LUZON_SA)
    await expect(pinFor(NCR_1)).toHaveAttribute('data-sa-key', METRO_SA)
    await expect(pinFor(NCR_2)).toHaveAttribute('data-sa-key', METRO_SA)
    await expect(pinFor(LUZON_3)).toHaveAttribute('data-sa-key', 'unassigned')
    await expect(pinFor(REVIEW_STORE)).toHaveAttribute('data-sa-key', 'needs_review')
    await expect(pinFor(REVIEW_STORE)).toHaveAttribute('data-needs-review', 'true')
    await expect(pinFor(LUZON_1)).toHaveAttribute('data-needs-review', 'false')

    // Every pin is a clickable DOM path (SVG renderer), not a canvas dot.
    await expect(pinPath(page, LUZON_2)).toHaveCount(1)

    // SA homes are real DOM markers: the precise home is solid, the approximate one is flagged.
    const home = (id: string) => page.locator(`.leaflet-marker-icon [data-testid="territory-home"][data-sa-id="${id}"]`)
    await expect(home(LUZON_SA)).toHaveAttribute('data-approximate', 'false', { timeout: 15_000 })
    await expect(home(METRO_SA)).toHaveAttribute('data-approximate', 'true')
    await expect(page.locator('.leaflet-marker-icon').filter({ hasText: LUZON_SA_NAME })).toHaveCount(1)
  })

  test('a pin popup names the SA and the straight-line km from home', async ({ page }) => {
    await openMap(page)
    await expect(pinPath(page, LUZON_2)).toHaveCount(1, { timeout: 30_000 })
    await pinPath(page, LUZON_2).click()
    await expect(popup(page)).toContainText('E2E Terr Luzon 2')
    await expect(popup(page)).toContainText(`SA: ${LUZON_SA_NAME}`)
    await expect(popup(page)).toContainText(/\d+\.\d km from home/)
  })

  test('Region select narrows the pins to that area', async ({ page }) => {
    await openMap(page)
    await expect(terrPins(page)).toHaveCount(SEEDED_TERR_STORES, { timeout: 30_000 })
    const before = await pins(page).count()

    await page.getByRole('combobox', { name: 'Region', exact: true }).selectOption('Luzon')
    await expect(page).toHaveURL(/[?&]region=Luzon(&|$)/)
    // 3 Luzon stores stay; the 3 NCR ones (incl. the review store) go.
    await expect(terrPins(page)).toHaveCount(3, { timeout: 30_000 })
    await expect(pins(page).filter({ hasText: 'E2E Terr NCR' })).toHaveCount(0)
    await expect(pins(page).filter({ hasText: 'E2E Terr Luzon' })).toHaveCount(3)
    expect(await pins(page).count()).toBeLessThan(before)
    // The stats follow the filter: no Metro SA row in a Luzon-only view.
    await expect(page.locator(`[data-testid="stats-row"][data-sa-key="${LUZON_SA}"]`)).toHaveCount(1)
    await expect(page.locator(`[data-testid="stats-row"][data-sa-key="${METRO_SA}"]`)).toHaveCount(0)
  })

  test('an eye click hides that SA\'s pins and home; Show all brings them back', async ({ page }) => {
    await openMap(page)
    const luzonPins = page.locator(`[data-testid="territory-pin"][data-sa-key="${LUZON_SA}"]`)
    const luzonHome = page.locator(`[data-testid="territory-home"][data-sa-id="${LUZON_SA}"]`)
    const entry = page.locator(`[data-testid="legend-entry"][data-legend-key="${LUZON_SA}"]`)
    await expect(luzonPins).toHaveCount(2, { timeout: 30_000 })
    await expect(luzonHome).toHaveCount(1)
    await expect(entry).toHaveAttribute('aria-pressed', 'true')

    await entry.click()
    await expect(entry).toHaveAttribute('aria-pressed', 'false')
    await expect(luzonPins).toHaveCount(0)
    await expect(luzonHome).toHaveCount(0)
    // Other SAs are untouched.
    await expect(page.locator(`[data-testid="territory-pin"][data-sa-key="${METRO_SA}"]`)).toHaveCount(2)

    await page.getByRole('button', { name: 'Show all', exact: true }).click()
    await expect(entry).toHaveAttribute('aria-pressed', 'true')
    await expect(luzonPins).toHaveCount(2)
    await expect(luzonHome).toHaveCount(1)
  })

  test('Show lines adds one line per assigned pin with a home', async ({ page }) => {
    await openMap(page)
    await expect(terrPins(page)).toHaveCount(SEEDED_TERR_STORES, { timeout: 30_000 })
    // Pins are paths too; lines/polygons are the interactive paths that are NOT pins.
    const nonPin = page.locator('path.leaflet-interactive:not(.territory-pin-path)')
    await expect(nonPin).toHaveCount(0)
    await page.getByLabel('Show lines').check()
    // 2 Luzon + 2 Metro + the palette SA's one store = at least 5 lines.
    await expect.poll(() => nonPin.count()).toBeGreaterThanOrEqual(5)
    await page.getByLabel('Show lines').uncheck()
    await expect(nonPin).toHaveCount(0)
  })

  test('SA list, unassigned row and needs-review list', async ({ page }) => {
    await openMap(page)
    const row = (id: string) => page.locator(`[data-testid="stats-row"][data-sa-key="${id}"]`)
    await expect(row(LUZON_SA)).toHaveCount(1, { timeout: 30_000 })
    // Admin sees homes, so the SA's distances are real numbers.
    await expect(row(LUZON_SA).getByTestId('avg-km')).toHaveText(/^\d+\.\d km$/)
    await expect(row(LUZON_SA).getByTestId('max-km')).toHaveText(/^\d+\.\d km$/)
    await expect(row(METRO_SA).getByTestId('avg-km')).toHaveText(/^\d+\.\d km$/)
    await expect(page.getByTestId('unassigned-row')).toBeVisible()
    await expect(page.getByTestId('total-row')).toBeVisible()
    await expect(page.getByTestId('territory-summary')).toContainText('need review')

    const review = page.getByTestId('needs-review-list')
    await expect(review).toContainText('E2E Terr Review Store')
    await expect(review).toContainText('not an SA')
  })
})

// ── SA login ──────────────────────────────────────────────────────────────
// The palette SA (seed-db.mjs section 10) supervises exactly one McDonalds branch, which section 12 geocodes, and gets a home.
test.describe('Territory map — SA', () => {
  const SA_STATE = 'e2e/.auth/palette-sa.json'
  function stateHasCookies(): boolean {
    try {
      const state = JSON.parse(fs.readFileSync(SA_STATE, 'utf8')) as { cookies?: unknown[] }
      return Array.isArray(state.cookies) && state.cookies.length > 0
    } catch {
      return false
    }
  }
  test.beforeAll(() => {
    baseExpect(
      !!process.env.E2E_TEST_PALETTE_SA_EMAIL && stateHasCookies(),
      'no signed-in palette SA (E2E_TEST_PALETTE_SA_EMAIL unset, or e2e/.auth/palette-sa.json has no cookies): re-run seed-db.mjs, then the suite',
    ).toBe(true)
  })
  test.use({ storageState: SA_STATE, viewport: { width: 1400, height: 900 } })

  test('sees only their own home marker and no other SA\'s home', async ({ page }) => {
    await openMap(page)
    await expect(terrPins(page)).toHaveCount(SEEDED_TERR_STORES, { timeout: 30_000 })
    // Every store is still on the map (store assignments are not secret) …
    await expect(page.locator(`[data-testid="territory-pin"][data-sa-key="${LUZON_SA}"]`)).toHaveCount(2)
    // … but exactly one home marker exists and it is the viewer's own.
    const homes = page.getByTestId('territory-home')
    await expect(homes).toHaveCount(1)
    await expect(homes).toHaveAttribute('data-sa-id', PALETTE_SA)
    await expect(page.locator('.leaflet-marker-icon').filter({ hasText: 'E2E Palette SA' })).toHaveCount(1)

    // Another SA's home coordinates are not anywhere in the document, rendered or streamed.
    const html = await page.content()
    for (const coord of FOREIGN_HOME_COORDS) expect(html, `foreign home coordinate ${coord} leaked`).not.toContain(coord)
  })

  test('own km is a number, every other SA\'s km is "—"', async ({ page }) => {
    await openMap(page)
    const row = (id: string) => page.locator(`[data-testid="stats-row"][data-sa-key="${id}"]`)
    await expect(row(PALETTE_SA)).toHaveCount(1, { timeout: 30_000 })
    await expect(row(PALETTE_SA).getByTestId('avg-km')).toHaveText(/^\d+\.\d km$/)
    await expect(row(PALETTE_SA).getByTestId('max-km')).toHaveText(/^\d+\.\d km$/)
    for (const other of [LUZON_SA, METRO_SA]) {
      await expect(row(other)).toHaveCount(1)
      await expect(row(other).getByTestId('avg-km')).toHaveText('—')
      await expect(row(other).getByTestId('max-km')).toHaveText('—')
    }
  })

  test('another SA\'s pin popup shows the SA but no km', async ({ page }) => {
    await openMap(page)
    // An SA lands on their own row, opened, with the map framed on their stores: close it so every store is in view again.
    // .first() = the SA's own button; the opened row also holds one such button per store.
    const own = page.locator(`[data-testid="stats-row"][data-sa-key="${PALETTE_SA}"] button[aria-expanded]`).first()
    await expect(own).toHaveAttribute('aria-expanded', 'true', { timeout: 30_000 })
    await own.click()
    await expect(own).toHaveAttribute('aria-expanded', 'false')
    await expect(pinPath(page, LUZON_2)).toHaveCount(1, { timeout: 30_000 })
    await pinPath(page, LUZON_2).click()
    await expect(popup(page)).toContainText(`SA: ${LUZON_SA_NAME}`)
    await expect(popup(page)).not.toContainText('km from home')
  })
})

// ── Proposals (PR B) ──────────────────────────────────────────────────────
// Admin flow on the same synthetic 'E2E Terr …' data: create a draft proposal, move one seeded store to another SA from the
// map, see it in the Proposed view (the moved-store arrow, the pin's data-moved flag and today-vs-proposed counts in the SA
// list), import a tiny synthetic CSV built in the test (store codes E2E-TERR-B3 / B6 and the two E2E Terr SA names, no real
// people), then discard the proposal. Nothing here touches real assignments: a proposal is a draft until PR C's Apply.
// Selectors are scoped to this proposal's own name and the seeded ids (other specs seed other McDo stores and SAs); the pin
// path is the SVG path with the className prop (see TerritoryMapView), not a hidden list item.
test.describe('Territory map — proposals (admin)', () => {
  test('create a proposal, move a store, see it in Proposed, import a file, discard', async ({ page }) => {
    const proposalName = `E2E Terr proposal ${Date.now()}`
    const panel = page.getByTestId('proposal-panel')
    const row = (id: string) => page.locator(`[data-testid="stats-row"][data-sa-key="${id}"]`)
    const countCell = (id: string) => row(id).getByTestId('store-count')
    const pinFor = (id: string) => page.locator(`[data-testid="territory-pin"][data-store-id="${id}"]`)
    const proposedToggle = page.getByRole('button', { name: 'Proposed', exact: true })
    let discarded = false

    const discard = async () => {
      await panel.getByRole('button', { name: 'Discard', exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click()
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await expect(panel.getByRole('combobox', { name: 'Proposal' }).locator('option', { hasText: proposalName })).toHaveCount(0)
      discarded = true
    }

    try {
      await openMap(page)
      await expect(terrPins(page)).toHaveCount(SEEDED_TERR_STORES, { timeout: 30_000 })
      // Before a proposal exists the Proposed view is switched off.
      await expect(proposedToggle).toBeDisabled()

      await test.step('create the draft proposal', async () => {
        await panel.getByLabel('New proposal').fill(proposalName)
        await panel.getByRole('button', { name: 'Create', exact: true }).click()
        await expect(panel.getByTestId('chip-moves')).toHaveText('0 moves', { timeout: 30_000 })
        await expect(panel.getByRole('combobox', { name: 'Proposal' }).locator('option', { hasText: proposalName })).toHaveCount(1)
        await expect(page).toHaveURL(/[?&]proposal=/)
        await expect(proposedToggle).toBeEnabled()
        if ((await proposedToggle.getAttribute('aria-pressed')) !== 'true') await proposedToggle.click()
        await expect(proposedToggle).toHaveAttribute('aria-pressed', 'true')
        await expect(pinFor(LUZON_2)).toHaveAttribute('data-moved', 'false')
      })

      await test.step('move a seeded store to the other SA from its pin', async () => {
        await expect(row(LUZON_SA)).toHaveCount(1)
        await expect(countCell(LUZON_SA)).toHaveText('2')
        await expect(countCell(METRO_SA)).toHaveText('2')
        await pinPath(page, LUZON_2).click()
        const card = page.getByTestId('store-reassign-popup')
        await expect(card).toContainText('E2E Terr Luzon 2')
        await expect(card.getByTestId('popup-current')).toContainText(`Today: ${LUZON_SA_NAME}`)
        await card.getByLabel('Move to SA').selectOption({ label: 'E2E Terr SA Metro' })
        await card.getByRole('button', { name: 'Move store', exact: true }).click()
        // A saved move closes the card and the panel's counts follow.
        await expect(card).toHaveCount(0, { timeout: 30_000 })
        await expect(panel.getByTestId('chip-moves')).toHaveText('1 move', { timeout: 30_000 })
      })

      await test.step('Proposed view marks the moved store and shows today-vs-proposed counts', async () => {
        await expect(pinFor(LUZON_2)).toHaveAttribute('data-moved', 'true')
        await expect(page.locator(`[data-testid="territory-moved-arrow"][data-store-id="${LUZON_2}"]`)).toHaveCount(1)
        // Only the moved store carries the marker.
        await expect(page.getByTestId('territory-moved-arrow')).toHaveCount(1)
        await expect(page.getByRole('heading', { name: 'Stores per SA: today vs proposed' })).toBeVisible()
        await expect(countCell(LUZON_SA)).toHaveText('2 → 1 (-1)')
        await expect(countCell(METRO_SA)).toHaveText('2 → 3 (+1)')
        await expect(row(LUZON_SA)).toHaveAttribute('data-changed', 'true')
        await expect(row(METRO_SA)).toHaveAttribute('data-changed', 'true')

        // Current view is untouched by the draft: no arrow, today's counts.
        await page.getByRole('button', { name: 'Current', exact: true }).click()
        await expect(page.getByTestId('territory-moved-arrow')).toHaveCount(0)
        await expect(pinFor(LUZON_2)).toHaveAttribute('data-sa-key', LUZON_SA)
        await expect(countCell(LUZON_SA)).toHaveText('2')
        await proposedToggle.click()
        await expect(proposedToggle).toHaveAttribute('aria-pressed', 'true')
        await expect(pinFor(LUZON_2)).toHaveAttribute('data-sa-key', METRO_SA)
      })

      await test.step('import a synthetic file: one matched row, one rejected (needs-review) row', async () => {
        await panel.getByRole('button', { name: 'Import', exact: true }).click()
        const dialog = page.getByTestId('import-dialog')
        await expect(dialog).toBeVisible()
        const csv = ['Store Code,SA Name', 'E2E-TERR-B3,E2E Terr SA Luzon', 'E2E-TERR-B6,E2E Terr SA Metro', ''].join('\n')
        await dialog.locator('input[type=file]').setInputFiles({ name: 'e2e-terr-moves.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
        await expect(dialog.getByTestId('import-preview')).toBeVisible({ timeout: 30_000 })
        await expect(dialog.getByTestId('import-matched')).toContainText('E2E Terr Luzon 3')
        await expect(dialog.getByTestId('import-matched')).toContainText(LUZON_SA_NAME)
        await expect(dialog.getByTestId('import-rejected')).toContainText('E2E-TERR-B6')
        await dialog.getByRole('button', { name: /^Add 1 move to / }).click()
        await expect(dialog).toHaveCount(0, { timeout: 30_000 })
        await expect(panel.getByTestId('chip-moves')).toHaveText('2 moves', { timeout: 30_000 })
        // The unassigned Luzon 3 is now the Luzon SA's: her count is back to 2 (1 left, 1 joined) and is still a changed row.
        await expect(pinFor(LUZON_3)).toHaveAttribute('data-moved', 'true')
        await expect(pinFor(LUZON_3)).toHaveAttribute('data-sa-key', LUZON_SA)
        await expect(countCell(LUZON_SA)).toHaveText('2')
        await expect(row(LUZON_SA)).toHaveAttribute('data-changed', 'true')
        await expect(countCell(METRO_SA)).toHaveText('2 → 3 (+1)')
        // The review store was refused, not moved.
        await expect(pinFor(REVIEW_STORE)).toHaveAttribute('data-moved', 'false')
      })

      await test.step('discard the proposal', discard)
      await expect(proposedToggle).toBeDisabled()
      await expect(page.getByTestId('territory-moved-arrow')).toHaveCount(0)
      await expect(pinFor(LUZON_2)).toHaveAttribute('data-sa-key', LUZON_SA)
      await expect(countCell(METRO_SA)).toHaveText('2')
    } finally {
      // A failed run must not leave its draft behind in the shared list (best effort; the name is unique per run anyway).
      if (!discarded) await discard().catch(() => undefined)
    }
  })
})

// Admin Apply flow (PR C, C8): draft -> Apply dialog (the dry-run diff) -> confirm -> the success banner -> Current shows the new
// SA -> a reload is idempotent. Applying is permanent, so it uses its OWN seeded store and SAs (seed-db.mjs section 12,
// 'E2E Apply Store' and 'E2E Transfer SA From/To', reset on every seed) and never touches the 'E2E Terr' stores the tests above count.
const APPLY_FROM_SA = 'e2e0e3b0-0000-4000-8000-0000000000a4'
const APPLY_TO_SA = 'e2e0e3b0-0000-4000-8000-0000000000a5'
const APPLY_STORE = detId('b7')

// Back to the seeded cover (APPLY_FROM_SA on the store, nothing else in the SA position) before every attempt: a retry, a re-run on the same
// database, or a failed earlier run that did apply leaves the store with APPLY_TO_SA, and the test below always moves it FROM -> TO.
// LOCAL / CI stack only (same guard as head-sa / store-groups): this writes with the service role.
async function resetApplyStore() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-territory apply e2e refuses non-local Supabase: ${url}`)
  const sb = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
  const del = await sb.from('detachment_supervisors').delete().eq('detachment_id', APPLY_STORE).eq('position', 'Security Assistant')
  if (del.error) throw new Error(`reset apply-store supervisors: ${del.error.message}`)
  const ins = await sb.from('detachment_supervisors').insert({ detachment_id: APPLY_STORE, employee_id: APPLY_FROM_SA, position: 'Security Assistant' })
  if (ins.error) throw new Error(`seed apply-store supervisor: ${ins.error.message}`)
}

test.describe('Territory map — apply (admin)', () => {
  test.beforeEach(async () => {
    await resetApplyStore()
  })

  test('draft, review the diff in the Apply dialog, confirm, Current shows the new SA, reload is idempotent', async ({ page }) => {
    const proposalName = `E2E Apply proposal ${Date.now()}`
    const panel = page.getByTestId('proposal-panel')
    const pinFor = (id: string) => page.locator(`[data-testid="territory-pin"][data-store-id="${id}"]`)
    const row = (id: string) => page.locator(`[data-testid="stats-row"][data-sa-key="${id}"]`)
    const proposalOption = panel.getByRole('combobox', { name: 'Proposal' }).locator('option', { hasText: proposalName })
    let applied = false

    try {
      await openMap(page)
      await expect(pinFor(APPLY_STORE)).toHaveAttribute('data-sa-key', APPLY_FROM_SA, { timeout: 30_000 })
      await expect(row(APPLY_FROM_SA).getByTestId('store-count')).toHaveText('1')

      await test.step('draft: move the store to the other SA', async () => {
        await panel.getByLabel('New proposal').fill(proposalName)
        await panel.getByRole('button', { name: 'Create', exact: true }).click()
        await expect(panel.getByTestId('chip-moves')).toHaveText('0 moves', { timeout: 30_000 })
        const proposedToggle = page.getByRole('button', { name: 'Proposed', exact: true })
        if ((await proposedToggle.getAttribute('aria-pressed')) !== 'true') await proposedToggle.click()
        await pinPath(page, APPLY_STORE).click()
        const card = page.getByTestId('store-reassign-popup')
        await expect(card).toContainText('E2E Apply Store')
        await card.getByLabel('Move to SA').selectOption({ label: 'E2E Transfer SA To' })
        await card.getByRole('button', { name: 'Move store', exact: true }).click()
        await expect(card).toHaveCount(0, { timeout: 30_000 })
        await expect(panel.getByTestId('chip-moves')).toHaveText('1 move', { timeout: 30_000 })
        await expect(panel.getByTestId('chip-stale')).toHaveText('0 stale')
      })

      await test.step('the Apply dialog shows exactly what changes and the plain-words consequence', async () => {
        await panel.getByRole('button', { name: 'Apply…', exact: true }).click()
        const dialog = page.getByRole('alertdialog')
        await expect(dialog.getByTestId('apply-preview')).toBeVisible({ timeout: 30_000 })
        await expect(dialog.getByTestId('apply-summary')).toContainText('1 store changes SA')
        const group = dialog.getByTestId('apply-group')
        await expect(group).toHaveCount(1)
        await expect(group).toContainText('E2E Transfer SA To takes 1 store')
        await expect(group).toContainText('E2E Apply Store (E2E-APPLY-B7) from E2E Transfer SA From')
        await expect(dialog.getByTestId('apply-consequence')).toContainText('This takes effect immediately')
        // Nothing has been written yet: cancel and reopen leaves the real cover alone.
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
        await expect(page.getByRole('alertdialog')).toHaveCount(0)
        await page.getByRole('button', { name: 'Current', exact: true }).click()
        await expect(pinFor(APPLY_STORE)).toHaveAttribute('data-sa-key', APPLY_FROM_SA)
        await page.getByRole('button', { name: 'Proposed', exact: true }).click()
        await panel.getByRole('button', { name: 'Apply…', exact: true }).click()
        await expect(page.getByRole('alertdialog').getByTestId('apply-preview')).toBeVisible({ timeout: 30_000 })
      })

      await test.step('confirm: success banner, the proposal leaves the draft list, Current shows the new SA', async () => {
        const dialog = page.getByRole('alertdialog')
        await dialog.getByRole('button', { name: 'Apply 1 change', exact: true }).click()
        applied = true
        const banner = panel.getByTestId('apply-success')
        await expect(banner).toContainText('1 store changed SA', { timeout: 30_000 })
        await expect(banner.getByRole('link', { name: 'Open Manpower' })).toHaveAttribute('href', /\/mcdonalds\/manpower$/)
        await expect(page.getByRole('alertdialog')).toHaveCount(0)
        await expect(proposalOption).toHaveCount(0)
        await expect(pinFor(APPLY_STORE)).toHaveAttribute('data-sa-key', APPLY_TO_SA, { timeout: 30_000 })
        await expect(row(APPLY_TO_SA).getByTestId('store-count')).toHaveText('1')
        // Current lists only SAs that still cover a store (TerritoryClient filters storeCount > 0): the outgoing SA has no row at all.
        await expect(row(APPLY_FROM_SA)).toHaveCount(0)
      })

      await test.step('a reload is idempotent: same cover, no draft left, nothing to apply twice', async () => {
        await page.reload()
        await openMap(page)
        await expect(pinFor(APPLY_STORE)).toHaveAttribute('data-sa-key', APPLY_TO_SA, { timeout: 30_000 })
        await expect(row(APPLY_TO_SA).getByTestId('store-count')).toHaveText('1')
        // Current lists only SAs that still cover a store (TerritoryClient filters storeCount > 0): the outgoing SA has no row at all.
        await expect(row(APPLY_FROM_SA)).toHaveCount(0)
        await expect(proposalOption).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Apply…', exact: true })).toBeDisabled()
      })
    } finally {
      // A failed run must not leave its draft behind (best effort; an applied proposal is no longer a draft).
      if (!applied && (await proposalOption.count().catch(() => 0)) > 0) {
        await panel.getByRole('button', { name: 'Discard', exact: true }).click().catch(() => undefined)
        await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click().catch(() => undefined)
      }
    }
  })
})
