// e2e/guard-requests/admin-cancels.spec.ts
//
// Critical path 4: Admin cancels an approved + materialized request.
// Verify employees.status reverts to on_duty.

import { test, expect } from '../fixtures/test'
import { seedGuardRequest, cleanup, getEmployeeStatus, TEST_IDS } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'
import { todayPHT } from '@/lib/datetime/pht'

test.describe('Admin cancels approved request', () => {
  let requestId: string

  test.beforeEach(async () => {
    // Seed an approved request whose start_date is today, so the materialize
    // cron would have flipped employees.status. For tests, we simulate the
    // materialized state directly via the seeder (status='approved').
    const today = todayPHT()
    requestId = await seedGuardRequest({ status: 'approved', start_date: today, end_date: today })
  })

  test.afterEach(async () => {
    await cleanup(requestId)
  })

  test('cancel reverts employees.status to on_duty', async ({ page }) => {
    test.setTimeout(150_000)
    // Resilient nav — the detail route's first cold compile in CI can blow the
    // default 60s goto budget (see fixtures/nav.ts).
    await gotoResilient(page, `/dashboard/admin/deployment/guard-request/${requestId}`)
    await expect(page.getByText(/approved/i).first()).toBeVisible()

    // The header's "Action ···" menu item "Cancel request" opens the confirm dialog
    // (a menu item, so it never matches the dialog's own "Cancel request" button).
    await page.getByRole('button', { name: /Action ···/ }).click()
    await page.getByRole('menuitem', { name: 'Cancel request' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByLabel(/reason/i).fill('E2E: cancel rollback')
    await dialog.getByRole('button', { name: 'Cancel request' }).click()

    // Verify status is Cancelled
    await expect(page.getByText(/cancelled/i).first()).toBeVisible({ timeout: 8_000 })

    // Verify employee status reverted to on_duty
    const status = await getEmployeeStatus(TEST_IDS.guardId)
    expect(status).toBe('on_duty')
  })
})
