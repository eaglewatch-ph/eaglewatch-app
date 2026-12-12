// e2e/guard-requests/vote-anonymity.spec.ts
//
// Track C — supervisor-as-voter: role-conditional vote display.
//
// Seeds a swap-day-off request (supervisor_recommendation = 'yes') with two
// NAMED co-guard votes, then verifies the two faces end-to-end against a real
// DB + the real getVoteDetails query (not just the pure shaper unit test):
//
//   * ADMIN (default storage state) → opens the admin request-detail page and
//     sees the unified "Recommendations & votes" panel: the supervisor
//     recommendation badge + the named co-guard list (incl. "E2E NCR Guard",
//     which is ONLY a co-guard, so its presence proves names render to admins).
//
//   * PEER (supervisor session = non-admin) → opens the co-guard vote modal
//     from the roster and sees the anonymized face: the "individual votes are
//     anonymous" note and NO co-guard names inside the dialog. This is the
//     privacy invariant proven over the wire — a non-admin's payload carries
//     no other-voter names (gated in getVoteDetails, not in CSS).

import { test, expect } from '../fixtures/test'
import { seedGuardRequest, seedCoguardVote, cleanup, TEST_IDS } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

const GUARD_NAME = process.env.E2E_TEST_GUARD_NAME ?? 'E2E Test Guard'
const NCR_GUARD_NAME = 'E2E NCR Guard'

test.describe('Vote display — role-conditional anonymity (Track C)', () => {
  let requestId: string

  test.beforeEach(async () => {
    // A swap-day-off request the seeded supervisor filed (defaults
    // supervisor_recommendation = 'yes'), with two named co-guard votes:
    // the province guard agrees, the NCR guard disagrees.
    requestId = await seedGuardRequest({ request_type: 'swap_day_off', status: 'pending' })
    await seedCoguardVote({ requestId, coguardId: TEST_IDS.guardId, vote: 'agree' })
    await seedCoguardVote({ requestId, coguardId: TEST_IDS.ncrGuardId, vote: 'disagree' })
  })

  test.afterEach(async () => {
    await cleanup(requestId)
  })

  test('admin sees co-guard names + the supervisor recommendation', async ({ page }) => {
    // Resilient nav — the detail route's first cold compile in CI blew the
    // default 60s goto budget (this was a flaky timeout). See fixtures/nav.ts.
    test.setTimeout(150_000)
    await gotoResilient(page, `/dashboard/admin/deployment/guard-request/${requestId}`)

    // The unified panel (replaces the old separate "Supervisor recommendation"
    // + "Co-guard Agreement" sections).
    await expect(
      page.getByRole('heading', { name: /recommendations & votes/i }),
    ).toBeVisible()

    // The filing supervisor's recommendation, folded into the panel (admin-only).
    await expect(page.getByText(/recommends/i).first()).toBeVisible({ timeout: 10_000 })

    // Co-guard names render for admins. "E2E NCR Guard" is ONLY a co-guard here
    // (the subject guard is "E2E Test Guard"), so its presence is a clean signal
    // that the named co-guard list rendered.
    await expect(page.getByText(NCR_GUARD_NAME)).toBeVisible({ timeout: 10_000 })
  })

  test.describe('peer view is anonymized', () => {
    // The seeded supervisor is a non-admin → getAdminAccess() is falsy → peer face.
    test.use({ storageState: 'e2e/.auth/supervisor.json' })

    test('supervisor sees the tally but no co-guard names', async ({ page }) => {
      // The roster is a heavy route; its first cold compile in CI can exceed the
      // default 60s test budget on the goto alone. Give headroom + use the
      // retry-navigation helper (see fixtures/nav.ts).
      test.setTimeout(150_000)
      expect(TEST_IDS.detachmentId, 'E2E_TEST_DETACHMENT_ID must be set').not.toBe('')

      // Movements & Requests tab, NOT the roster: the roster's inline Guard
      // Requests block was retired, so CoguardsRowWidget only renders in the
      // records table now.
      await gotoResilient(page, `/dashboard/supervisors-portal/movements-requests?det=${TEST_IDS.detachmentId}`)

      // Open the co-guard vote modal via the Co-guards column widget — its title
      // uniquely carries the vote tally (e.g. "1 agree, 1 disagree, 0 pending").
      await page.locator('button[title*="disagree"]').first().click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()

      // Peer face: the anonymity note is shown...
      await expect(dialog.getByText(/individual votes are anonymous/i)).toBeVisible()

      // ...and NO co-guard names leak into the dialog (the privacy invariant).
      await expect(dialog.getByText(GUARD_NAME)).toHaveCount(0)
      await expect(dialog.getByText(NCR_GUARD_NAME)).toHaveCount(0)
    })
  })
})
