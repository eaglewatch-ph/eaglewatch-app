// app/dashboard/admin/clients/detachments/map/experience-actions.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { rawDetachmentToMapRow, markerShapeForStatus, type MapRow } from './pin-record'
import type { LensPin } from '@/lib/map-lenses/types'
import { crewExperienceByDetachment } from '@/lib/experience/minimums'
import { BAND_COLORS } from '@/lib/experience/constants'
import type { ExperienceBand, GuardFact } from '@/lib/experience/types'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

// rbacSections in lens-registry.ts are 'deployment' + 'human-resources' — mirrors
// canViewWorkforce's shape (workforce-actions.ts), just with the HR section swapped
// in for discipline.
function canViewExperience(access: Awaited<ReturnType<typeof getAdminAccess>>): boolean {
  return canViewSection(access, 'deployment') || canViewSection(access, 'human-resources')
}

export type ExperienceLensResult = {
  pins: LensPin[]
  totalSites: number // detachments matching the filter (incl. those without coords)
}

// Shared pin-assembly, mirrors assembleWorkforcePins in workforce-actions.ts. Only
// detachments with coordinates are plotted. Sites with no current crew get the
// 'unknown'/grey band rather than being omitted, so an empty site is still visible
// on the map (distinct from "not matching the filter at all").
function assembleExperiencePins(
  rows: MapRow[],
  crewByDet: Map<string, { avgYears: number; crewSize: number; band: ExperienceBand }>,
): { pins: LensPin[]; totalSites: number } {
  const pins: LensPin[] = []
  for (const r of rows) {
    if (r.latitude == null || r.longitude == null) continue
    const crew = crewByDet.get(r.id)
    const band: ExperienceBand = crew?.band ?? 'unknown'
    const color = BAND_COLORS[band]
    const avgYears = crew?.avgYears ?? 0
    const crewSize = crew?.crewSize ?? 0
    const subtitleParts = [r.client_name, r.city, r.area].filter((x): x is string => !!x && x.trim() !== '')
    pins.push({
      id: r.id, name: r.name, lat: r.latitude, lng: r.longitude,
      shape: markerShapeForStatus(r.status), status: r.status,
      approximate: r.geocode_precision === 'approximate', precision: r.geocode_precision, source: r.geocode_source,
      fillColor: color,
      // Single-segment composition (weight = crew size) so the cluster donut can
      // still sum across children by band, same mechanism workforce uses for buckets.
      composition: crewSize > 0 ? [{ key: band, color, count: crewSize }] : [{ key: 'unknown', color: BAND_COLORS.unknown, count: 0 }],
      badge: null, faded: false,
      avgExperienceYears: avgYears,
      experienceBand: band,
      popup: {
        title: r.name,
        subtitle: subtitleParts.join(' · '),
        rows: crewSize > 0 ? [['Crew experience', `avg ${avgYears.toFixed(1)} yrs · ${crewSize} assigned crew`]] : [['Crew experience', 'No crew assigned here']],
        approximate: r.geocode_precision === 'approximate',
      },
    })
  }
  return { pins, totalSites: rows.length }
}

export async function getExperienceLensPins(serialized: SerializedFilter): Promise<ExperienceLensResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewExperience(access)) return { pins: [], totalSites: 0 }
  const supabase = await createClient()

  // 1) Filtered detachment base (same filters as coverage/workforce/masterlist) and
  //    2) whole-population guard facts — independent reads, run concurrently.
  const [{ filtered }, factsRes] = await Promise.all([
    loadFilteredDetachmentBase(serialized),
    (supabase as any).rpc('get_guard_experience_facts'),
  ])
  const rows = filtered.map(rawDetachmentToMapRow)

  // Facts filtered to the CURRENT crew (permanently-out guards keep a stale
  // detachment_id — filter them out so the band reflects who's actually posted
  // there today, matching the Experience page's active-workforce banding).
  const { data: factsData, error: factsErr } = factsRes
  if (factsErr) throw new Error(`get_guard_experience_facts failed: ${factsErr.message}`)
  const facts = ((factsData ?? []) as GuardFact[]).filter((f) => !isPermanentOutStatus(f.st))
  const crewByDet = crewExperienceByDetachment(facts, 'all')

  // 3) Build pins via the shared assembler (only detachments with coords).
  const { pins, totalSites } = assembleExperiencePins(rows, crewByDet)
  return { pins, totalSites }
}
