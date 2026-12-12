// e2e/guard-requests/admin-flags-supervisor-revises.spec.ts
//
// Critical path 3: Admin flags a request → the SUPERVISOR sees it in their
// roster "Guard Requests" block (FLAGGED) with a Revise button → opens the
// prefilled form → edits the end date → resubmits → status returns to pending.
//
// Two sessions: the admin flags on the default `page`; the seeded supervisor
// (the request's filer, so it surfaces in their block) revises in its own
// context.

import { test, expect } from '../fixtures/test'
import { seedGuardRequest, cleanup, getRequestStatus, TEST_IDS } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

test.describe('Flag → revise → resubmit', () => {
  let requestId: string

  test.beforeEach(async () => {
    requestId = await seedGuardRequest({ status: 'pending' })
  })

  test.afterEach(async () => {
    await cleanup(requestId)
  })

  test('flag → supervisor edits dates → resubmit → back to pending', async ({ page, browser }) => {
    // Headroom for the heavy roster route's first cold compile in CI (see below).
    test.setTimeout(150_000)
    // ── Admin flags (default admin session) ──────────────────────────────────
    // Resilient nav — the detail route's first cold compile in CI can blow the
    // default 60s goto budget (see fixtures/nav.ts).
    await gotoResilient(page, `/dashboard/admin/deployment/guard-request/${requestId}`)
    await page.getByRole('button', { name: /Action ···/ }).click()
    await page.getByRole('menuitem', { name: 'Send back for changes' }).click()
    const flagDialog = page.getByRole('alertdialog')
    await flagDialog.getByLabel(/reason/i).fill('E2E: please update dates')
    await flagDialog.getByRole('button', { name: 'Send back for changes' }).click()
    // The confirm dialog closes (onClose + router.refresh) ONLY on success, so
    // dialog-hidden is the reliable completion signal. Waiting on /flagged/i
    // text raced the flag action's first cold compile in CI (8s was too tight).
    await expect(flagDialog).toBeHidden({ timeout: 15_000 })
    expect(await getRequestStatus(requestId)).toBe('flagged')

    // ── Supervisor revises from the roster's Guard Requests block ─────────────
    const supCtx = await browser.newContext({ storageState: 'e2e/.auth/supervisor.json' })
    const sup = await supCtx.newPage()
    // Resilient nav: the roster's first cold Turbopack compile in CI can blow
    // the default goto budget (see fixtures/nav.ts).
    // Movements & Requests tab, NOT the roster: the roster's inline Guard
    // Requests block was retired, and Revise now lives solely on the supervisor
    // branch of the records table (see the note at the top of
    // components/guard-requests/records/GuardRequestsRowActions.tsx).
    await gotoResilient(sup, `/dashboard/supervisors-portal/movements-requests?det=${TEST_IDS.detachmentId}`)

    // (Only this test creates a flagged request for the fixture supervisor, so a
    // single Revise button is expected.)
    await sup.getByRole('button', { name: /revise/i }).first().click()

    // Revise form (VL, mode=revise). Anchor on the stable title — the submit
    // button text flips to "Submitting…" mid-action, so it can't be the anchor.
    // Prefilled; just bump the end date. FieldRow labels aren't input-associated
    // → target via label.
    const form = sup.locator('div.fixed.inset-0.z-50', { hasText: 'Revise Flagged Vacation Leave' })
    const newEnd = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString().slice(0, 10)
    await form.locator('div:has(> label:has-text("End date")) input[type="date"]').fill(newEnd)
    await sup.getByRole('button', { name: /resubmit to admin/i }).click()
    // The form closes on success (no toast). Wait for it to go before closing
    // the context — otherwise we abort the in-flight resubmit server action.
    // 15s headroom: the resubmit action's first cold compile in CI can exceed
    // the old 10s budget (this was a flaky failure point).
    await expect(form).toBeHidden({ timeout: 15_000 })
    await supCtx.close()

    // ── Resubmit returns the request to pending ──────────────────────────────
    await expect.poll(() => getRequestStatus(requestId), { timeout: 8_000 }).toBe('pending')
  })
})
