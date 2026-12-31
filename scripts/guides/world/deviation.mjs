// scripts/guides/world/deviation.mjs
//
// Guide-world section "deviation": the Manhour Deviation page compares each site's authorized
// hours (IDOF, base.mjs) with the hours_rendered of its dtr_entries over a payroll cut-off. The
// DTR comes from sound-offs (see dmc.mjs), so this section gives Lakeside Commerce Hub and Bayfront
// Logistics Park their sound-offs for the PREVIOUS cut-off (Harborview's come with section "dmc").
// The previous cut-off, not the current one, because the page counts authorized hours for every day
// of the period including the days still to come, so mid-period every site reads red; a finished
// cut-off lets one site honestly run over.
//
// Outcome for the 15 days (each site's rota is in dmc.mjs isOff):
//   Lakeside   6 guards a day = authorized, but half the shifts run 14 h  → about +8 %  (green ▲)
//   Bayfront   day shift full, the 2 night guards each rest one day in 7   → about −6 %  (red ▼)
//   Harborview 18 day guards of 20 authorized (see dmc.mjs)                → about −6 %  (red ▼)
// Present headcount never exceeds the authorized total, so no cell is flagged "Duplicate sound-off".
// Only the previous cut-off is seeded: the current one belongs to the DAR section's rota.
// Ids: guideId('a301', n) sound-offs (shared id space with dmc.mjs, told apart by guard).

import { ensureCalendar, ensureGuardAccounts, ensureSoundoffPhotos, planSite, revertSites, writeSite } from './dmc.mjs'

const SITES = ['lakeside', 'bayfront']

export async function seed(ctx) {
  await ensureCalendar(ctx)
  await ensureGuardAccounts(ctx)
  const photoUrl = await ensureSoundoffPhotos(ctx)
  await revertSites(ctx, SITES, ['a301', 'a301'])
  for (const detKey of SITES) {
    await writeSite(ctx, planSite({ detKey, today: ctx.today, photoUrl, withSpecials: false, periodsOnly: 'previous' }))
  }
}

export async function revert(ctx) {
  await revertSites(ctx, SITES, ['a301', 'a301'])
}
