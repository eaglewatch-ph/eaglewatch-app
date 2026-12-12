// e2e/activity-drawer.spec.ts
//
// Recent Activity drawer (Sprint 7 / S5): the sticky right-edge button is
// mounted in the admin LAYOUT, so it must exist on non-dashboard admin
// pages too. Opening it shows the drawer with tabs + either events or the
// empty state; Escape closes it and the "View all" link targets the
// full-page feed. No seeding needed — the stream may legitimately be empty
// in the CI database.

import { test, expect } from './fixtures/test'

test.describe('Recent Activity drawer', () => {
  test('opens from a non-dashboard admin page, tabs work, Escape closes', async ({ page }) => {
    await page.goto('/dashboard/admin/deployment/guard-movement')

    const trigger = page.getByRole('button', { name: /recent activity/i })
    await expect(trigger).toBeVisible()

    await trigger.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    // Title via heading role — a bare getByText('Recent activity') would
    // ALSO match the "No recent activity." empty state (substring,
    // case-insensitive) and trip strict mode on an empty CI database.
    await expect(dialog.getByRole('heading', { name: 'Recent activity' })).toBeVisible()

    // Tabs render and switch.
    await dialog.getByRole('tab', { name: 'Movements' }).click()
    await expect(dialog.getByRole('tab', { name: 'Movements' })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    // Content settles to either events or the empty state (never a stuck skeleton).
    await expect(
      dialog
        .locator('#drawer-activity-tabpanel li')
        .first()
        .or(dialog.getByText(/No recent activity/)),
    ).toBeVisible()

    // View-all link present and points at the full feed.
    await expect(dialog.getByRole('link', { name: /view all/i })).toHaveAttribute(
      'href',
      '/dashboard/admin/activity',
    )

    // Escape closes (Radix).
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })

  test('drawer button exists on the dashboard landing too', async ({ page }) => {
    await page.goto('/dashboard/admin')
    await expect(page.getByRole('button', { name: /recent activity/i })).toBeVisible()
  })
})
