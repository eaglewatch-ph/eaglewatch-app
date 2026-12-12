import { test, expect as baseExpect } from './fixtures/test'
import { seedDuplicateStores, NAME_A, NAME_B } from './fixtures/duplicate-stores-seed'

// A server action + router.refresh() against a dev server that compiles on demand, on a shared machine.
const expect = baseExpect.configure({ timeout: 20_000 })
const DRILL = '/dashboard/admin/anomalies/duplicate-stores'

test.describe('Possible duplicate stores', () => {
  // One shared fixture (global E2E-DUP sweep): never run these in parallel workers.
  test.describe.configure({ mode: 'serial' })
  let seed: Awaited<ReturnType<typeof seedDuplicateStores>>
  // The UI orders a pair by id (lower first); ids are random per seed, so derive the label.
  let PAIR = ''
  test.beforeAll(async () => {
    seed = await seedDuplicateStores()
    PAIR = seed.aId < seed.bId ? `${NAME_A} ↔ ${NAME_B}` : `${NAME_B} ↔ ${NAME_A}`
  })
  test.afterAll(async () => { await seed?.cleanup() })

  test('the admin dashboard Anomalies card lists the rule and links to the drill', async ({ page }) => {
    await page.goto('/dashboard/admin')
    // aria-label is "<label>: <count> <severity>" when active (AnomaliesCard), "clear"/"unavailable" otherwise.
    const link = page.getByRole('link', { name: /^Possible duplicate stores: [1-9]\d* warn$/ })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', DRILL)
  })

  test('lists the twin, dismisses it, and undo brings it back', async ({ page }) => {
    await page.goto(DRILL)
    const row = page.getByRole('row').filter({ hasText: PAIR })
    await expect(row).toBeVisible()
    await expect(row).toContainText('Same name plus extra words, 0 m away')

    await row.getByRole('button', { name: 'Not a duplicate' }).click()
    await row.getByLabel('Note (optional)').fill('e2e: separate site')
    await row.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Marked "Not a duplicate".' })).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: PAIR })).toHaveCount(0)

    const dismissedSection = page.locator('details').filter({ has: page.locator('summary', { hasText: /^\s*Dismissed \(\d+\)\s*$/ }) })
    await dismissedSection.locator('summary').click()
    const dismissedItem = dismissedSection.getByRole('listitem').filter({ hasText: PAIR })
    await expect(dismissedItem).toContainText('e2e: separate site')
    await dismissedItem.getByRole('button', { name: 'Undo' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Moved back to the list.' })).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: PAIR })).toBeVisible()
  })
})
