// Pipeline E2E smoke (e2e/smoke/playwright.smoke.config.ts, run by scripts/verify.mjs against `next start` + the dedicated
// Supabase): the app boots, the public pages render, the auth gate holds, and a seeded admin can sign in and reach the
// dashboard. Screenshots land in .verify/screenshots/ so verify and reviewers can look at them.
// This is NOT the nightly suite (e2e/*.spec.ts, playwright.config.ts ignores this folder).
import { test, expect } from '../fixtures/test'
import { sessionCookies } from './auth'

const shot = (name: string) => `.verify/screenshots/${name}.png`

test('/login renders', async ({ page }) => {
  await page.goto('/login')
  await expect(page).toHaveTitle('Sign In · Eaglewatch')
  await expect(page.getByRole('heading', { name: 'Eaglewatch' })).toBeVisible()
  await expect(page.getByRole('button', { name: /sign in with google/i })).toBeVisible()
  await page.screenshot({ path: shot('login'), fullPage: true })
})

test('an unauthenticated visit to / redirects to /login', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/login/)
  await page.screenshot({ path: shot('root-redirect'), fullPage: true })
})

test('an unauthenticated visit to /dashboard is bounced to /login', async ({ page }) => {
  await page.goto('/dashboard')
  await expect(page).toHaveURL(/\/login/)
})

test('the seeded admin signs in and reaches the dashboard', async ({ page, context, baseURL }) => {
  await context.addCookies(await sessionCookies(process.env.E2E_TEST_ADMIN_EMAIL!, baseURL!))
  await page.goto('/dashboard')
  // /dashboard is a pure redirect to the role's home; an admin lands under /dashboard/admin, never back on /login.
  await expect(page).toHaveURL(/\/dashboard\/admin/)
  await expect(page.getByRole('main')).toBeVisible()
  await page.screenshot({ path: shot('dashboard-admin'), fullPage: true })
})
