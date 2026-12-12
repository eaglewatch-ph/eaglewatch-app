// scripts/guides/capture/dar.mjs
//
// Figures for the supervisors' guide "Daily Reports & the DAR" section, from the
// guide world's Harborview Exchange (world/dar.mjs): four phone figures, signed
// in as the guide supervisor.
//
//   dar-landing.png         Daily Reports landing, Harborview chosen in the header picker
//   dar-day.png             today's DAR: title, date picker, meta strip, deadline banner, first cards
//   dar-post-card.png       one post card expanded (guard, times, the Other-status link)
//   dar-handover-print.png  the end of the page: last post group, Handover notes, the two print buttons
//
// Nothing is typed or saved: a card is only expanded (client state), so the run
// leaves the database exactly as the seed wrote it.

import { DETACHMENTS, GUIDE_SUPERVISOR, HARBORVIEW_POSTS, todayPHT } from '../guide-world.mjs'

const PORTAL = '/dashboard/supervisors-portal/daily-reports'

export async function capture(h) {
  const { browser, newPage, go, settle, shot, scrollUnderHeader, blur, PHONE, OUT } = h
  const det = DETACHMENTS.harborview.id
  const today = todayPHT()
  const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)

  // ── 1. The landing ──────────────────────────────────────────────────────────
  await go(page, `${PORTAL}?det=${det}`)
  await page.getByRole('heading', { name: 'Daily Reports' }).waitFor()
  await page.getByRole('link', { name: '+ DAR' }).waitFor()
  await page.getByText('DAR — last 14 days').waitFor()
  if (await page.getByText('Post inspections today').count() === 0) {
    console.warn('[guides] dar-landing: the "Post inspections today" card is missing — seed the inspections section first')
  }
  await blur(page)
  await shot(page, OUT.portal, 'dar-landing')

  // ── 2. Today's DAR, top of the page ─────────────────────────────────────────
  await go(page, `${PORTAL}/${today}/dar?det=${det}`)
  const title = page.getByRole('heading', { name: DETACHMENTS.harborview.name, level: 1 })
  await title.waitFor()
  await page.getByText(/^Deadline in /).waitFor()
  await scrollUnderHeader(page, title, 58)
  await blur(page)
  await shot(page, OUT.portal, 'dar-day')

  // ── 3. One post card, expanded ──────────────────────────────────────────────
  // P8 (day shift only), filled by the seed: its card shows a guard and times.
  const p8 = HARBORVIEW_POSTS.find((p) => p.code === 'P8')
  const card = page.locator(`#dar-card-${p8.id}-DS`)
  await card.waitFor()
  const otherStatus = card.getByText(/Guard didn.t report\? Other status/)
  // The first tap can land before the page has hydrated; tap again only if nothing opened.
  for (let attempt = 0; attempt < 3 && !(await otherStatus.isVisible()); attempt++) {
    await card.getByRole('button').first().click()
    await otherStatus.waitFor({ timeout: 3000 }).catch(() => {})
  }
  await otherStatus.waitFor()
  // At 390px the two date-time boxes clip the "AM"/"PM" of their 12-hour value, so
  // 19:00 would read as "07:00" next to a 06:55 start. Shrink the text a notch for
  // this one shot so both values show in full; nothing else about the card changes.
  await page.addStyleTag({ content: 'input[type="datetime-local"] { font-size: 12px !important; letter-spacing: -0.3px; }' })
  await settle(page)
  await scrollUnderHeader(page, card, 72)
  await blur(page)
  await shot(page, OUT.portal, 'dar-post-card')

  // ── 4. Handover notes and the two printouts ─────────────────────────────────
  await go(page, `${PORTAL}/${today}/dar?det=${det}`)
  await page.getByText('Handover notes').waitFor()
  // Posts are grouped by area once the site has inspection areas; the areas the
  // signed-in supervisor does not lead start collapsed, so open the last one.
  const areaHeaders = page.locator('[role="button"][aria-expanded]')
  const nAreas = await areaHeaders.count()
  if (nAreas > 0) {
    const last = areaHeaders.nth(nAreas - 1)
    if (await last.getAttribute('aria-expanded') === 'false') await last.click()
  }
  await page.getByRole('link', { name: 'Print physical sign-in sheet' }).waitFor()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await page.waitForTimeout(300)
  await blur(page)
  await shot(page, OUT.portal, 'dar-handover-print')

  await page.context().close()
}
