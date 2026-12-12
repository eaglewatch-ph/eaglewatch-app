// e2e/uir-stats.spec.ts
//
// UIR Statistics smoke. Uses the DEFAULT admin storage state — the internal
// sections (Review pipeline, People, Data quality) are open by default only for
// an admin (lib/uir-stats/sections.ts defaultOpenSections).
//
// This asserts STRUCTURE, never numbers. The e2e stack is an ephemeral local
// Supabase seeded with ONE UIR (e2e/fixtures/seed-db.mjs step 8), so every
// figure on the page is 0 or 1 and an assertion on a value would be asserting
// the seed, not the feature. The numbers are checked against production in the
// plan's own verification steps.
//
// The third test is the regression guard for #1042: this page scrolled sideways
// at every width from 320 to 1440 because a bare Tailwind `grid` sizes its
// implicit column to the MIN-CONTENT of its widest child. PR3 adds nine cards,
// two charts and two tables to it — measuring the document is the only check
// that sees a regression through a component nobody thought to look at.

import { test, expect, type Page } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { gotoResilient, settleStream } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

const STATS = '/dashboard/reports/securityassistant/uir/stats'

/**
 * Bring a section on screen and wait for its tier to land.
 *
 * Since the tiered load (#1094) a section fetches only when it is open AND within
 * 600px of the viewport (components/stats/TieredSection.tsx's IntersectionObserver),
 * so a card below the fold does NOT exist in the DOM until the section is scrolled
 * to — it renders a "Loading this section…" skeleton instead. Before #1094 every
 * section rendered eagerly, which is why these assertions used to pass without
 * scrolling. Playwright's auto-scroll does not help: it only scrolls to an element
 * that already exists, and this one does not exist until the scroll happens.
 *
 * The sticky nav's jump button is the user's own way of getting there (`jumpTo` in
 * UirStatsDashboard opens the section, then scrollIntoView), so drive that.
 */
async function jumpToSection(page: Page, navLabel: string) {
  await page.getByRole('button', { name: navLabel, exact: true }).click()
}

test.describe('UIR Statistics — PR3 sections', () => {
  test('renders the pipeline, people and data-quality sections', async ({ page }) => {
    await gotoResilient(page, STATS)
    await expect(page.getByRole('heading', { name: 'UIR Statistics', level: 1 })).toBeVisible()

    // The sticky nav is driven by RENDERED_SECTIONS: a button here that points at
    // no section is exactly the defect #1042 shipped.
    for (const name of ['Review pipeline', 'People', 'Data quality']) {
      await expect(page.getByRole('button', { name, exact: true })).toBeVisible()
    }

    // One card from each new section, by its heading — each reached through its own
    // jump button, because the section only fetches once it is near the viewport.
    const cards: [string, string[]][] = [
      ['Review pipeline', ['Where the backlog went', 'Against target']],
      ['People', ['By Security Assistant', 'Guards']],
      ['Data quality', ['Gaps worth fixing']],
    ]
    for (const [nav, headings] of cards) {
      await jumpToSection(page, nav)
      for (const name of headings) {
        // The tier is a server-action round-trip on a 2-core CI dev server; 20s is the
        // allowance gotoResilient makes elsewhere in this suite.
        await expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 20_000 })
      }
    }
  })

  test('"View all" on a new card opens the detail panel with its breadcrumb', async ({ page }) => {
    await gotoResilient(page, STATS)
    // The by-sa card lives in the People section, which does not fetch until it is
    // near the viewport (see jumpToSection).
    await jumpToSection(page, 'People')
    // data-viewall is ChartCard's own hook, so this targets the by-sa card's
    // button and not one of the fifteen others with the same accessible name.
    const viewAll = page.locator('[data-viewall="by-sa"]')
    await expect(viewAll).toBeVisible({ timeout: 20_000 })
    await viewAll.click()
    const panel = page.getByRole('dialog')
    await expect(panel).toBeVisible({ timeout: 15000 })
    // Target the breadcrumb's current crumb, NOT the text. DetailPanel also renders
    // an sr-only <SheetTitle> that joins every crumb ("All UIRs › By Security
    // Assistant"), so getByText matches twice and trips strict mode — the same
    // sr-only ambiguity ChartCard's `summary` creates in the jsdom tests.
    await expect(panel.locator('nav[aria-label="Breadcrumb"] [aria-current="page"]'))
      .toHaveText('By Security Assistant')
    // ?view= carries the trail so the panel can be shared/reloaded. setView now writes
    // it SHALLOW (History API, no navigation), so it lands in the same frame as the
    // panel. It used to go through router.push on a force-dynamic page, which held the
    // address bar back until the flight payload landed — under CI load that never
    // happened inside 20s and this assertion hard-failed on three consecutive
    // nightlies. 10s is generous for a write that no longer waits on the server; if
    // this ever needs more, the param has gone back through a navigation.
    await expect(page).toHaveURL(/[?&]view=by-sa/, { timeout: 10_000 })
  })

  test('does not scroll sideways at 390px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await gotoResilient(page, STATS)
    await expect(page.getByRole('heading', { name: 'UIR Statistics', level: 1 })).toBeVisible()
    // Give the lazy recharts wrappers a beat to mount — a chart that latches a
    // fixed pixel width does it on mount, not on first paint.
    await page.waitForTimeout(1500)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, 'the document scrolls sideways — a stack grid lost its grid-cols-1').toBeLessThanOrEqual(1)
  })
})

// The five app_settings keys the Save Targets form writes (lib/uir-stats/targets.ts TARGET_KEYS,
// kept literal here: the e2e project does not import app code).
const TARGET_KEYS = [
  'uir_stats.target.per_guard_day',
  'uir_stats.target.within_24h',
  'uir_stats.target.photo_rate',
  'uir_stats.target.agency_notified_rb',
  'uir_stats.target.pending_alert',
]

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to write against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

type SettingRow = { key: string; value: string | null; updated_at: string | null }

test.describe('UIR Statistics targets', () => {
  // Shape copied from e2e/accessibility-guard-city.spec.ts: read the baseline from the DB (never assume the seed),
  // put it back after EVERY attempt (afterEach runs on failure and on a retry's fresh attempt too), and fail on drift.
  // The form posts all five fields, so all five rows are snapshotted, not just the one the test edits.
  let sb: ReturnType<typeof admin>
  let baseline: SettingRow[] = []
  // Set only once the baseline read succeeded: afterEach also runs after a failed beforeAll, and restoring a value that
  // was never read would overwrite real data.
  let baselineCaptured = false

  test.beforeAll(async () => {
    sb = admin()
    const { data, error } = await sb.from('app_settings').select('key, value, updated_at').in('key', TARGET_KEYS)
    if (error) throw new Error(`[e2e] could not read the UIR targets baseline: ${error.message}`)
    baseline = (data ?? []) as SettingRow[]
    baselineCaptured = true
  })

  // Upsert the snapshotted rows back and delete any row the run created that the baseline did not have.
  test.afterEach(async () => {
    if (!sb || !baselineCaptured) return
    const failures: string[] = []
    if (baseline.length) {
      const { error } = await sb.from('app_settings').upsert(baseline, { onConflict: 'key' })
      if (error) failures.push(`restore the targets: ${error.message}`)
    }
    const absent = TARGET_KEYS.filter((k) => !baseline.some((r) => r.key === k))
    if (absent.length) {
      const { error } = await sb.from('app_settings').delete().in('key', absent)
      if (error) failures.push(`delete rows the baseline lacked: ${error.message}`)
    }
    const { data: after, error: readErr } = await sb.from('app_settings').select('key, value').in('key', TARGET_KEYS)
    if (readErr) failures.push(`re-read the targets: ${readErr.message}`)
    else {
      const now = new Map((after ?? []).map((r) => [r.key, r.value]))
      for (const r of baseline) if (now.get(r.key) !== r.value) failures.push(`${r.key} is ${now.get(r.key)}, expected ${r.value}`)
    }
    if (failures.length) throw new Error(`[e2e] cleanup left drift — ${failures.join('; ')}`)
  })

  test('the settings page loads the current targets and saves a change', async ({ page }) => {
    await gotoResilient(page, '/dashboard/admin/settings/uir-stats-targets')
    await expect(page.getByRole('heading', { name: 'UIR Statistics Targets', level: 1 })).toBeVisible()

    // The page shows what the DB holds, not a constant: a previous attempt or spec may have left another value.
    const alert = page.locator('#pending_alert')
    const current = await alert.inputValue()
    expect(Number.isInteger(Number(current)) && Number(current) >= 1, `#pending_alert holds "${current}"`).toBe(true)
    const dbCurrent = baseline.find((r) => r.key === 'uir_stats.target.pending_alert')?.value ?? '50'  // 50 = DEFAULT_TARGETS fallback when the row is absent
    expect(current, 'the form must show the stored pending alert level').toBe(String(Number(dbCurrent)))

    // Any whole number >= 1 that differs from what is there.
    const next = String(Number(current) + 7)
    await alert.fill(next)
    await page.getByRole('button', { name: 'Save Targets' }).click()
    await expect(page.getByText('Targets saved.')).toBeVisible({ timeout: 15000 })

    await page.reload()
    await settleStream(page)
    await expect(page.locator('#pending_alert')).toHaveValue(next)
  })
})
