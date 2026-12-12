import { normalizeStoreName, rankCandidates } from '@/lib/mcdo-stores/match'
import type { StoreLite } from '@/lib/mcdo-stores/match'
import type { CandidateLite, DetachmentLite, SiteResolution } from './types'

export function normalizeSite(name: string): string {
  return normalizeStoreName(name)
}

// aliases: { normalizedSiteName -> detachmentId } from idof_import_aliases.
// Resolution ladder: alias -> exact normalized single hit -> unresolved with
// fuzzy candidates (human confirms in bucket 5; we never auto-link on fuzzy).
export function resolveSites(
  siteNames: string[],
  detachments: DetachmentLite[],
  aliases: Record<string, string>,
): Record<string, SiteResolution> {
  const byId = new Map(detachments.map((d) => [d.id, d]))
  const byNorm = new Map<string, DetachmentLite[]>()
  for (const d of detachments) {
    const key = normalizeSite(d.name)
    byNorm.set(key, [...(byNorm.get(key) ?? []), d])
  }
  // Adapter pool for the shared matcher (it reads only store_name + region).
  const pool: StoreLite[] = detachments.map((d) => ({
    id: d.id, store_code: '', store_name: d.name, region: d.area, pc: null, agency: null,
  }))

  const out: Record<string, SiteResolution> = {}
  for (const site of new Set(siteNames)) {
    const norm = normalizeSite(site)

    const aliasTarget = aliases[norm] ? byId.get(aliases[norm]) : undefined
    if (aliasTarget) {
      out[site] = { kind: 'resolved', detachmentId: aliasTarget.id, detachmentName: aliasTarget.name, via: 'alias' }
      continue
    }

    const exact = byNorm.get(norm) ?? []
    if (exact.length === 1) {
      out[site] = { kind: 'resolved', detachmentId: exact[0].id, detachmentName: exact[0].name, via: 'exact' }
      continue
    }

    const candidates: CandidateLite[] =
      exact.length > 1
        ? exact.map((d) => ({ id: d.id, name: d.name, status: d.status, score: 100, band: 'high' as const }))
        : rankCandidates(site, pool, { limit: 5 }).map((c) => ({
            id: c.store.id,
            name: c.store.store_name,
            status: byId.get(c.store.id)?.status ?? '',
            score: c.score,
            band: c.band,
          }))
    out[site] = { kind: 'unresolved', candidates }
  }
  return out
}
