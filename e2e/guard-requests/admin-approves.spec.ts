// e2e/guard-requests/admin-approves.spec.ts
//
// Critical path 2: Admin opens a pending request, clicks Approve, verifies
// the state transition + audit row + notification fire.

import { test, expect } from '../fixtures/test'
import { seedGuardRequest, cleanup, countAuditRows, countNotifications } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

test.describe('Admin approves request', () => {
  let requestId: string

  test.beforeEach(async () => {
    requestId = await seedGuardRequest({ status: 'pending' })
  })

  test.afterEach(async () => {
    await cleanup(requestId)
  })

  test('approve transitions status + writes audit row + fires notification', async ({ page }) => {
    test.setTimeout(150_000)
    const auditBefore = await countAuditRows(requestId)

    // Resilient nav — the guard-request detail route's first cold Turbopack
    // compile in CI (workers:1) can blow the default 60s goto budget (see nav.ts).
    await gotoResilient(page, `/dashboard/admin/deployment/guard-request/${requestId}`)
    await expect(page.getByText(/pending/i).first()).toBeVisible()

    await page.getByRole('button', { name: /approve/i }).first().click()

    // Confirmation dialog (admin actions are gated by an ActionConfirmDialog).
    const confirmDialog = page.getByRole('alertdialog')
    await confirmDialog.getByRole('button', { name: 'Approve', exact: true }).click()

    // Wait for the approve action to COMPLETE before asserting DB state. The
    // ActionConfirmDialog calls onClose()+router.refresh() ONLY on success, so
    // the dialog going hidden is the reliable completion signal.
    //
    // The previous `getByText(/approved/i).first()` was a FALSE POSITIVE: the
    // decision-support panel statically renders "⚠ If this request is approved"
    // for every pending request, so the assertion passed instantly — before the
    // approve had committed — and countAuditRows then raced to 0. Gate on the
    // dialog close + the status pill flipping instead.
    await expect(confirmDialog).toBeHidden({ timeout: 15_000 })
    await expect(page.getByText('Approved', { exact: true }).first()).toBeVisible({ timeout: 8_000 })

    // Audit row is written synchronously inside the approve action.
    const auditAfter = await countAuditRows(requestId)
    expect(auditAfter).toBeGreaterThan(auditBefore)

    // Notifications fan out fire-and-forget (`void fanOutNotifications(...)` in
    // the action), so poll rather than assert immediately — the insert lands
    // shortly after the action returns and the page shows "Approved".
    await expect.poll(() => countNotifications(requestId), { timeout: 8_000 })
      .toBeGreaterThan(0)
  })
})
