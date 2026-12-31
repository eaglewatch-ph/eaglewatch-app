// scripts/guides/capture/home.mjs — the two Dashboard figures, on a phone, signed in as the guide supervisor
// (all three sites in scope; the cards come from every other section's rows plus world/home.mjs).
// pii-ok: card titles, not people
//   home-cards.png       the "To do" section: one row per thing that needs action (780 px wide clip)
//   home-deep-cards.png  some of the "Good to know" cards (DEEP_CARDS), in page order; the cards between them are hidden
//                        for the clip, to keep the picture short
// The fixed bottom bar and top bar are hidden for the clips: a clip is stitched from the whole page, so a fixed bar would land mid-image.

import { GUIDE_SUPERVISOR } from '../guide-world.mjs'

// Site health, out guards, allowance and birthdays.
const DEEP_CARDS = ['My Sites', 'Out Guards', 'My Allowance', 'Birthdays']

export async function capture(h) {
  const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.PHONE)
  try {
    await h.go(page, '/dashboard/supervisors-portal')
    await page.getByRole('heading', { name: 'To do', exact: true }).waitFor()
    await page.getByRole('heading', { name: 'Good to know', exact: true }).waitFor()
    // The to-do list and every card stream in behind a Suspense skeleton (a card with nothing to say renders nothing):
    // wait until no skeleton is left.
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"], .animate-pulse'))
    await page.addStyleTag({ content: 'nav[aria-label="Portal navigation"], header { display: none !important; }' })
    await page.waitForTimeout(500)
    await h.blur(page)
    const pageBox = async (loc) => {
      await loc.scrollIntoViewIfNeeded()
      return loc.evaluate((e) => { const r = e.getBoundingClientRect(); return { x: 0, y: r.top + window.scrollY, w: r.width, h: r.height } })
    }
    const card = (title) => page.getByText(title, { exact: true }).first().locator('xpath=ancestor::div[contains(@class,"rounded")][1]')

    // 1 · the to-do list
    const toDo = page.locator('section', { has: page.getByRole('heading', { name: 'To do', exact: true }) })
    const g = await pageBox(toDo)
    await h.shot(page, h.OUT.portal, 'home-cards', { fullPage: true, clip: { x: 0, y: Math.max(0, g.y - 12), width: 390, height: g.h + 24 } })

    // 2 · the deeper cards
    for (const t of DEEP_CARDS) {
      const b = await pageBox(card(t))
      console.log(`[guides] card ${t}: y=${Math.round(b.y)} h=${Math.round(b.h)}`)
    }
    // One grid holds every deeper card, one child per card: hide the children that are not in DEEP_CARDS.
    await page.evaluate((keep) => {
      const leaf = (t) => [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && e.textContent.trim() === t)
      const first = leaf(keep[0])
      const last = leaf(keep[keep.length - 1])
      let grid = first
      while (grid && !grid.contains(last)) grid = grid.parentElement
      for (const child of grid.children) {
        if (!keep.some((t) => child.textContent.trim().startsWith(t))) child.style.display = 'none'
      }
    }, DEEP_CARDS)
    await page.waitForTimeout(300)
    const a = await pageBox(card(DEEP_CARDS[0]))
    const z = await pageBox(card(DEEP_CARDS[DEEP_CARDS.length - 1]))
    await h.shot(page, h.OUT.portal, 'home-deep-cards', { fullPage: true, clip: { x: 0, y: a.y - 12, width: 390, height: z.y + z.h - a.y + 24 } })
  } finally {
    await page.context().close()
  }
}
