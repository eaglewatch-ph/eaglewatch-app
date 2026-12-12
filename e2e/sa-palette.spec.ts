import { test, expect as baseExpect, type Locator, type Page } from './fixtures/test'
import fs from 'fs'
import { gotoResilient } from './fixtures/nav'

// Cmd-K palette for a Security Assistant (owner decision 2026-10-19: any account with the `sa` role gets SA routes, although real
// SAs also carry `supervisor`). The palette searches only the caller's OWN detachments (searchPortalEntities) and links each hit to
// an SA page. Runs as the DEDICATED palette SA that seed-db.mjs section 10 provisions (e2e/.auth/palette-sa.json): it supervises
// three 'E2E Palette …' detachments (McDonalds, Planet Sports, an ordinary client; one guard each) and NOT 'E2E Palette Outsider
// Post' / its guard. Read-only against shared data and independent of every other spec's rows, so it is parallel-safe.

const expect = baseExpect.configure({ timeout: 20_000 })

const SA_STATE = 'e2e/.auth/palette-sa.json'
const START = '/dashboard/reports/securityassistant/uir'
const MCDO_STORES = '/dashboard/reports/securityassistant/mcdonalds/stores'
const PS_SOUNDOFF = '/dashboard/reports/securityassistant/planet-sports/soundoff'
const SA_SOUNDOFF = '/dashboard/reports/securityassistant/soundoff'

const MCDO_SITE = 'E2E Palette McDo Branch'
const PS_SITE = 'E2E Palette PS Branch'
const PLAIN_SITE = 'E2E Palette Plain Post'
const OUTSIDER_SITE = 'E2E Palette Outsider Post'
const GUARD_ONE = 'E2E Palette Guard One'
const OUTSIDER_GUARD = 'E2E Palette Outsider Guard'
const MCDO_STORE_ROW = 'E2E Palette McDo Store'
// seed-db.mjs PALETTE_MCDO_GUARD_ID: the guard on the McDonalds palette detachment
const GUARD_ONE_ID = 'e2e0e3b0-0000-4000-8000-0000000000f2'

// Read at load time: global-setup has already run, so palette-sa.json exists. Unreadable or cookie-less = no palette SA session.
function paletteStateHasCookies(): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(SA_STATE, 'utf8')) as { cookies?: unknown[] }
    return Array.isArray(state.cookies) && state.cookies.length > 0
  } catch {
    return false
  }
}

// The palette SA is always seeded (test-env.sh + seed-db.mjs section 10), so a missing session is a broken setup:
// fail loudly with the fix instead of skipping, which would let the SA routes go untested unnoticed.
test.beforeAll(() => {
  baseExpect(
    !!process.env.E2E_TEST_PALETTE_SA_EMAIL && paletteStateHasCookies(),
    'no signed-in palette SA (E2E_TEST_PALETTE_SA_EMAIL unset, or e2e/.auth/palette-sa.json has no cookies because the user is missing from this DB): re-run seed-db.mjs, then the suite',
  ).toBe(true)
})
test.use({ storageState: SA_STATE, viewport: { width: 1400, height: 900 } })

/** Open the palette from the top-bar Search button. A click before hydration is lost, so retry until the dialog is up. */
async function openPalette(page: Page): Promise<{ dialog: Locator; input: Locator }> {
  await gotoResilient(page, START, { settle: (p) => p.getByRole('button', { name: 'Search', exact: true }) })
  const dialog = page.getByRole('dialog')
  await expect(async () => {
    if (!(await dialog.isVisible())) await page.getByRole('button', { name: 'Search', exact: true }).click({ timeout: 2000 })
    await expect(dialog).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
  const input = dialog.getByPlaceholder(/Search people, sites/)
  await expect(input).toBeVisible()
  return { dialog, input }
}

/** A palette result row (cmdk renders role=option) whose label STARTS the accessible name: the meta line is part of the
 *  name too, and a guard's meta names its site, so an unanchored match on a site would also hit that site's guards. */
const row = (dialog: Locator, label: string) => dialog.getByRole('option', { name: new RegExp(`^${label}`) })

/** The search has settled once the in-flight "Searching" bar is gone AND the expected rows are in (the bar can lag a keystroke). */
async function settled(dialog: Locator) {
  await expect(dialog.getByRole('status', { name: 'Searching' })).toHaveCount(0)
}

test.describe('SA palette', () => {
  test('McDonalds site opens the Stores list pre-filtered by the site name', async ({ page }) => {
    const { dialog, input } = await openPalette(page)
    await input.fill(MCDO_SITE)
    await expect(row(dialog, MCDO_SITE)).toBeVisible()
    await settled(dialog)
    await row(dialog, MCDO_SITE).click()

    await expect(page).toHaveURL((u) => u.pathname === MCDO_STORES && u.searchParams.get('q') === MCDO_SITE)
    // The list is pre-filtered: the search box carries the site name and the store linked to that detachment shows
    // (the filter also matches on the linked detachment's name).
    await expect(page.getByRole('textbox', { name: 'Search stores' })).toHaveValue(MCDO_SITE)
    await expect(page.getByText(MCDO_STORE_ROW).filter({ visible: true }).first()).toBeVisible()
  })

  test('Planet Sports site opens the Planet Sports sound-off', async ({ page }) => {
    const { dialog, input } = await openPalette(page)
    await input.fill(PS_SITE)
    await expect(row(dialog, PS_SITE)).toBeVisible()
    await settled(dialog)
    await row(dialog, PS_SITE).click()
    await expect(page).toHaveURL((u) => u.pathname === PS_SOUNDOFF)
  })

  test('an ordinary client site opens the SA sound-off', async ({ page }) => {
    const { dialog, input } = await openPalette(page)
    await input.fill(PLAIN_SITE)
    await expect(row(dialog, PLAIN_SITE)).toBeVisible()
    await settled(dialog)
    await row(dialog, PLAIN_SITE).click()
    await expect(page).toHaveURL((u) => u.pathname === SA_SOUNDOFF)
  })

  test("a guard opens the SA UIR history for that guard's employee id", async ({ page }) => {
    const { dialog, input } = await openPalette(page)
    await input.fill(GUARD_ONE)
    await expect(row(dialog, GUARD_ONE)).toBeVisible()
    await settled(dialog)
    await row(dialog, GUARD_ONE).click()
    await expect(page).toHaveURL((u) => u.pathname === `/dashboard/reports/securityassistant/uir/guards/${GUARD_ONE_ID}/history`)
    await expect(page.getByText(GUARD_ONE).filter({ visible: true }).first()).toBeVisible()
  })

  test('only the SA\'s own detachments and their guards appear: the out-of-scope ones never do', async ({ page }) => {
    const { dialog, input } = await openPalette(page)
    // "E2E Palette" matches all four seeded sites and all four seeded guards by name; only the supervised three of each may show.
    await input.fill('E2E Palette')
    for (const site of [MCDO_SITE, PS_SITE, PLAIN_SITE]) await expect(row(dialog, site)).toBeVisible()
    for (const guard of ['E2E Palette Guard One', 'E2E Palette Guard Two', 'E2E Palette Guard Three']) await expect(row(dialog, guard)).toBeVisible()
    await settled(dialog)
    // The group headings carry the exact counts, so a leaked fourth row fails here even if it sorted off-screen.
    await expect(dialog.getByText('Sites · 3', { exact: true })).toBeVisible()
    await expect(dialog.getByText('People · 3', { exact: true })).toBeVisible()
    await expect(row(dialog, OUTSIDER_SITE)).toHaveCount(0)
    await expect(row(dialog, OUTSIDER_GUARD)).toHaveCount(0)
  })
})
