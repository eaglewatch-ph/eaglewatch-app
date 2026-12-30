// scripts/guides/capture/nav.mjs — the three "Getting around" figures, on a phone, signed in as the guide supervisor.
//   nav-home-bottom.png  the portal home from the top with the bottom bar (Dashboard, Roster, Daily Reports, Inbox, More)
//   nav-more-sheet.png   the More sheet open over the home (Movements, Inspections, Manhour Chart (DMC), … Guide)
//   nav-header.png       the header's Detachment picker open, listing the three guide sites with its search box; nothing else open
// Home is opened with no ?det, so the picker still reads "— pick one —" and every site is in scope (the cards add up across all three).

import { GUIDE_SUPERVISOR } from '../guide-world.mjs'

async function openHome(h) {
  const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.PHONE)
  await h.go(page, '/dashboard/supervisors-portal')
  await page.getByRole('heading', { name: 'At a glance' }).waitFor()
  // The bell's count and the bottom bar badges arrive after hydration: wait for the bar itself.
  await page.getByRole('navigation', { name: 'Portal navigation' }).waitFor()
  await page.waitForTimeout(800)
  return page
}

export async function capture(h) {
  // 1 · bottom bar
  let page = await openHome(h)
  try {
    await h.blur(page)
    await h.shot(page, h.OUT.portal, 'nav-home-bottom')
  } finally { await page.context().close() }

  // 2 · More sheet
  page = await openHome(h)
  try {
    await page.getByRole('navigation', { name: 'Portal navigation' }).getByRole('button', { name: /More/ }).click()
    const sheet = page.getByRole('dialog', { name: 'More' })
    await sheet.waitFor()
    await sheet.getByText('Movements').first().waitFor()
    await page.waitForTimeout(700) // the sheet's slide-in
    await page.mouse.move(195, 60) // off the More button, so the sheet row under it does not show its hover state
    await page.waitForTimeout(200)
    await h.blur(page)
    await h.shot(page, h.OUT.portal, 'nav-more-sheet')
  } finally { await page.context().close() }

  // 3 · detachment picker
  page = await openHome(h)
  try {
    await page.locator('label', { hasText: 'Detachment' }).getByRole('button').click()
    await page.getByRole('combobox').first().waitFor()
    await page.getByRole('option', { name: /Harborview Exchange/ }).waitFor()
    await page.waitForTimeout(300)
    await h.shot(page, h.OUT.portal, 'nav-header')
  } finally { await page.context().close() }
}
