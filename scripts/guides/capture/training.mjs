// scripts/guides/capture/training.mjs
//
// supervisors-portal/training.png — the Onboarding & Training page on a phone:
// the end of the "Overdue / stuck" rows and the start of "Due soon" (the
// stat tiles are above, out of frame; the section counts match them). Data from world/training.mjs. Signed in as the guide
// supervisor; quietSupervisorTraining first, because signing in enrols him in
// the default curriculum (see the world file) and he would show up as a row.
//
// NOTE: the portal page renders no Nudge button (the client component only
// shows it on the admin surface — TrainingDashboardClient `canNudge`), so this
// figure shows the guide's Overdue / Due soon grouping and progress bars but
// not a Nudge control.

import { serviceClient } from '../lib-guide-auth.mjs'
import { GUIDE_SUPERVISOR } from '../guide-world.mjs'
import { quietSupervisorTraining } from '../world/training.mjs'

export async function capture(h) {
  await quietSupervisorTraining(serviceClient())
  const page = await h.newPage(h.browser, GUIDE_SUPERVISOR.email, h.PHONE)
  await h.go(page, '/dashboard/supervisors-portal/training')
  await page.getByText('Stuck / overdue').first().waitFor()
  await page.getByText('Overdue / stuck').first().waitFor()
  // The Due soon section header, 330px down: the last Overdue rows above it, the Due soon rows below.
  const dueSoon = page.getByText('Due soon', { exact: true }).first()
  await dueSoon.waitFor()
  await h.scrollUnderHeader(page, dueSoon, 330)
  await h.blur(page)
  await h.shot(page, h.OUT.portal, 'training')
  await page.context().close()
}
