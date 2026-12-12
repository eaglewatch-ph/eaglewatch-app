// scripts/guides/capture/licences.mjs
//
// Figures for the guide's "Expired Security Licences" section, signed in as the guide supervisor (all three sites in scope).
// The page is opened the way a supervisor gets there: 201 Files (Expiring Docs) → the Licences pill. Data from world/licences.mjs.
//
//   licences.png          the list, "Include renewals in review" ticked: the expired guard first, then the renewal in review,
//                         then the licences expiring in the next 30 days
//   licences-no-date.png  the same page with Window = "No licence date": the guards with no date, the gray tag, no Notify now
//   licences-detail.png / licences-no-date-detail.png
//                         the same two lists cropped to the columns the captions name (Licence expiry → Flags), so a phone reader gets
//                         text large enough to read; the full-width figures above show the whole page
//
// Unlike the other portal figures these are desktop clips (hi-dpi): the list is a twelve-column table, which on a phone shows only the
// first three columns and needs a sideways swipe to reach the licence date and the tags. The page's content column is capped at 72rem,
// a few px short of the table, so the cap is lifted to 80rem for the clip: the whole table shows without a scroll bar. The clip starts at
// the "201 Files" heading (the sidebar and the portal header are out) and ends under the last row shown.
// Nothing is ticked, notified or filed: the figures are a read of the page.

import { GUIDE_SUPERVISOR } from '../guide-world.mjs'

const EXPIRING = '/dashboard/supervisors-portal/expiring-files'
const ROWS_SHOWN = 4

/** Open Licences from the 201 Files page by tapping the pill, then wait for the list. */
async function openLicences(h, page) {
  await h.go(page, EXPIRING)
  await page.addStyleTag({ content: '.max-w-6xl { max-width: 80rem !important; }' })
  await page.getByRole('tab', { name: 'Licences' }).click()
  await page.getByLabel('Window').waitFor()
  await page.waitForLoadState('networkidle')
  await h.settle(page)
}

/** Clip from the page heading to the bottom of row `rows` (1-based) of the table, full width of the content column. */
async function clipThroughRow(page, rows) {
  const box = await page.evaluate((n) => {
    const heading = [...document.querySelectorAll('h1')].find((e) => e.textContent.trim() === '201 Files')
    const table = document.querySelector('table')
    const trs = table.querySelectorAll('tbody tr')
    const last = trs[Math.min(n, trs.length) - 1].getBoundingClientRect()
    const column = heading.parentElement.parentElement.getBoundingClientRect()
    const top = heading.getBoundingClientRect().top + window.scrollY
    return { x: column.left, y: top - 12, width: column.width, height: last.bottom + window.scrollY - top + 24 }
  }, rows)
  return box
}

/** Clip the table from the `from` column header to the `to` one (lower-case prefixes), header row through row `rows`, with a small margin. */
async function clipColumns(page, from, to, rows) {
  return page.evaluate(([a, b, n]) => {
    const th = (t) => [...document.querySelectorAll('table thead th')].find((e) => e.textContent.trim().toLowerCase().startsWith(t))
    const left = th(a).getBoundingClientRect()
    const right = th(b).getBoundingClientRect()
    const head = document.querySelector('table thead').getBoundingClientRect()
    const trs = document.querySelectorAll('table tbody tr')
    const last = trs[Math.min(n, trs.length) - 1].getBoundingClientRect()
    return { x: left.left - 8, y: head.top + window.scrollY - 8, width: right.right - left.left + 16, height: last.bottom - head.top + 16 }
  }, [from, to, rows])
}

export async function capture(h) {
  // 1 · the list
  {
    const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.DESKTOP_HIDPI)
    await openLicences(h, page)
    // The box writes ?pending=1 to the URL and the list is re-read on the server: click, then wait for it.
    await page.getByLabel('Include renewals in review').click()
    await page.waitForURL(/pending=1/)
    await page.getByText('Renewal in review').first().waitFor()
    await page.waitForLoadState('networkidle')
    await h.settle(page)
    await h.blur(page)
    const clip = await clipThroughRow(page, ROWS_SHOWN)
    await h.shot(page, h.OUT.portal, 'licences', { fullPage: true, clip })
    const detail = await clipColumns(page, 'licence expiry', 'flags', ROWS_SHOWN)
    await h.shot(page, h.OUT.portal, 'licences-detail', { fullPage: true, clip: detail })
    await page.context().close()
  }
  // 2 · the No licence date window
  {
    const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.DESKTOP_HIDPI)
    await openLicences(h, page)
    const option = await page.locator('#licence-window option', { hasText: 'No licence date' }).first().textContent()
    await page.getByLabel('Window').selectOption({ label: option })
    await page.getByText('No licence date on file').first().waitFor()
    await page.waitForLoadState('networkidle')
    await h.settle(page)
    await h.blur(page)
    const clip = await clipThroughRow(page, ROWS_SHOWN)
    await h.shot(page, h.OUT.portal, 'licences-no-date', { fullPage: true, clip })
    const detail = await clipColumns(page, 'licence expiry', 'flags', ROWS_SHOWN)
    await h.shot(page, h.OUT.portal, 'licences-no-date-detail', { fullPage: true, clip: detail })
    await page.context().close()
  }
}
