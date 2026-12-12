import { test, expect } from './fixtures/test'

// These specs assert unauthenticated behaviour, so they must NOT inherit the
// global admin storage state (playwright.config.ts use.storageState).
test.use({ storageState: { cookies: [], origins: [] } })

test.describe('Unauthenticated access', () => {
  test('root redirects to /login', async ({ page }) => {
    await page.goto('/')
    await expect(page).toHaveURL(/\/login/)
  })

  test('dashboard redirects to /login', async ({ page }) => {
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login/)
  })

  test('admin users page redirects to /login', async ({ page }) => {
    await page.goto('/dashboard/admin/users')
    await expect(page).toHaveURL(/\/login/)
  })
})

test.describe('Login page', () => {
  test('shows Eaglewatch heading and Google sign-in button', async ({ page }) => {
    await page.goto('/login')
    await expect(page.getByRole('heading', { name: 'Eaglewatch' })).toBeVisible()
    await expect(page.getByRole('button', { name: /sign in with google/i })).toBeVisible()
  })

  // #2817: the body asked for var(--font-sans), which Tailwind never emits (the `@theme inline` value is only inlined into
  // utilities), so every page fell back to the system font (DejaVu Sans on CI, San Francisco on a Mac) and layout tests
  // measured a font users were never meant to see.
  test('draws its text in the app font (Geist), not a system fallback', async ({ page }) => {
    await page.goto('/login')
    const heading = page.getByRole('heading', { name: 'Eaglewatch' })
    await expect(heading).toBeVisible()
    const font = await heading.evaluate(async (el) => {
      await document.fonts.ready
      return { family: getComputedStyle(el).fontFamily, bodyFamily: getComputedStyle(document.body).fontFamily }
    })
    expect(font.bodyFamily).toMatch(/^Geist\b/)
    expect(font.family).toMatch(/^Geist\b/)
  })

  test('shows error message when auth_failed query param is present', async ({ page }) => {
    await page.goto('/login?error=auth_failed')
    await expect(page.getByText('Sign-in failed')).toBeVisible()
  })
})
