// e2e/detachment-map.spec.ts
//
// Detachment Map View (P2a + P1-enrich): from the detachments masterlist, switch
// to the Map view, confirm Leaflet pins render in the DOM, open a pin's popup,
// and open the Command Drawer from it. A second test drives the band Status
// control to verify teardrop/diamond pin shapes and the terminated nudge.
//
// Uses the DEFAULT admin storage state (the masterlist + map actions are
// admin-gated). The seed (e2e/fixtures/seed-db.mjs) gives ONE operational
// (E2E Province @ Calamba, rooftop) and ONE single-post (E2E NCR @ Quezon
// City, approximate) detachment so the map has plottable pins of both shapes.
//
// IMPORTANT: this asserts the markers exist in the DOM (`.leaflet-marker-icon`),
// NOT that map tiles painted — the CI runner has no guaranteed network, so the
// Carto tile images won't load. The map chrome + markers render regardless.

import { test, expect } from './fixtures/test'

// The seed also holds geocoded McDonalds stores for e2e/sa-territory-map.spec.ts (all named 'E2E Terr …', in NCR / Luzon, so
// they would cluster with the two pins below, turning a "first marker" into a cluster bubble and changing pin counts). Every
// test that relies on the two seed pins (counts, colours, clicking or measuring the first marker) scopes the map to the two
// detachments this spec documents: every one of their names contains 'detachment', no 'E2E Terr' store does. Only the
// FilterBar test, which reads no marker, keeps the unscoped page.
const SEEDED_PAIR_URL = '/dashboard/admin/clients/detachments?q=detachment'

test.describe('Detachment map', () => {
  test('switch to Map → pins render → popup opens the command drawer', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)

    // Switch from Table to Map (the desktop Table/Map switch from config.mapView).
    await page.getByRole('button', { name: 'Map', exact: true }).click()

    // The map container mounts (dynamic import, ssr:false).
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })

    // At least one marker is present in the DOM (NOT asserting tiles painted).
    const markers = page.locator('.leaflet-marker-icon')
    await expect(markers.first()).toBeVisible({ timeout: 15000 })

    // Open a pin → its detailed popup. (The two seed pins are ~50km apart so they
    // render as separate markers; a coincident cluster would need a 2nd click to
    // spiderfy — handled defensively below.)
    await markers.first().click()
    let openBtn = page.getByTestId('open-command-center')
    if ((await openBtn.count()) === 0) {
      // Clicked a cluster bubble — click again to spiderfy/expand, then a leaf.
      await markers.first().click()
      await markers.nth(1).click().catch(() => {})
      openBtn = page.getByTestId('open-command-center')
    }
    await expect(openBtn.first()).toBeVisible({ timeout: 10000 })

    // "Open command center" opens the DetachmentCommandDrawer (a Radix Sheet =
    // role="dialog"). Its heavy data loads after a beat; the dialog itself is
    // enough to prove the popup → drawer wiring.
    await openBtn.first().click()
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10000 })
  })

  test('Status band filter → narrows map to correct pin shapes + terminated nudge', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)

    // Switch to Map view.
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })

    // Wait for at least one unclustered marker (the map fetches rows then renders).
    const anyMarker = page.locator('.leaflet-marker-icon')
    await expect(anyMarker.first()).toBeVisible({ timeout: 15000 })

    // ── HELPERS ─────────────────────────────────────────────────────────────
    // The Status SearchableSelect is in the shared FilterBar (rendered above the
    // map), so it stays in the DOM in Map view. The trigger's aria-label is
    // "Status" (DetachmentSecondaryFilters.tsx). Options carry role="option".

    async function openStatusFilter() {
      // aria-label on the trigger button wins over the selected-value text, so
      // this locator is stable regardless of what value is currently selected.
      await page.getByRole('button', { name: 'Status', exact: true }).click()
    }

    async function pickStatusOption(label: string) {
      await page.getByRole('option', { name: label, exact: true }).click()
    }

    // Wait for a filter's refetch to SETTLE before counting pins. Keep-stale leaves
    // the previous filter's pins mounted (dimmed under map-refetch-overlay) until
    // the new rows land, and on CI the refetch can outlast a 5 s count — E2E run
    // 39202604500 saw "9 × locator resolved to 2 elements" right after picking
    // Operational. So: the URL carries the new filter, the overlay is gone, and
    // only then the exact count (the count itself also polls, as a backstop).
    async function expectSettledPins(status: string, count: number) {
      await expect(page).toHaveURL(new RegExp(`[?&]status=${status}(&|$)`), { timeout: 15000 })
      await expect(page.getByTestId('map-refetch-overlay')).toHaveCount(0, { timeout: 15000 })
      await expect(page.locator('.leaflet-marker-icon')).toHaveCount(count, { timeout: 15000 })
    }

    async function clearStatusFilter() {
      await openStatusFilter()
      await page.getByRole('button', { name: 'Clear selection', exact: true }).click()
    }

    // ── OPERATIONAL filter ────────────────────────────────────────────────
    // Picking "Operational" triggers router.replace(?status=operational) → the
    // map refetches IN PLACE (PR1 keep-stale: pins stay mounted and dim under an
    // "Updating pins…" overlay — no "Loading map…" blank). Assert the expected
    // pin first so the polling waits for the refetch to settle, then verify the
    // other type is absent.
    await openStatusFilter()
    await pickStatusOption('Operational')

    // One operational (teardrop) pin; no single_post (diamond) pin.
    const operationalPins = page.locator('.leaflet-marker-icon span[data-pin-type="operational"]')
    await expect(operationalPins.first()).toBeVisible({ timeout: 15000 })
    // Gate the negative check against the SETTLED state (stale pins linger during
    // the in-place refetch, so toHaveCount(0) on the other type would race it):
    // the operational filter yields exactly one detachment → exactly one marker.
    await expectSettledPins('operational', 1)
    await expect(page.locator('.leaflet-marker-icon span[data-pin-type="single_post"]')).toHaveCount(0, { timeout: 5000 })

    // ── SINGLE-POST filter ────────────────────────────────────────────────
    await openStatusFilter()
    await pickStatusOption('Single-post')

    // One single_post (diamond) pin; no operational (teardrop) pin.
    const singlePostPins = page.locator('.leaflet-marker-icon span[data-pin-type="single_post"]')
    await expect(singlePostPins.first()).toBeVisible({ timeout: 15000 })
    // Same loaded-state gate: single-post filter yields exactly one marker.
    await expectSettledPins('single_post', 1)
    await expect(page.locator('.leaflet-marker-icon span[data-pin-type="operational"]')).toHaveCount(0, { timeout: 5000 })

    // ── TERMINATED filter ─────────────────────────────────────────────────
    // No terminated detachments are in the seed, so rows=[] and no markers render.
    // The nudge banner is shown whenever isTerminatedFilter is true (it's gated
    // on the URL param, not the count), so it appears even with 0 results.
    await openStatusFilter()
    await pickStatusOption('Terminated')

    // The nudge contains "not geocoded" text and a "Geocode them →" link.
    await expect(page.getByText(/not geocoded/i)).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('link', { name: /geocode them/i })).toBeVisible({ timeout: 5000 })
    // No markers when all results are terminated (they have no geocoded coords in the seed).
    await expectSettledPins('terminated', 0)

    // ── RESET (All active) ────────────────────────────────────────────────
    await clearStatusFilter()

    // Both seed detachments are active (operational + single_post), so at least
    // one marker (and the map container) should reappear.
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 10000 })
    await expect(anyMarker.first()).toBeVisible({ timeout: 15000 })
  })

  test('pins are coloured by coverage health (data-pin-health)', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })
    // The two seed pins are ~50km apart (Calamba vs Quezon City) — they render
    // as separate markers at the default fit-bounds zoom, no cluster/zoom step needed.
    await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible({ timeout: 15000 })
    // Exactly one green pin (Province det: authorized=1, on_duty=1) and one red
    // pin (NCR det: authorized=4, on_duty=1). Only these two detachments are
    // seeded with coverage rows, so counts of 1 each are exact.
    await expect(page.locator('[data-pin-health="green"]')).toHaveCount(1, { timeout: 15000 })
    await expect(page.locator('[data-pin-health="red"]')).toHaveCount(1)
  })

  test('density slider renders, changes notch, and persists across reloads', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })

    // Default notch is Dense (spec-locked).
    await expect(page.getByTestId('map-density-control')).toBeVisible()
    await expect(page.getByTestId('map-density-label')).toHaveText('Dense')

    // Drive the native range input to the last notch (All pins). The cluster
    // group remounts; the two far-apart seed pins stay visible as leaf markers.
    await page.getByRole('slider', { name: 'Density' }).fill('4')
    await expect(page.getByTestId('map-density-label')).toHaveText('All pins')
    await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible({ timeout: 15000 })

    // Persisted in localStorage: reload → back to Map view → still All pins.
    await page.reload()
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('map-density-label')).toHaveText('All pins')
  })
})

test.describe('Detachment map — mobile (P2b)', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    permissions: ['geolocation'],
    geolocation: { latitude: 14.5995, longitude: 120.9842 },
  })

  test('pin tap opens the bottom sheet → command drawer', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })

    const markers = page.locator('.leaflet-marker-icon')
    await expect(markers.first()).toBeVisible({ timeout: 15000 })

    await markers.first().click()
    if ((await page.getByTestId('map-bottom-sheet').count()) === 0) {
      await markers.first().click()
      await markers.nth(1).click().catch(() => {})
    }
    await expect(page.getByTestId('map-bottom-sheet')).toBeVisible({ timeout: 10000 })

    await page.getByTestId('open-command-center').first().click()
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10000 })
  })

  test('44px hit targets, locate-me, and full-screen toggle', async ({ page }) => {
    await page.goto(SEEDED_PAIR_URL)
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible({ timeout: 15000 })

    // Poll: the cluster group (chunkedLoading, fitBounds after load) swaps the marker DOM right after it first shows, so a one-shot
    // boundingBox() on the old node returns null (#2198).
    await expect
      .poll(
        async () => {
          const box = await page.locator('.leaflet-marker-icon').first().boundingBox()
          return box ? Math.max(box.width, box.height) : 0
        },
        { timeout: 10000 },
      )
      .toBeGreaterThanOrEqual(44)

    await page.getByTestId('map-locate-me').click()
    await expect(page.getByTestId('user-location')).toBeVisible({ timeout: 10000 })

    const map = page.getByTestId('detachment-map')
    await expect(map).toHaveAttribute('data-fullscreen', 'false')
    await page.getByTestId('map-fullscreen-toggle').click()
    await expect(map).toHaveAttribute('data-fullscreen', 'true')
    await page.getByTestId('map-fullscreen-toggle').click()
    await expect(map).toHaveAttribute('data-fullscreen', 'false')
  })

  test('filters fold into the FilterBar Filters sheet in map view', async ({ page }) => {
    await page.goto('/dashboard/admin/clients/detachments')
    await page.getByRole('button', { name: 'Map', exact: true }).click()
    await expect(page.getByTestId('detachment-map')).toBeVisible({ timeout: 15000 })

    await page.getByRole('button', { name: /^Filters/ }).click()
    // The FilterBar mobile sheet opened (role=dialog with a Close affordance) — not
    // just the button we clicked.
    const sheet = page.getByRole('dialog').filter({ hasText: 'Filters' })
    await expect(sheet).toBeVisible({ timeout: 5000 })
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible()
  })
})
