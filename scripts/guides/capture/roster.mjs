// scripts/guides/capture/roster.mjs — figures for section "roster" (phone format, signed in as
// the guide supervisor, Harborview Exchange). Seeded by ../world/roster.mjs; exports capture(h).
//
//   roster-matrix.png   the Manpower Roster Computation Table in Cards view
//   roster-onduty.png   On Duty Guards with the Arrivals-due pill and the Sound-off column
//                       (needs ARRIVAL_SOUNDOFF_ENABLED=true on the app being captured; skipped otherwise)
//   roster-actions.png  the 3rd-Day Leave Update modal for the guard on sick leave (nothing is saved)

import { DETACHMENTS, GUIDE_SUPERVISOR } from '../guide-world.mjs'

const ROSTER = `/dashboard/supervisors-portal/roster?det=${DETACHMENTS.harborview.id}`

export async function capture(h) {
  const { browser, newPage, go, shot, scrollUnderHeader, blur, PHONE, OUT } = h
  const open = async () => {
    const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
    await go(page, ROSTER)
    return page
  }

  // ── Computation table, Cards view (the phone default) ────────────────────
  {
    const page = await open()
    await page.getByRole('button', { name: 'How this is computed' }).click()
    const title = page.getByText('Manpower Roster Computation Table', { exact: true })
    await title.waitFor()
    await page.getByText('VI. MDDBDO').waitFor()
    // Anchor on card I (not the title) so the VI card and the Table/Cards toggle below it fit the frame.
    await scrollUnderHeader(page, page.getByText('I. Required Regular + Augment'), 66)
    await blur(page)
    await shot(page, OUT.portal, 'roster-matrix')
    await page.context().close()
  }

  // ── On Duty section: header, Arrivals-due pill, Sound-off pills ──────────
  {
    const page = await open()
    const pill = page.getByRole('button', { name: /^Arrivals due/ })
    const there = await pill.waitFor({ timeout: 5000 }).then(() => true, () => false)
    if (!there) {
      console.warn('[guides] roster-onduty SKIPPED: no "Arrivals due" pill — the app was started without ARRIVAL_SOUNDOFF_ENABLED=true')
    } else {
      await scrollUnderHeader(page, page.getByText('On Duty Guards', { exact: true }), 90)
      await blur(page)
      await shot(page, OUT.portal, 'roster-onduty')
    }
    await page.context().close()
  }

  // ── 3rd-Day Leave Update for the guard on sick leave ─────────────────────
  {
    const page = await open()
    await page.getByRole('button', { name: '+ 3rd Day Update' }).first().click()
    await page.getByText('Calls (2)').waitFor()
    // Typed in but never saved (no "Add Call" click): the fields read as fields instead of blank space.
    await page.locator('input[name="contactedBy"]').fill('Herminio Lacsamana')
    await page.locator('input[name="contactNumber"]').fill('0900 000 0132')
    await page.locator('textarea[name="remarks"]').fill('Called to check on his recovery.')
    await page.waitForTimeout(400)
    await blur(page)
    await shot(page, OUT.portal, 'roster-actions')
    await page.context().close()
  }
}
