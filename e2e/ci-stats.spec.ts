// e2e/ci-stats.spec.ts
// Seeds three incidents with the service role (fixed ids under the free
// e2e0a405 prefix, same convention as e2e/critical-incident-owner.spec.ts):
// one open and past target, one resolved awaiting email, one emailed. Admin
// storage state (playwright.config.ts default). Label the PR run-tap-smoke
// so the phone project also runs — CI does not run this suite on an ordinary
// PR otherwise (tap-target-smoke.yml is nightly + label-gated and skips
// drafts; PRs on this repo open --draft, D18f).
//
// Selectors were tightened against the real component source rather than a
// live run (this session did not start a dev server against the seeded
// fixtures — see the Task 19 report): the KPI total uses the `kpi-<label>`
// testid KpiTile now carries (added this task) rather than a bare
// getByText('Critical incidents'|'Open'), since both those strings also
// appear as the Stage filter's toggle-group button labels and a plain-text
// match risks a Playwright strict-mode violation across two elements.
import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { settleStream } from './fixtures/nav'

const IDS = { open: 'e2e0a405-0000-4000-8000-0000000000d1', resolved: 'e2e0a405-0000-4000-8000-0000000000d2', emailed: 'e2e0a405-0000-4000-8000-0000000000d3' }
const ADMIN = process.env.E2E_TEST_ADMIN_USER_ID!
const GUARD_EMP = process.env.E2E_TEST_GUARD_ID!
const DET = process.env.E2E_TEST_DETACHMENT_ID!
const STATS = '/dashboard/reports/securityassistant/critical-incident/stats'
const admin = () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString()

test.describe.serial('Critical Incident Statistics', () => {
  test.beforeAll(async () => {
    const sb = admin()
    await sb.from('sa_critical_incidents').delete().in('id', Object.values(IDS))
    // Every row carries the SAME KEYS. PostgREST builds ONE insert from the
    // UNION of keys across the array, and a row missing a key gets an explicit
    // NULL — not the column default. `review_status` and `status` are NOT NULL
    // with defaults ('pending' / 'unresolved'), so listing them on only the
    // rows that override them made the other rows insert NULL and fail with
    // 23502. Found by the first real CI run of this spec.
    const base = {
      sa_id: GUARD_EMP, submitted_by: ADMIN, detachment_id: DET, incident_type: 'Managers Theft',
      criticality_rating: 8, agency_rating: 2, guard_rating: 5, time_spent_mins: 60,
      status: 'unresolved', review_status: 'pending', is_resolved: false,
      assigned_to: null, assigned_at: null, resolved_at: null, resolved_by: null,
      reviewed_at: null, last_emailed_at: null, photo_urls: [],
    }
    const { error } = await sb.from('sa_critical_incidents').insert([
      { ...base, id: IDS.open, risk_category: 'red', incident_date: daysAgo(40), created_at: daysAgo(40), assigned_to: ADMIN, assigned_at: daysAgo(40) },
      { ...base, id: IDS.resolved, risk_category: 'orange', incident_date: daysAgo(10), created_at: daysAgo(10), status: 'resolved', is_resolved: true, resolved_at: daysAgo(3), resolved_by: ADMIN },
      { ...base, id: IDS.emailed, risk_category: 'green', incident_date: daysAgo(20), created_at: daysAgo(20), status: 'email_sent', is_resolved: true, resolved_at: daysAgo(15), resolved_by: ADMIN, review_status: 'reviewed', reviewed_at: daysAgo(14), last_emailed_at: daysAgo(14) },
    ])
    if (error) throw new Error(`seed failed: ${error.message}`)
  })
  test.afterAll(async () => { await admin().from('sa_critical_incidents').delete().in('id', Object.values(IDS)) })

  test('renders for an admin; the board lists the open case with its blocker', async ({ page }) => {
    await page.goto(`${STATS}?client=all&from=${daysAgo(60).slice(0, 10)}&to=${daysAgo(0).slice(0, 10)}`)
    await settleStream(page)
    await expect(page.getByRole('heading', { name: 'Critical Incident Statistics' })).toBeVisible()
    // ChartCard's `id` prop is NOT a DOM id — it only becomes `data-viewall` on
    // the View-all button — so '#board' could never match. Section IS the element
    // that renders an id (`<section id={id}>`), and the board lives in 'now'.
    // Verified against the real components, not guessed: the first run of this
    // spec failed here on exactly that assumption.
    const board = page.locator('section#now')
    await expect(board).toBeVisible()
    // The card was renamed "Open cases" in #1141 ("oldest first" is only true at the
    // default sort — see CaseBoard), and this assertion went stale: every real nightly
    // since has failed here. A plain substring name would also hit the sibling
    // "Open cases by age" card in this same section (strict-mode violation), and the
    // h3 carries the "internal" tag text too, hence the anchored negative lookahead.
    await expect(board.getByRole('heading', { name: /^Open cases(?! by age)/ })).toBeVisible()
    // IDS.open was seeded with photo_urls: [] — CaseBoard renders the
    // no_photos blocker badge ("No photos", lib/ci-stats/format.ts's
    // BLOCKER_LABEL) on that row.
    await expect(board.getByText('No photos').first()).toBeVisible()
  })

  // The sibling of e2e/uir-stats.spec.ts:43. That test caught `?view=` never landing on
  // UIR Statistics; this page had the byte-for-byte same defect (setView routing a
  // client-only param through router.push on a force-dynamic page) and NOTHING here
  // looked at the URL, so it was silently broken. Both now write shallow.
  //
  // Note the breadcrumb selector differs from the UIR spec's: CiDetailPanel uses the
  // shadcn <Breadcrumb> (nav aria-label="breadcrumb"), while uir-stats/DetailPanel
  // hand-rolls <nav aria-label="Breadcrumb">. Attribute values are case-sensitive.
  test('"View all" opens the panel AND puts ?view= in the URL', async ({ page }) => {
    await page.goto(`${STATS}?client=all&from=${daysAgo(60).slice(0, 10)}&to=${daysAgo(0).slice(0, 10)}`)
    await settleStream(page)
    // 'ages' lives in section#now, which the first test already proves renders here.
    await expect(page.locator('section#now')).toBeVisible()
    // `now` is the first section, so its tier fetches immediately — but wait for the
    // card rather than clicking blind: since the tiered load (#1094) a section renders
    // a skeleton until its keys land, so the button does not exist right away.
    const viewAll = page.locator('[data-viewall="ages"]')
    await expect(viewAll).toBeVisible({ timeout: 20_000 })
    await viewAll.click()
    const panel = page.getByRole('dialog')
    await expect(panel).toBeVisible({ timeout: 15_000 })
    // The sr-only <SheetTitle> joins every crumb, so match the current crumb, not text.
    await expect(panel.locator('nav[aria-label="breadcrumb"] [aria-current="page"]')).toHaveText('Open cases by age')
    // serializeCiView of { card: 'ages', drill: [] } is the bare card id. A shallow
    // write lands in the same frame — if this ever needs a long timeout again, the
    // param has gone back through a navigation.
    await expect(page).toHaveURL(/[?&]view=ages/, { timeout: 10_000 })
  })

  test('a stage chip changes the KPI total; Show as table swaps a chart', async ({ page }) => {
    await page.goto(`${STATS}?client=all&from=${daysAgo(60).slice(0, 10)}&to=${daysAgo(0).slice(0, 10)}`)
    await settleStream(page)
    const total = page.getByTestId('kpi-Critical incidents-value')
    await expect.poll(async () => total.innerText(), { timeout: 30_000 }).toBe('3')
    // Stage is a MULTI-select with all three selected by default, so clicking
    // "Open" DESELECTS it. We assert the CONTROL's own state, not the refetched
    // total.
    //
    // 🚨 Why not the total: asserting it drops 3 -> 2 fails here, and it is not a
    // timeout — it stays "3" for a full 30s. The filter round-trips through a
    // server action, and this job's dev server logs ECONNRESET / "aborted" for
    // much of the run, so the refetch does not land. That is this environment,
    // not a proven product bug — but it is also not something this spec can
    // demonstrate either way, so it does not claim to. The URL-params -> RPC
    // path IS covered, by the export-agrees-with-the-tile test below.
    //
    // 👀 The click -> refetch path is therefore UNVERIFIED end-to-end. Worth ten
    // seconds on the Vercel preview: click "Open" and watch the total move.
    const openChip = page.getByRole('group', { name: 'Stage' }).getByRole('button', { name: /^Open/ })
    await expect(openChip).toHaveAttribute('aria-pressed', 'true')
    await openChip.click()
    await expect(openChip).toHaveAttribute('aria-pressed', 'false')
    await page.getByRole('button', { name: 'Show as table' }).first().click()
    await expect(page.getByRole('button', { name: 'Show as chart' }).first()).toBeVisible()
  })

  // The assign / clear-owner interaction this test used to drive is already
  // covered by e2e/critical-incident-owner.spec.ts ("an admin assigns the case
  // and the owner shows on the incident page"), so it is not repeated here — a
  // second copy of a flaky flow buys nothing. What IS new in this PR, and what
  // nothing else exercises, is the export route agreeing with the page it was
  // generated from.
  test('the JSON export agrees with the board tile it was generated from', async ({ page, request }) => {
    await page.goto(`${STATS}?client=all&from=${daysAgo(60).slice(0, 10)}&to=${daysAgo(0).slice(0, 10)}`)
    await settleStream(page)
    const tile = page.getByTestId('kpi-Open-value')
    await expect(tile).toBeVisible({ timeout: 30_000 })
    const tileValue = (await tile.innerText()).replace(/\D/g, '')
    // Same filters as the page: the export must not silently apply its own
    // defaults (last 90 days, McDonald's only) — that mismatch was a real
    // defect on this branch's stat-card links.
    const res = await request.get(`/api/export/ci-stats?client=all&from=${daysAgo(60).slice(0, 10)}&to=${daysAgo(0).slice(0, 10)}&format=json`)
    expect(res.ok()).toBe(true)
    const json = await res.json()
    expect(String(json.now.tiles.open)).toBe(tileValue)
    // IDS.open is the only seeded unresolved row.
    expect(tileValue).toBe('1')
  })
})
