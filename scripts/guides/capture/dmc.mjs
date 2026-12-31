// scripts/guides/capture/dmc.mjs — figures for section "dmc" (needs world/dmc.mjs and world/dar.mjs seeded).
// dmc-pivot.png     the grid's toolbar (search, "?" legend button) and first rows, scrolled to the cells worth looking at.
// dmc-night.png     the same grid scrolled down to where the Night shift section starts.
// dmc-cell-card.png a cell's detail card (Start tab: photo, submitter, GPS, verified, buttons) over the pivot.
// Harborview only (?det=): with no ?det= the supervisor's three sites stack in one grid.

import { DETACHMENTS, DMC_DAYS, GUIDE_SUPERVISOR, addDays, cutoffOf, todayPHT } from '../guide-world.mjs'

export async function capture(h) {
  const { browser, newPage, go, settle, shot, scrollUnderHeader, blur, PHONE, OUT } = h
  const today = todayPHT()
  const firstColumn = addDays(today, -DMC_DAYS.first) // three columns: today-5 … today-3 hold the amber/red/sky cells (world/dmc.mjs)
  const k = Math.round((Date.parse(`${firstColumn}T12:00:00Z`) - Date.parse(`${cutoffOf(today).start}T12:00:00Z`)) / 86_400_000)
  const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
  try {
    await go(page, `/dashboard/supervisors-portal/dmc?det=${DETACHMENTS.harborview.id}`)
    const legend = page.getByRole('button', { name: 'What the colours mean' })
    await legend.waitFor()
    // Scroll the grid sideways so the framed columns sit beside the sticky name column.
    await page.evaluate((col) => {
      const table = document.querySelector('table')
      let box = table.parentElement
      while (box && box.scrollWidth <= box.clientWidth + 1) box = box.parentElement
      const th = table.querySelectorAll('thead th')[1 + col]
      if (box && th) box.scrollLeft = th.offsetLeft - 200
    }, k)
    await scrollUnderHeader(page, legend, 70)
    await blur(page)
    await shot(page, OUT.portal, 'dmc-pivot')

    // The Day shift list alone is taller than the screen, so the Night shift section gets its own figure.
    const night = page.locator('tr', { hasText: /^\s*Night shift/ }).first()
    await scrollUnderHeader(page, night, 200)
    await blur(page)
    await shot(page, OUT.portal, 'dmc-night')
    await scrollUnderHeader(page, legend, 70)

    // The middle column's 14-hour cell (world/dmc.mjs, kind 'ext14'). Its guard changes with the weekday: the seed skips one who is off.
    const middle = 1 + k + (DMC_DAYS.first - DMC_DAYS.middle)
    await page.locator(`tbody tr td:nth-child(${middle + 1})`).filter({ hasText: /^\s*14(?!\d)/ }).first().click()
    await page.getByText('Submitted by').first().waitFor()
    await settle(page, 600)
    await blur(page)
    await shot(page, OUT.portal, 'dmc-cell-card')
  } finally {
    await page.context().close()
  }
}
