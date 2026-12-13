import { test, expect } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { settleStream } from './fixtures/nav'

// AWOL Notices PR3 + PR4b — verifies the four cross-section surfaces RENDER in
// a real browser (catches RSC serialization crashes that tsc/vitest miss) and
// shows the seeded data. PR4b adds: Active tab indicators, Review repeat badge
// + address note + Dismiss button, profile delivery pill + repeat badge, CSV
// exports, and the #8 over-the-wire supervisor-notify assertion.
//
// Fixtures (seed-db.mjs): a dedicated guard `E2E AWOL Guard` at status
// awol_notice_sent with an OPEN confirmed case at notice sequence 2, two
// notices (1st mailed w/ returned+proof, 2nd on an APPROVED batch). New
// guards: E2E AWOL Candidate (repeat + blank address, unconfirmed) + E2E AWOL
// Confirm Candidate (eligible, for the #8 over-the-wire test).
//
// Uses the default admin storage state from playwright.config.ts.

const AWOL_GUARD_ID    = process.env.E2E_TEST_AWOL_GUARD_ID!
const CAND_GUARD_ID    = process.env.E2E_TEST_AWOL_CAND_GUARD_ID!
const CONFIRM_GUARD_ID = process.env.E2E_TEST_AWOL_CONFIRM_GUARD_ID!
const SUPERVISOR_USER_ID = process.env.E2E_TEST_SUPERVISOR_ID!
const DETACHMENT_ID    = process.env.E2E_TEST_DETACHMENT_ID!

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}


test.describe('AWOL notices', () => {
  test('profile header pill shows the (2nd) ordinal', async ({ page }) => {
    await page.goto(`/dashboard/admin/human-resources/employees/${AWOL_GUARD_ID}`)
    // The header status pill for an awol_notice_sent guard appends the sequence.
    await expect(page.getByText(/\(2nd\)/).first()).toBeVisible({ timeout: 30_000 })
  })

  test('profile AWOL tab renders the case + notices', async ({ page }) => {
    await page.goto(`/dashboard/admin/human-resources/employees/${AWOL_GUARD_ID}?tab=awol-cases`)
    await settleStream(page)
    await expect(page.getByText('AWOL Cases').first()).toBeVisible({ timeout: 30_000 })
    // caseStatusLabel for a confirmed open case at seq 2.
    await expect(page.getByText(/notice 2nd sent/i)).toBeVisible()
    // Seeded 1st-notice registry receipt + AO control number.
    await expect(page.getByText(/RR-000000001PH/)).toBeVisible()
    await expect(page.getByText(/26-05-18-001/)).toBeVisible()
  })

  test('deployment dashboard renders the AWOL cases card', async ({ page }) => {
    // The /dashboard/admin aggregate route (a dozen heavy cards) has the
    // slowest cold first-hit compile in the app — give it the slow-test budget
    // so a cold compile doesn't trip the 60s per-test timeout.
    test.slow()
    await page.goto('/dashboard/admin')
    // On a cold compile a transient DB hiccup can trip the dashboard's own
    // error boundary ("Dashboard couldn't load"); reload once (the boundary
    // offers exactly that) before asserting.
    if (await page.getByText(/Dashboard couldn.t load/i).isVisible().catch(() => false)) {
      await page.reload()
    }
    await expect(page.getByText('AWOL cases', { exact: true }).first()).toBeVisible({ timeout: 60_000 })
    // The status-chip strip (the "2nd" chip from the seeded case).
    await expect(page.getByText(/\b2nd\b/).first()).toBeVisible()
  })

  test('weekly batch page shows the Enter registry receipt numbers step', async ({ page }) => {
    await page.goto('/dashboard/admin/deployment/awol-notices/batch')
    // .first(): under `next dev` this heading intermittently resolves to two
    // identical <h3>s. It is not a duplicated batch — only one batch exists, and
    // the page's two <BatchClient> mounts are mutually exclusive branches
    // (batch vs no-batch), so only one render path can run. Same dev-only
    // double-render artifact already catalogued for the detachments page. The
    // assertion is "the receipt-entry step is present", which .first() states
    // exactly — and matches the line below, already written this way.
    await expect(page.getByText('Enter registry receipt numbers').first()).toBeVisible({ timeout: 30_000 })
    // An editable receipt input is present (found by its accessible name, so the hidden mobile-card copy is not picked).
    await expect(page.getByRole('textbox', { name: /Registry receipt number for/ }).first()).toBeVisible()
  })

  test('employee masterlist renders the (Nth) pill consumer path', async ({ page }) => {
    await page.goto('/dashboard/admin/human-resources/employees/list')
    // The seeded AWOL guard row is present (proves the pill-consumer query/render runs).
    // Scoped to the table: the hidden phone cards print the name too, ahead of the table.
    await expect(page.locator('table').getByText('E2E AWOL Guard').first()).toBeVisible({ timeout: 30_000 })
  })

  test('resolved page lists closed cases with outcome', async ({ page }) => {
    await page.goto('/dashboard/admin/deployment/awol-notices/resolved')
    // The seeded permanent (closed) guard appears in the table (the hidden phone cards print the name too, ahead of the table).
    await expect(page.locator('table').getByText('E2E AWOL Closed Guard').first()).toBeVisible({ timeout: 30_000 })
    // The outcome pill inside the table renders "Permanent".
    // Scope to the table to avoid matching the Outcome filter button of the same label.
    await expect(page.locator('table').getByText('Permanent').first()).toBeVisible()
    // The Outcome filter segmented-button strip is present; "Cleared" is unambiguous
    // (it never appears as a pill label for our seeded case).
    await expect(page.getByRole('button', { name: 'Cleared' })).toBeVisible()
  })

  // ── PR4b tests ──────────────────────────────────────────────────────────────

  test('active tab — Actions menu present + inline delivery/proof indicators + per-notice Queue re-mail', async ({ page }) => {
    test.slow()
    await page.goto('/dashboard/admin/deployment/awol-notices/active')
    // The "Actions" column header is rendered.
    await expect(page.getByRole('columnheader', { name: 'Actions' })).toBeVisible({ timeout: 30_000 })
    // Seeded AWOL_GUARD has a seq-1 notice with delivery_status='returned' + proof_path,
    // but seq-2 (this week) was already sent with delivery_status='mailed'. Per the
    // "latest sent notice" semantics (lib/awol/returned-queue.ts — shared by
    // DeliveryCell and the case-level FollowUpStrip), the newer mailing supersedes the
    // older return: the Delivery cell pill reads "Mailed" (not "Returned"), and the
    // inline follow-up strip — gated on the case's LATEST notice being an unresolved
    // return — renders nothing for this row. The 1st notice's return isn't moot,
    // though: RowActionsMenu still exposes a per-notice "Queue re-mail" action for it
    // (gated on that notice's OWN delivery_status, independent of "latest").
    const guardRow = page.locator('tr', { hasText: 'E2E AWOL Guard' })
    await expect(guardRow.first()).toBeVisible({ timeout: 15_000 })
    // Delivery pill reflects the latest (2nd, mailed) notice.
    await expect(guardRow.first().getByText('Mailed', { exact: true })).toBeVisible()
    // "proof on file" indicator — hasProof checks ANY notice, so the 1st notice's
    // proof still surfaces even though it's no longer the "latest" one.
    await expect(guardRow.first().getByText('proof on file', { exact: true })).toBeVisible()
    // Open the Actions dropdown for the E2E AWOL Guard row.
    await guardRow.first().getByRole('button', { name: /^Action ··· for / }).click()
    // Case-level menu items are present.
    await expect(page.getByText('Guard reported back')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('Clear: guard was on leave')).toBeVisible()
    // PR8b — the 1st notice's own block offers "Queue re-mail" (still returned,
    // no active re-mail in flight) even though the case overall is superseded.
    await expect(page.getByText('Queue re-mail', { exact: true })).toBeVisible()
  })

  test('review tab — repeat badge + dismiss menu item + address-incomplete note', async ({ page }) => {
    await page.goto('/dashboard/admin/deployment/awol-notices')
    // Locate the candidate card — the ListCard (div.rounded-lg) containing the candidate's name.
    const candCard = page
      .locator('div.rounded-lg', { hasText: 'E2E AWOL Candidate' })
      .first()
    await expect(candCard).toBeVisible({ timeout: 30_000 })
    // The candidate has 1 prior closed returned case → priorCount=1 → ordinalAwol(1)="2nd AWOL"
    // RepeatAwolBadge renders: ⚠ 2nd AWOL
    await expect(candCard.getByText(/2nd AWOL/)).toBeVisible()
    // "Dismiss — not AWOL…" is in the card's "Action ···" menu on every row (the main button is the row's next step).
    await candCard.getByRole('button', { name: /^Action ··· for / }).click()
    await expect(page.getByRole('menuitem', { name: 'Dismiss — not AWOL…' })).toBeVisible()
    await page.keyboard.press('Escape')
    // The mailing address line is in Details because the candidate has no address fields.
    // ReviewConfirmClient text: "Incomplete: …"
    await candCard.getByRole('button', { name: 'Details' }).click()
    await expect(candCard.getByText(/Incomplete:/i)).toBeVisible()
  })

  test('profile — delivery pill (returned) + repeat badge (2nd AWOL)', async ({ page }) => {
    await page.goto(`/dashboard/admin/human-resources/employees/${AWOL_GUARD_ID}?tab=awol-cases`)
    // The delivery pill renders the literal status value (lowercase) via DeliveryPill —
    // per-notice, not gated on "latest sent notice", so the 1st notice's own row still
    // reads "returned" even though the 2nd (later) notice was mailed successfully.
    await expect(page.getByText('returned', { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    // The AWOL_GUARD now has a prior closed returned case (AWOL_GUARD_PRIOR_CASE_ID)
    // → priorCount=1 → badge shows "⚠ 2nd AWOL".
    await expect(page.getByText(/2nd AWOL/).first()).toBeVisible()
    // NOTE: no "address bounced" chip assertion here (deliberately not added).
    // AwolCasesTab's caseBounced() calls needsFollowUp()/latestSentNotice() over
    // this SAME case's notices, which use the "latest sent notice" semantics: the
    // case's 2nd notice (sequence 2) was sent THIS week with delivery_status='mailed',
    // superseding the 1st notice's 'returned' status. So for this exact fixture,
    // latestSentNotice(...) resolves to the mailed 2nd notice — not a returned,
    // unresolved letter — and caseBounced() returns false. The chip only renders
    // when the case's latest notice is itself an unresolved return (or written off),
    // which isn't this case's current state.

    // PR9 — each case card links back to the case on the Deployment AWOL tabs.
    // Cases render newest-`created_at`-first; AWOL_CASE_ID (the open, seq-2 case
    // seeded last so it wins the sequence trigger — see seed-db.mjs) is therefore
    // cases[0] here. It has confirmed_at set and closed_at null, so
    // awolCaseTab()/awolCaseHref() (lib/awol/links.ts) route it to the Active tab.
    const backLink = page.getByRole('link', { name: /View case/ }).first()
    await expect(backLink).toBeVisible()
    await expect(backLink).toHaveAttribute(
      'href',
      new RegExp(`/dashboard/admin/deployment/awol-notices/active\\?employeeId=${AWOL_GUARD_ID}`),
    )
  })

  test('CSV exports return 200 text/csv', async ({ request }) => {
    // Review candidates CSV (no required params).
    const r1 = await request.get('/dashboard/admin/deployment/awol-notices/export')
    expect(r1.status()).toBe(200)
    expect(r1.headers()['content-type']).toContain('text/csv')

    // Active notices CSV (no required params).
    const r2 = await request.get('/dashboard/admin/deployment/awol-notices/active/export')
    expect(r2.status()).toBe(200)
    expect(r2.headers()['content-type']).toContain('text/csv')

    // Batch CSV requires batchId — use the seeded approved batch.
    const batchId = process.env.E2E_TEST_AWOL_BATCH_ID ?? ''
    const r3 = await request.get(`/dashboard/admin/deployment/awol-notices/batch/export?batchId=${batchId}`)
    expect(r3.status()).toBe(200)
    expect(r3.headers()['content-type']).toContain('text/csv')
  })

  // ── #8 over-the-wire supervisor-notify (REQUIRED) — run last (mutates state) ──
  test('confirming an AWOL candidate notifies the detachment supervisor (over the wire)', async ({ page }) => {
    test.slow()
    const sb = admin()
    // Clean any prior notification row so the assertion is deterministic across
    // local re-runs (CI replays from zero and never has stale rows, but local
    // runs may have fired the action in a prior iteration).
    await sb.from('supervisor_notifications').delete()
      .eq('recipient_user_id', SUPERVISOR_USER_ID)
      .eq('kind', 'awol_confirmed')
      .eq('detachment_id', DETACHMENT_ID)

    await page.goto('/dashboard/admin/deployment/awol-notices')
    // Locate the confirm candidate's card, click its "Confirm AWOL…" main button, then confirm in the Confirm box.
    // Use a card-scoped locator to avoid targetting the Review candidate's button.
    const confirmCard = page
      .locator('div.rounded-lg', { hasText: 'E2E AWOL Confirm Candidate' })
      .filter({ has: page.getByRole('button', { name: /Confirm AWOL/i }) })
      .first()
    await expect(confirmCard).toBeVisible({ timeout: 30_000 })
    await confirmCard.getByRole('button', { name: /Confirm AWOL/i }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm AWOL', exact: true }).click()

    // Over-the-wire assertion: poll the supervisor_notifications table until
    // the row written by notifySupervisors({type:'awol_confirmed',...}) appears.
    // confirmAwolCase calls revalidatePath but does NOT router.refresh() on the
    // client, so we cannot key on a UI signal — poll the DB directly.
    await expect.poll(
      async () => {
        const { data } = await sb
          .from('supervisor_notifications')
          .select('id')
          .eq('recipient_user_id', SUPERVISOR_USER_ID)
          .eq('kind', 'awol_confirmed')
          .eq('detachment_id', DETACHMENT_ID)
        return (data ?? []).length
      },
      { timeout: 20_000, intervals: [500, 1000, 2000] },
    ).toBeGreaterThan(0)
  })
})
