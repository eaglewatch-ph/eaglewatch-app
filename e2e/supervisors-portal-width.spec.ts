// e2e/supervisors-portal-width.spec.ts
//
// Supervisors Portal must never be wider than the window. A supervisor (41 unread
// notifications, 2026-10-06) got a page that scrolled sideways and a bell that
// "did nothing": the Notifications tab badge's sr-only label (position:absolute)
// had no positioned ancestor, escaped the desktop tab strip's overflow-x
// scroller and stretched the page to 1838px at a 1280px window. It only shows
// with unread notifications, so this spec seeds some for the test supervisor.
//
// Also covers the bell's recipient scoping (Codex P2, PR #1306): RLS lets an
// admin read EVERY supervisor_notifications row, so the admin's portal bell
// must still list only the admin's own notifications.
//
// Seeds with the service-role client; every row's title starts with TITLE so
// afterAll removes exactly what this file made.

import { test, expect, type Page } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { gotoResilient } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

const PORTAL = '/dashboard/supervisors-portal'
const SUPERVISOR_USER_ID = process.env.E2E_TEST_SUPERVISOR_ID!
const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID!
const TITLE = 'E2E portal width:'
const UNREAD = 3
const SUPERVISOR_ROW = `${TITLE} unread`
const ADMIN_ROW = `${TITLE} the admin's own`

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

async function clearRows() {
  await admin().from('supervisor_notifications').delete().like('title', `${TITLE}%`)
}

/** How far the page, and the portal box itself, reach past their visible width.
 *  The portal wrapper clips x-overflow as a backstop, so the page alone would
 *  stay 0 even if the badge escaped again; the wrapper's own scrollWidth still
 *  sees the escaped span. */
async function overflow(page: Page) {
  return page.evaluate(() => {
    const doc = document.documentElement
    const wrapper = document.querySelector('[data-portal-bell]')?.closest('div.overflow-x-clip') as HTMLElement | null
    return {
      page: doc.scrollWidth - window.innerWidth,
      body: document.body.scrollWidth - window.innerWidth,
      wrapper: wrapper ? wrapper.scrollWidth - wrapper.clientWidth : null,
    }
  })
}

test.describe.serial('Supervisors Portal width with unread notifications', () => {
  test.beforeAll(async () => {
    await clearRows()
    const row = (recipient: string, title: string) => ({
      recipient_user_id: recipient,
      kind: 'e2e.portal_width',
      priority: 'medium',
      detachment_id: DETACHMENT_ID,
      title,
      body: 'Seeded by e2e/supervisors-portal-width.spec.ts',
    })
    const { error } = await admin().from('supervisor_notifications').insert([
      ...Array.from({ length: UNREAD }, (_, i) => row(SUPERVISOR_USER_ID, `${SUPERVISOR_ROW} ${i + 1}`)),
      // The admin's own row proves the admin's preview LOADED — an errored
      // load shows no rows at all, which would pass the isolation check too.
      row(ADMIN_USER_ID, ADMIN_ROW),
    ])
    if (error) throw new Error(`seed failed: ${error.message}`)
  })
  test.afterAll(clearRows)

  test.describe('as the supervisor', () => {
    test.use({ storageState: 'e2e/.auth/supervisor.json' })

    // Below md (768px) the desktop tab strip is display:none and the fixed
    // bottom bar takes over with its OWN Notifications TabBadge. That bar is
    // position:fixed, so its badge cannot widen the document — the 390 case
    // does not test badge containment. It proves the phone page fits with the
    // unread state actually rendered (the visible badge makes that
    // non-vacuous) and catches any other phone-only overflow.
    const WINDOWS = [
      { width: 1280, height: 800, nav: 'strip' },
      { width: 1024, height: 800, nav: 'strip' },
      { width: 390, height: 844, nav: 'bottom-bar' },
    ] as const

    for (const { width, height, nav } of WINDOWS) {
      test(`page is never wider than a ${width}px window`, async ({ page }) => {
        await page.setViewportSize({ width, height })
        await gotoResilient(page, PORTAL)
        // The bug needs the tab badge on screen — wait until the unread count
        // has loaded (the bell and the tab badge read the same rows).
        await expect(page.locator('[data-portal-bell]')).toHaveAttribute('aria-label', /\(\d+ unread\)/, { timeout: 20_000 })
        if (nav === 'strip') {
          // The desktop tab strip's Notifications badge — the element that
          // escaped. It may sit scrolled out of the strip, so attached, not visible.
          await expect(
            page.locator('div.overflow-x-auto a', { hasText: 'Notifications' }).locator('span.bg-rose-500'),
          ).toBeAttached()
        } else {
          // The phone's badge, in the fixed bottom bar. Visible (not just
          // attached): the strip's copy is in the DOM but display:none here, so
          // asserting on it would pass without the badge being rendered at all.
          const bar = page.locator('nav[aria-label="Portal navigation"]')
          await expect(bar).toBeVisible()
          await expect(bar.locator('a', { hasText: 'Notifications' }).locator('span.bg-rose-500')).toBeVisible()
        }
        const o = await overflow(page)
        expect(o.wrapper, 'portal wrapper (div.overflow-x-clip around the header) not found').not.toBeNull()
        expect(o).toEqual({ page: 0, body: 0, wrapper: 0 })
      })
    }

    test('the bell opens the preview, and a tap marks that one read', async ({ page }) => {
      await gotoResilient(page, PORTAL)
      const bell = page.locator('[data-portal-bell]')
      await expect(bell).toHaveAttribute('aria-label', /\(\d+ unread\)/, { timeout: 20_000 })
      const before = Number((await bell.getAttribute('aria-label'))!.match(/\((\d+) unread\)/)![1])

      await bell.click()
      const preview = page.getByRole('dialog', { name: 'Notifications preview' })
      await expect(preview).toBeVisible()
      // Opening the preview must not widen the page either.
      expect((await overflow(page)).page).toBe(0)

      const first = preview.getByRole('button', { name: new RegExp(SUPERVISOR_ROW) }).first()
      await expect(first).toBeVisible()
      const title = (await first.locator('p').first().textContent())!.trim()
      await first.click()

      await expect(bell).toHaveAttribute('aria-label', before - 1 > 0 ? `Notifications (${before - 1} unread)` : 'Notifications')
      // The tab-strip badge polls on its own 60s clock; the bell nudges it, so
      // it must agree within seconds, not on the next poll.
      const tabBadge = page.locator('div.overflow-x-auto a', { hasText: 'Notifications' }).locator('span.bg-rose-500 [aria-hidden="true"]')
      if (before - 1 > 0) await expect(tabBadge).toHaveText(String(before - 1), { timeout: 10_000 })
      else await expect(tabBadge).toHaveCount(0, { timeout: 10_000 })
      await expect.poll(async () => {
        const { data } = await admin().from('supervisor_notifications').select('read_at').eq('title', title).single()
        return data?.read_at ?? null
      }, { timeout: 15_000 }).not.toBeNull()
    })
  })

  test.describe('as an admin', () => {
    // Default storage state is the admin (playwright.config.ts).
    test("the admin's portal bell does not list a supervisor's notifications", async ({ page }) => {
      await gotoResilient(page, PORTAL)
      // gotoResilient settles on the server-rendered <h1>; a click before
      // hydration opens nothing. The client-set unread label (the admin has
      // their own seeded row) proves the bell is live.
      const bell = page.locator('[data-portal-bell]')
      await expect(bell).toHaveAttribute('aria-label', /\(\d+ unread\)/, { timeout: 20_000 })
      await bell.click()
      const preview = page.getByRole('dialog', { name: 'Notifications preview' })
      await expect(preview).toBeVisible()
      // Loaded (the admin's own row is there), and none of the supervisor's.
      await expect(preview.getByText(ADMIN_ROW)).toBeVisible({ timeout: 15_000 })
      await expect(preview.getByText(SUPERVISOR_ROW)).toHaveCount(0)
    })
  })
})
