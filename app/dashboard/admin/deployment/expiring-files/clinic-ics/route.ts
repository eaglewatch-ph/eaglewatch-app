// app/dashboard/admin/deployment/expiring-files/clinic-ics/route.ts
//
// "Add to calendar (.ics)" download for the medical officer — one all-day
// event per clinic month over the next 12 months. Route handlers do NOT run
// the segment's layout, so the deployment view gate is re-applied here
// (mirrors the sibling chase-PDF routes).
import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { loadMedicalWorldState } from '@/lib/doc201/medical-reader'
import { loadClinicEpisodes } from '@/lib/doc201/clinic-planner-server'
import { buildClinicIcs, withGuardCohorts } from '@/lib/doc201/clinic-ics'
import { basisLine } from '@/lib/doc201/freshness-labels'

export const dynamic = 'force-dynamic'

export async function GET() {
  await requireAdminSection('deployment')
  const supabase = await createClient()
  const today = todayPHT()
  const [world, episodes] = await Promise.all([
    loadMedicalWorldState(supabase, today),
    loadClinicEpisodes(supabase, today),
  ])
  // The headline is distinct guards (the capacity planner's unit); a failed guard read is an error, never a calendar of
  // document counts under the words "guards due" (see the decision in lib/doc201/clinic-ics.ts).
  if (!episodes) return new NextResponse('Clinic months are unavailable right now.', { status: 503 })

  // A downloaded event sits in the medical officer's calendar long after this
  // page is closed — it carries its own provenance so a cohort count sourced
  // from a stale APE column can't be mistaken for today's picture.
  const ics = buildClinicIcs(
    withGuardCohorts(world.monthlyCohorts, episodes.cohorts),
    new Date().toISOString(),
    basisLine(world.medicalFreshness, world.newestAsOf),
  )
  return new NextResponse(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="clinic-months-${today}.ics"`,
      'Cache-Control': 'private, no-store',
    },
  })
}
