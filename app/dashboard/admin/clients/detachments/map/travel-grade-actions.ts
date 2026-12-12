// app/dashboard/admin/clients/detachments/map/travel-grade-actions.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { rawDetachmentToMapRow, markerShapeForStatus, type MapRow } from './pin-record'
import type { LensPin } from '@/lib/map-lenses/types'
import { loadTravelRows } from '@/lib/accessibility/travel-loader'
import { aggregateTravelByDetachment, type LeaderboardEntry } from '@/lib/accessibility/travel-stats'
import { GRADE_RAMP, gradeForMinutes, formatMinutes } from '@/lib/accessibility/travel-bands'
import { PRECISE_PRECISIONS } from '@/lib/accessibility/travel-verify'

/** Same slate-400 sentinel experience uses for "No crew" / coverage for "No data". */
const NO_DATA_COLOR = '#94a3b8'

// rbacSections in lens-registry.ts is ['deployment'] — the section that gates
// the Accessibility page this lens summarizes.
function canViewTravelGrade(access: Awaited<ReturnType<typeof getAdminAccess>>): boolean {
  return canViewSection(access, 'deployment')
}

export type TravelGradeLensResult = {
  pins: LensPin[]
  totalSites: number // detachments matching the filter (incl. those without coords)
}

// Mirrors assembleExperiencePins: only detachments with coordinates are plotted;
// a site with zero graded guards still gets a grey pin (visible ≠ omitted).
function assembleTravelGradePins(
  rows: MapRow[],
  byDet: Map<string, LeaderboardEntry>,
): { pins: LensPin[]; totalSites: number } {
  const pins: LensPin[] = []
  for (const r of rows) {
    if (r.latitude == null || r.longitude == null) continue
    const e = byDet.get(r.id)
    const grade = gradeForMinutes(e?.medianMinutes)
    const color = grade ? GRADE_RAMP[grade] : NO_DATA_COLOR
    const subtitleParts = [r.client_name, r.city, r.area].filter((x): x is string => !!x && x.trim() !== '')
    pins.push({
      id: r.id, name: r.name, lat: r.latitude, lng: r.longitude,
      shape: markerShapeForStatus(r.status), status: r.status,
      approximate: r.geocode_precision === 'approximate', precision: r.geocode_precision, source: r.geocode_source,
      fillColor: color,
      // Single-segment composition (weight = graded crew) so cluster donuts sum
      // guards by commute band — same mechanism experience uses for its bands.
      composition: grade && e
        ? [{ key: grade, color, count: e.guardCount }]
        : [{ key: 'unknown', color: NO_DATA_COLOR, count: 0 }],
      badge: null, faded: false,
      popup: {
        title: r.name,
        subtitle: subtitleParts.join(' · '),
        rows: grade && e
          ? [
              ['Median commute', `${formatMinutes(e.medianMinutes)} one-way · grade ${grade}`],
              ['Graded guards', `${e.guardCount}${e.longSharePct > 0 ? ` · ${e.longSharePct}% E–F` : ''}`],
            ]
          // A site can have graded guards yet no minutes: an admin-set letter
          // grade carries no duration, so the median (and thus a band color)
          // can't be derived. Say so instead of implying zero graded guards.
          : e && e.guardCount > 0
            ? [['Median commute', `${e.guardCount} graded (admin-set letters) · no commute minutes on file`]]
            : [['Median commute', 'No graded guards here yet']],
        approximate: r.geocode_precision === 'approximate',
      },
    })
  }
  return { pins, totalSites: rows.length }
}

export async function getTravelGradeLensPins(serialized: SerializedFilter): Promise<TravelGradeLensResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewTravelGrade(access)) return { pins: [], totalSites: 0 }

  // Filtered detachment base + the whole graded workforce — independent reads.
  const [{ filtered }, { rows: travelRows }] = await Promise.all([
    loadFilteredDetachmentBase(serialized),
    loadTravelRows({}, { includeLastConfirmed: false }),
  ])
  const rows = filtered.map(rawDetachmentToMapRow)
  const byDet = new Map(aggregateTravelByDetachment(travelRows.map((r) => ({
    grade: r.grade,
    effectiveMinutes: r.effectiveMinutes,
    verification: r.verification,
    detachmentId: r.detachmentId,
    detachmentName: r.detachmentName,
    transportModes: r.transportModes,
    computedSource: r.computedSource,
    routablePrecise: r.hasHomeCoords && r.hasDetachmentCoords
      && PRECISE_PRECISIONS.has(r.homePrecision ?? ''),
  }))).map((e) => [e.detachmentId, e]))
  return assembleTravelGradePins(rows, byDet)
}
