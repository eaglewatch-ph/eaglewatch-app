import { test, expect as baseExpect } from './fixtures/test'
import { seedTempOutEmbed, DETACHMENT_NAME, GUARD_NAME } from './fixtures/temp-out-embed-seed'

// Replay parity for temp_out_guards -> detachments (migration 20261029120000): the Stores master list loads
// `temp_out_guards ... detachments(name)` as the signed-in admin (app role, the project's default storage state).
// Without the foreign key, PostgREST answers PGRST200 on a replayed database, the temp-out query degrades and the
// Branch column would be empty. A clientless fixture detachment means its name can only come from that embed.
const expect = baseExpect.configure({ timeout: 20_000 })

test.describe('Stores master list: temporary-out guards show their branch', () => {
  let seed: Awaited<ReturnType<typeof seedTempOutEmbed>>
  test.beforeAll(async () => { seed = await seedTempOutEmbed() })
  test.afterAll(async () => { await seed?.cleanup() })

  test("a temp-out row shows its detachment's name from the embed", async ({ page }) => {
    await page.goto('/dashboard/admin/master-lists/stores')
    const row = page.getByRole('row').filter({ hasText: GUARD_NAME })
    await expect(row).toBeVisible()
    await expect(row.getByRole('cell').first()).toHaveText(DETACHMENT_NAME)
  })
})
