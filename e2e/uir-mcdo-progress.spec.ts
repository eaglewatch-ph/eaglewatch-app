// e2e/uir-mcdo-progress.spec.ts
//
// McDo UIR Stats progress page (plan Task 12, spec 6.5). Default admin storage state. Structure only: the e2e stack is an
// ephemeral local Supabase with a handful of UIRs, so a figure asserts the seed rather than the feature.
// Written for CI. The "Sent to McDo" card on the UIR queue links to the SA address; the default admin is redirected to the admin
// Progress tab (an SA keeps the read-only view at the old address), so the assertions below run on the admin tab.

import { test, expect } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'

const PAGE = '/dashboard/reports/securityassistant/uir/mcdo'

test.describe('McDo UIR Stats progress', () => {
  test('the Sent to McDo card on the UIR queue opens the progress page', async ({ page }) => {
    await gotoResilient(page, '/dashboard/reports/securityassistant/uir')
    const card = page.getByTestId('mcdo-card')
    await expect(card).toContainText('Sent to McDo')
    await expect(card).toContainText(/\d[\d,]*\s*held/)
    await card.click()
    await expect(page).toHaveURL(/\/dashboard\/admin\/mcdo-uir-stats\/progress$/)
    await expect(page.getByTestId('mcdo-headline')).toHaveText(/\d[\d,]* of \d[\d,]* sent/)
    await expect(page.getByTestId('mcdo-estimate')).toContainText('Estimated finish')
  })

  test('shows the progress headline and the estimate line', async ({ page }) => {
    await gotoResilient(page, PAGE)
    await expect(page.getByRole('heading', { name: 'McDo UIR Stats', level: 1 })).toBeVisible()
    await expect(page.getByTestId('mcdo-headline')).toHaveText(/\d[\d,]* of \d[\d,]* sent/)
    await expect(page.getByTestId('mcdo-estimate')).toContainText('Estimated finish')
  })

  test('shows the pace tiles and the tables', async ({ page }) => {
    await gotoResilient(page, PAGE)
    await expect(page.getByTestId('mcdo-pace')).toContainText('Sent today')
    for (const id of ['mcdo-by-state', 'mcdo-held', 'mcdo-by-month', 'mcdo-by-colour', 'mcdo-top-stores', 'mcdo-new-lane', 'mcdo-ai']) {
      await expect(page.getByTestId(id)).toBeVisible()
    }
  })
})
