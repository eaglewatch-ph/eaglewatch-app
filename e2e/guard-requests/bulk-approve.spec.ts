// e2e/guard-requests/bulk-approve.spec.ts
//
// Critical path 5: Admin enters bulk-select mode in the queue, selects N
// pending requests, bulk-approves, and all transition to approved.
//
// Bulk mode is entered via the "Select" toggle in the header (mirrors Guard
// Movement / Detachments / Employees). Row checkboxes only render in bulk
// mode and carry an aria-label of `Select row <id>`. In ids-mode the bulk
// "Approve" applies immediately (no confirm dialog).

import { test, expect } from '../fixtures/test'
import { seedGuardRequest, cleanup, getRequestStatus } from '../fixtures/seed'
import { gotoResilient } from '../fixtures/nav'

test.describe('Bulk approve', () => {
  let ids: string[] = []

  test.beforeEach(async () => {
    ids = await Promise.all([
      seedGuardRequest({ status: 'pending' }),
      seedGuardRequest({ status: 'pending' }),
      seedGuardRequest({ status: 'pending' }),
    ])
  })

  test.afterEach(async () => {
    for (const id of ids) await cleanup(id)
    ids = []
  })

  test('select 3 pending → bulk approve → all approved', async ({ page }) => {
    test.setTimeout(150_000)
    // Resilient nav — the queue route's first cold compile in CI can blow the
    // default 60s goto budget (see fixtures/nav.ts).
    await gotoResilient(page, '/dashboard/admin/deployment/guard-request')
    await expect(page.getByRole('heading', { name: /guard request/i })).toBeVisible()

    // Enter bulk-select mode — row checkboxes only render once it's on.
    await page.getByRole('button', { name: /^select$/i }).click()

    // Select the 3 seeded rows by their id-bearing checkboxes.
    for (const id of ids) {
      await page.getByRole('checkbox', { name: `Select row ${id}` }).check()
    }

    // The floating BulkActionBar shows once selection is non-empty.
    await expect(page.getByText(/3 selected/i)).toBeVisible()

    // Approve — ids-mode applies immediately (no confirm dialog).
    await page.getByRole('button', { name: 'Approve', exact: true }).click()

    // All three requests should land in `approved` (poll the DB — the UI
    // refreshes and clears the selection, which is harder to assert against).
    for (const id of ids) {
      await expect.poll(() => getRequestStatus(id), { timeout: 8_000 }).toBe('approved')
    }
  })
})
