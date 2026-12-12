// lib/dmc/dar-coverage-narrow.ts
//
// Pure. loadDarContext reads with the SERVICE ROLE, so session RLS (which keeps a covering SA / supervisor to the covered dates)
// does not apply to it. For a store the viewer reaches through coverage ALONE (DmcScopeLoad.coverageOnly) the context must hold
// only (store, date) pairs inside a coverage window: otherwise the sessions of every other day of the period would surface as
// missing / duplicate guard names and sound-off suggestions. Own-scope stores keep the whole period (a store that is both own
// and covered is never listed in `coverageOnly.ids`). Read-only widening: coverers read covered dates, they never write.
import { isCoveredOn, type CoverageWindow } from '@/lib/coverage-windows-core'
import type { DarContext } from '@/lib/dmc/dar-context'
import type { ResolutionLite, SoundoffSession } from '@/lib/dmc/dar-source'

export function narrowDarContextToCoverage(
  ctx: DarContext,
  coverageOnly: { ids: readonly string[]; windows: readonly CoverageWindow[] } | undefined,
): DarContext {
  if (!coverageOnly || coverageOnly.ids.length === 0) return ctx
  const only = new Set(coverageOnly.ids)
  const allowed = (detachmentId: string, date: string) => !only.has(detachmentId) || isCoveredOn(coverageOnly.windows, detachmentId, date)

  const ownedByDet = new Map<string, Set<string>>()
  for (const [det, dates] of ctx.ownedByDet) {
    const kept = new Set([...dates].filter((d) => allowed(det, d)))
    if (kept.size > 0) ownedByDet.set(det, kept)
  }
  const sessionsByDet = new Map<string, SoundoffSession[]>()
  for (const [det, list] of ctx.sessionsByDet) {
    const kept = list.filter((s) => allowed(det, s.workDate))
    if (kept.length > 0) sessionsByDet.set(det, kept)
  }
  // Key: `${detachmentId}|${guardId}|${workDate}`.
  const resolutionsByKey = new Map<string, ResolutionLite[]>()
  for (const [key, list] of ctx.resolutionsByKey) {
    const [det, , date] = key.split('|')
    if (allowed(det, date)) resolutionsByKey.set(key, list)
  }
  const ownsFromByDet = new Map([...ctx.ownsFromByDet].filter(([det]) => !only.has(det) || ownedByDet.has(det)))
  return { ...ctx, ownedByDet, ownsFromByDet, sessionsByDet, resolutionsByKey }
}
