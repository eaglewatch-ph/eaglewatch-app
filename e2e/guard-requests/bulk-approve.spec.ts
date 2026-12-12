// e2e/guard-requests/bulk-approve.spec.ts
//
// Critical path 5: Admin enters bulk-select mode in the queue, selects N
// pending requests, bulk-approves, and all transition to approved.
//
// Bulk mode is entered via the "Select" toggle above the lists. Row checkboxes
// only render in bulk mode; the seeded rows share one guard, so each is found by
// its own "View" link (href ends in the request id) inside its table row. The bulk
// "Approve" applies immediately (no confirm dialog); Send back for changes, Cancel
// and Return to Pending ask for a reason first in the page's own dialog.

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

    // Select the 3 seeded rows: the table row holding each id's detail link.
    for (const id of ids) {
      await page.locator('tr').filter({ has: page.locator(`a[href$="/guard-request/${id}"]`) }).getByRole('checkbox').check()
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
