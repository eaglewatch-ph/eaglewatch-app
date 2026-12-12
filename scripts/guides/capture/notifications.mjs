// scripts/guides/capture/notifications.mjs
//
// supervisors-portal/notifications.png — the guide supervisor's inbox on a
// phone, scrolled until the cards fill the frame (the portal's tall dark scope
// panel would otherwise take most of the screen). Rows come from
// world/notifications.mjs: five unread (blue dot) and five read, critical /
// high / medium / low borders. Signed in as the guide supervisor.

import { GUIDE_SUPERVISOR } from '../guide-world.mjs'

export async function capture(h) {
  const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.PHONE)
  await h.go(page, '/dashboard/supervisors-portal/notifications')
  const title = page.getByRole('heading', { name: 'Notifications', level: 1 })
  await title.waitFor()
  // The count line is what the bell and badge agree with: wait for the real text.
  await page.getByText(/\d+ unread · \d+ total/).waitFor()
  await h.scrollUnderHeader(page, title, 70)
  await h.blur(page)
  await h.shot(page, h.OUT.portal, 'notifications')
  await page.context().close()
}
