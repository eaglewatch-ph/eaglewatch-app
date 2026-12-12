import { test, expect } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'

// The /429 page is a standalone route (no dashboard <h1>), so settle on its
// "Slow down" heading. Wrapped because the first cold navigation to /429 in CI
// occasionally returns net::ERR_CONNECTION_RESET (dev server dropping the
// request mid-compile) — a retry clears it.
const settle429 = (p: import('@playwright/test').Page) =>
  p.getByRole('heading', { name: /slow down/i })

/**
 * Rate-limit smoke tests.
 *
 * /429 page rendering smoke is the always-on guard for PR 1.
 *
 * A future test should drive the owner_announcement_post limit (45/hr/super_admin)
 * end-to-end and assert the rate-limit toast fires, but that requires a super-admin
 * Playwright auth state + a way to reset the bucket between test runs (delete from
 * rate_limit_buckets where bucket_key like 'owner_announcement_post:%'). Skipping
 * for PR 1 to avoid coupling to super-admin credentials; revisit when other admin
 * E2E tests need super_admin storage state.
 */
test.describe('/429 page', () => {
  // NOTE: /429 is served via a middleware *rewrite* on throttle, but a direct
  // navigation still passes through middleware — which redirects sessionless
  // requests to /login (the matcher covers everything). So we keep the global
  // admin storage state: an authenticated request falls through middleware and
  // renders /429 directly.

  test('renders with countdown when retryAfter is provided', async ({ page }) => {
    await gotoResilient(page, '/429?retryAfter=120&returnTo=/dashboard&limit=test', { settle: settle429 })
    await expect(page.getByRole('heading', { name: /slow down/i })).toBeVisible()
    await expect(page.getByText(/too many times/i)).toBeVisible()
    await expect(page.getByText(/^[0-9]:[0-9]{2}$/)).toBeVisible()
  })

  test('Try again button disabled until countdown hits zero', async ({ page }) => {
    await gotoResilient(page, '/429?retryAfter=60&returnTo=/dashboard', { settle: settle429 })
    await expect(page.getByRole('button', { name: /try again/i })).toBeDisabled()
    await expect(page.getByRole('button', { name: /go back/i })).toBeEnabled()
  })

  test('handles missing/invalid query params gracefully', async ({ page }) => {
    await gotoResilient(page, '/429', { settle: settle429 })
    await expect(page.getByRole('heading', { name: /slow down/i })).toBeVisible()
  })
})
