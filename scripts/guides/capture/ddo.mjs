// scripts/guides/capture/ddo.mjs
//
// supervisors-portal/ddo-list.png — Duty Detail Orders on a phone, scrolled so
// the "Roster changed? Request a fresh DDO" panel and the first DDO rows (with
// their status pills) are both in frame. Data from world/ddo.mjs. The record
// table scrolls sideways on a phone; it is scrolled across so the DDO number
// and the Status pill column sit in view together. Nothing is requested or
// clicked: the figure is a read of the page.

import { GUIDE_SUPERVISOR } from '../guide-world.mjs'

export async function capture(h) {
  const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.PHONE)
  await h.go(page, '/dashboard/supervisors-portal/ddo')
  const panel = page.getByText('Roster changed? Request a fresh DDO')
  await panel.waitFor()
  await page.getByText('Requested ✓').waitFor()
  await page.getByText(/\d+ records?/).waitFor()
  await h.scrollUnderHeader(page, panel, 90)
  // Slide the table so the Status column ends at the right edge of the screen.
  await page.locator('table').first().evaluate((table) => {
    const box = table.parentElement
    const th = [...table.querySelectorAll('th')].find((t) => t.textContent.trim() === 'Status')
    box.scrollLeft = th.offsetLeft + th.offsetWidth - box.clientWidth + 6
  })
  await page.waitForTimeout(200)
  await h.blur(page)
  await h.shot(page, h.OUT.portal, 'ddo-list')
  await page.context().close()
}
