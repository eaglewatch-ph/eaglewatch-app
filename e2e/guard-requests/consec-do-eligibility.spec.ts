// e2e/guard-requests/consec-do-eligibility.spec.ts
//
// Critical path 6: Consecutive Day-off is province-only — a detachment with
// allows_consecutive_do=false (our NCR fixture) shows an ineligibility banner
// instead of the form; a province detachment (allows_consecutive_do=true)
// shows the date pickers.
//
// Runs as the SEEDED SUPERVISOR (supervises both fixture detachments). The
// roster's per-guard "movement" trigger is the clickable status pill (a
// <button> whose label is the guard's status, e.g. "On Duty"); picking a
// request type from the modal's Select opens the matching Guard Request form.

import { test, expect } from '../fixtures/test'
import { TEST_IDS } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

// Run the whole file with the supervisor session.
test.use({ storageState: 'e2e/.auth/supervisor.json' })

// The NCR guard's name is fixed by the DB seed (seed-db.mjs).
const NCR_GUARD_NAME = 'E2E NCR Guard'

// Opens the guard-request panel for a row and returns the Request Type Select's
// option list (already open) so callers can inspect or pick a type.
//
// The roster no longer has one combined movement+request dropdown. The status
// pill opens the MOVEMENT panel only; filing a request is a separate per-row
// "Request" button (rosterRowActions → GuardRowActions, label 'File request',
// shortened to 'Request' in compact table rows). Inside, the type Select is
// labelled "Request Type" and its options are the bare REQUEST_TYPE_LABEL
// values — the old "Request consecutive day-off" phrasing is gone.
async function openRequestTypeOptions(page: import('@playwright/test').Page, guardName: string) {
  const row = page.getByRole('row', { name: new RegExp(guardName, 'i') }).first()
  await row.getByRole('button', { name: /^(file )?request$/i }).click()
  const modal = page.locator('div.fixed.inset-0.z-50', { hasText: 'Request Type' })
  await expect(modal).toBeVisible({ timeout: 15_000 })
  // Radix renders options in a body portal, so option locators stay page-level.
  await modal.getByRole('combobox').first().click()
}

test.describe('Consec-DO detachment eligibility', () => {
  test('NCR detachment marks Consec-DO as not allowed', async ({ page }) => {
    test.setTimeout(150_000)
    expect(TEST_IDS.ncrDetachmentId, 'E2E_TEST_NCR_DETACHMENT_ID must be set').not.toBe('')
    // Resilient nav: the roster's first cold Turbopack compile in CI can blow a
    // tight per-assertion timeout (this was a flaky failure point). See nav.ts.
    await gotoResilient(page, `/dashboard/supervisors-portal/roster?det=${TEST_IDS.ncrDetachmentId}`)

    await openRequestTypeOptions(page, NCR_GUARD_NAME)

    // Ineligibility is now surfaced UP FRONT, on the type picker itself: for a
    // detachment with allows_consecutive_do=false the option is disabled and
    // suffixed "(not allowed here)" (RequestPanel.tsx availableTypes →
    // RequestFormShell.tsx). The old flow — pick the type, then read a banner
    // inside the form — is unreachable because the option can't be selected.
    const option = page.getByRole('option', { name: /^consecutive day-off \(not allowed here\)$/i })
    await expect(option).toBeVisible({ timeout: 5_000 })
    await expect(option).toBeDisabled()
  })

  test('province detachment shows the Consec-DO form', async ({ page }) => {
    test.setTimeout(150_000)
    const guardName = process.env.E2E_TEST_GUARD_NAME ?? 'E2E Test Guard'
    // Resilient nav (see nav.ts) — the roster's cold compile flaked the plain goto.
    await gotoResilient(page, `/dashboard/supervisors-portal/roster?det=${TEST_IDS.detachmentId}`)

    await openRequestTypeOptions(page, guardName)
    // Province → selectable, no "(not allowed here)" suffix.
    await page.getByRole('option', { name: /^consecutive day-off$/i }).click()

    // Province (allows_consecutive_do=true) → the form renders the "Eligible"
    // banner + the date pickers, and NOT the ineligibility banner. (FieldRow
    // labels aren't programmatically associated with their inputs, so assert
    // on the rendered text + the date input rather than getByLabel.)
    await expect(page.getByText(/eligible — this detachment allows consecutive day-off/i))
      .toBeVisible({ timeout: 5_000 })
    await expect(page.locator('input[type="date"]').first()).toBeVisible()
    await expect(page.getByText(/does not allow consecutive day-off/i)).not.toBeVisible()
  })
})
