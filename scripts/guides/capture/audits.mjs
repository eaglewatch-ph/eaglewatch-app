// scripts/guides/capture/audits.mjs — figures for section "audits" (needs world/audits.mjs, seeded just before: the SLA clock is real time).
// audits-card.png    the first audit expanded: awaiting/responded counts, the SLA badge, then its discrepancy rows.
// audits-justify.png an Undertime discrepancy expanded (DAR vs biometric) with one sentence typed in the justification form. Never submitted.
//
// On a phone the sticky filter bar (all the type chips) is taller than the viewport, so once the page is scrolled it
// covers the screen: both figures are clipped out of the full-page render instead, and the rows are opened with a DOM click.

import { GUARDS, GUIDE_SUPERVISOR } from '../guide-world.mjs'

export async function capture(h) {
  const { browser, newPage, go, shot, blur, PHONE, OUT } = h
  const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
  const pageY = async (el, pad) => Math.max(0, (await el.boundingBox()).y + (await page.evaluate(() => window.scrollY)) - pad)
  try {
    await go(page, '/dashboard/supervisors-portal/manhour-audits')
    await page.getByRole('heading', { name: 'Manhour Audits' }).waitFor()
    const card = page.getByRole('button', { name: /Harborview Exchange/ }).first()
    await card.evaluate((e) => e.click())
    await page.getByText('Justify All').waitFor()
    // A full-page picture draws the fixed bars where the first screen ends, across the middle of the card.
    await page.addStyleTag({ content: 'nav[aria-label="Portal navigation"], header { display: none !important; }' })
    await blur(page)
    await shot(page, OUT.portal, 'audits-card', { fullPage: true, clip: { x: 0, y: await pageY(card, 8), width: 390, height: 844 } })

    const cabangbang = GUARDS.find((g) => g.last === 'Cabangbang')
    const row = page.getByRole('button', { name: new RegExp(cabangbang.last) }).first()
    await row.evaluate((e) => e.click())
    await page.getByLabel('Justify this discrepancy').fill('Guard was relieved at 17:00 after the relief guard arrived early; the turnover is recorded in the DAR notes.')
    await blur(page)
    // Back to the top first: the fixed header and the sticky filter bar are drawn where the scroll position puts them.
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(400)
    await shot(page, OUT.portal, 'audits-justify', { fullPage: true, clip: { x: 0, y: await pageY(row, 24), width: 390, height: 844 } })
  } finally {
    await page.context().close()
  }
}
