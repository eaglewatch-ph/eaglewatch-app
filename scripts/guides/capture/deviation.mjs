// scripts/guides/capture/deviation.mjs — figure for section "deviation" (needs world/dmc.mjs + world/deviation.mjs).
// deviation.png  the deviation total and the three site rows for the PREVIOUS payroll cut-off: Harborview and Bayfront red ▼, Lakeside green ▲.
// The previous cut-off because a running one counts authorized hours for days still to come, so every site would read red.

import { GUIDE_SUPERVISOR, cutoffOf, addDays, todayPHT } from '../guide-world.mjs'

export async function capture(h) {
  const { browser, newPage, go, shot, scrollUnderHeader, blur, PHONE, OUT } = h
  const previous = cutoffOf(addDays(cutoffOf(todayPHT()).start, -1))
  const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
  try {
    await go(page, `/dashboard/supervisors-portal/manhour-deviation?periodStart=${previous.start}&periodEnd=${previous.end}`)
    // The "Deviation" totals card's own label (a div): not the page heading, the table's Deviation column group or the note.
    const total = page.locator('div.uppercase', { hasText: /^Deviation$/ })
    await total.waitFor()
    // Anchored on the card below Authorized / Actual, which go behind the header, so all three site rows fit.
    await scrollUnderHeader(page, total, 80)
    // The table scrolls sideways on a phone; bring the Deviation columns (▼ / ▲) beside the sticky Detachment column.
    await page.evaluate(() => {
      const table = document.querySelector('table')
      let box = table.parentElement
      while (box && box.scrollWidth <= box.clientWidth + 1) box = box.parentElement
      const heads = [...table.querySelectorAll('thead th')]
      const total = heads.find((th) => /total\s*dev/i.test(th.textContent ?? ''))
      // The Total Dev column starts right at the edge of the sticky Detachment column, so its ▼ / ▲ pills are not hidden behind it.
      if (box) box.scrollLeft = total ? total.offsetLeft - heads[0].offsetWidth + 4 : box.scrollWidth
    })
    await blur(page)
    await shot(page, OUT.portal, 'deviation')
  } finally {
    await page.context().close()
  }
}
