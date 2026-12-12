// app/dashboard/admin/human-resources/experience/awol-90d/data.ts
// One loader shared by the page and its CSV export route (same posture as
// backfill/data.ts) so the two can never disagree about what the deep-dive
// counts. Deliberately company-wide and trailing-12-month — see
// lib/experience/awol90.ts for why there is no unit/window facet here.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadExperienceData } from '@/lib/experience/load'
import { lostRows, trailing12Months } from '@/lib/experience/flow'
import {
  awol90Kpis, awolHireCohorts, awolTimingBuckets, earlyAwolByUnit, earlyAwolGuardRows,
  highChurnUnits, hireEvents,
  type Awol90Kpis, type AwolCohortRow, type AwolGuardRow, type AwolTimingBucket, type AwolUnitRow,
} from '@/lib/experience/awol90'

export type Awol90Data = {
  today: string
  /** First day of the oldest trailing-12 bucket — for "matching window" deep links. */
  trailing12From: string
  kpis: Awol90Kpis
  timing: AwolTimingBucket[]
  byDetachment: { rows: AwolUnitRow[]; unresolvedEarly: number }
  byClient: { rows: AwolUnitRow[]; unresolvedEarly: number }
  cohorts: AwolCohortRow[]
  highChurn: AwolUnitRow[]
  guards: AwolGuardRow[]
}

export async function loadAwol90(admin: SupabaseClient): Promise<Awol90Data> {
  const data = await loadExperienceData(admin)

  const name = (id: string) => data.guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => data.guardMeta.get(id)?.code ?? null
  // Terminated sites stay in the analysis (their AWOLs happened) but wear a
  // marker so a closed site isn't read as an active problem to go fix.
  const detLabel = (id: string | null) => {
    if (!id) return 'Unassigned'
    const nm = data.detNames.get(id) ?? 'Unknown'
    return data.detStatus.get(id) === 'terminated' ? `${nm} (terminated)` : nm
  }

  // Full trailing-12 window (page.tsx builds its `lost12` the same way) —
  // scope only affects years-lost figures this page never shows.
  const lost12 = lostRows(
    data.lostEpisodes, data.factsById, { start: '0001-01-01', end: data.today }, 'ew', name, code, detLabel,
  )
  const hires = hireEvents(data.gainedEpisodes, data.lostEpisodes, data.today)

  const detResolver = (detachmentId: string | null) =>
    detachmentId ? { id: detachmentId, label: detLabel(detachmentId) } : null
  const clientResolver = (detachmentId: string | null) => {
    const c = detachmentId ? data.detToClient.get(detachmentId) : undefined
    return c ? { id: c.id, label: c.name } : null
  }

  const byDetachment = earlyAwolByUnit(lost12, hires, detResolver)
  const byClient = earlyAwolByUnit(lost12, hires, clientResolver)

  return {
    today: data.today,
    trailing12From: `${trailing12Months(data.today)[0]}-01`,
    kpis: awol90Kpis(lost12),
    timing: awolTimingBuckets(lost12),
    byDetachment,
    byClient,
    cohorts: awolHireCohorts(hires, data.lostEpisodes, data.today),
    highChurn: highChurnUnits(byDetachment.rows),
    guards: earlyAwolGuardRows(lost12, detId => (detId ? data.detToClient.get(detId)?.name ?? null : null)),
  }
}
