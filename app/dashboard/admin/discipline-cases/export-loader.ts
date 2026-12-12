import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchDeviationIasCases, fetchFlaggedDeviations, fetchRbtdCases, fetchNudgeMap, fetchExperienceMap } from './queries'
import { filterDeviationRows, filterRbtdRows, type WorkbenchFilterState } from './lib/case-filters'
import { mapDeviationRows, mapRbtdRows, type DisciplineExportRow } from './lib/export-row-map'

// The export-row shape + column map + pure mappers live in the client-safe
// ./lib/export-row-map module (so the client "Export selected" can reuse them).
// Re-exported here so existing importers (page.tsx, DisciplineExportMenu,
// export-pdf/route, DisciplineCasesPdf) keep their `./export-loader` import paths.
export { exportColumns, exportFilename } from './lib/export-row-map'
export type { DisciplineExportRow } from './lib/export-row-map'

/** 'all' = every case in the window (both tabs, no filters — the legacy behaviour).
 *  'current' = replicate the workbench's on-screen view: the active tab, honouring
 *  q / status / source / det / sup exactly as CaseExplorer renders them. */
export type ExportScope = 'all' | 'current'

/** Result of a scoped export: the mapped rows + whether any consulted source hit
 *  the per-source cap (so the menu / PDF can warn that older cases were dropped). */
export type DisciplineExportResult = { rows: DisciplineExportRow[]; truncated: boolean }

// Per-source cap for exports — higher than the on-screen FETCH_CAP (500) so a big
// download isn't quietly trimmed. `truncated` is surfaced when a consulted source
// returns this many rows.
const EXPORT_CAP = 5000

// Human labels for the deviation status / source codes — mirror the option lists
// in CaseExplorer so the export's filter note reads the same as the on-screen selects.
const STATUS_LABELS: Record<string, string> = {
  open: 'Open (unactioned)', for_ias_filing: 'For IAS filing', needs_action: 'Needs action',
  stalled: 'Stalled > 2 days', actioned: 'Actioned', voided: 'Voided',
}
const SOURCE_LABELS: Record<string, string> = {
  biometric: 'Biometric', single_post: 'Single-post', arrival: 'Arrival',
  deviation_queue: 'Deviation queue', manual: 'Manual',
}

function tabOf(searchParams: Record<string, string | undefined>): 'deviation' | 'rbtd' {
  return searchParams.tab === 'rbtd' ? 'rbtd' : 'deviation'
}

function filterStateOf(searchParams: Record<string, string | undefined>): WorkbenchFilterState {
  return {
    q: searchParams.q ?? '', status: searchParams.status ?? '', source: searchParams.source ?? '',
    det: searchParams.det ?? '', sup: searchParams.sup ?? '',
  }
}

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
  scope?: ExportScope
  /** Absolute origin for the guard-explanation links (the file is private: the cell links to the viewing route). */
  origin?: string
}): Promise<DisciplineExportResult> {
  const sp = params.searchParams ?? {}
  const months = Number(sp.months) > 0 ? Number(sp.months) : 12
  const scope = params.scope ?? 'all'
  const origin = params.origin ?? ''
  const [ias, flagged, rbtd] = await Promise.all([
    fetchDeviationIasCases(months, undefined, EXPORT_CAP),
    fetchFlaggedDeviations(months, undefined, EXPORT_CAP),
    fetchRbtdCases(months, undefined, EXPORT_CAP),
  ])
  // Truncation is judged ONLY over the sources a scope actually consults, so an
  // RBTD-tab export doesn't false-warn because a deviation source hit the cap.
  const hit = (rows: unknown[]) => rows.length >= EXPORT_CAP

  const nudgeMap = await fetchNudgeMap(
    [...ias, ...flagged].filter((r) => r.kind === 'ias' && r.iasId).map((r) => r.iasId as string),
  )

  // Guard Experience integration — join every guardId in the export set (both
  // sources, regardless of scope) to v_guard_experience_days (chunked ≤50).
  const experienceYears = await fetchExperienceMap(
    [...ias, ...flagged, ...rbtd].map((r) => r.guardId).filter(Boolean) as string[],
  )

  if (scope === 'all') {
    const truncated = hit(ias) || hit(flagged) || hit(rbtd)
    return { rows: [...mapDeviationRows([...ias, ...flagged], nudgeMap, experienceYears, origin), ...mapRbtdRows(rbtd, experienceYears, origin)], truncated }
  }

  // 'current' view: respect the active tab + the on-screen filters, replicating
  // CaseExplorer via the shared pure predicates so the download matches the screen.
  const today = getRequestTodayPHT()
  const f = filterStateOf(sp)
  if (tabOf(sp) === 'rbtd') {
    return { rows: mapRbtdRows(filterRbtdRows(rbtd, f), experienceYears, origin), truncated: hit(rbtd) }
  }
  return { rows: mapDeviationRows(filterDeviationRows([...ias, ...flagged], f, today), nudgeMap, experienceYears, origin), truncated: hit(ias) || hit(flagged) }
}

/** Build a one-line human description of the active "current view" filters for the
 *  PDF letterhead. Returns undefined for the 'all' scope (no filters applied).
 *  Detachment / filer ids resolve to names from the already-filtered rows when
 *  possible. status / source are deviation-only, so they're omitted on the RBTD tab. */
export function describeExportScope(
  scope: ExportScope,
  searchParams: Record<string, string | undefined>,
  rows: DisciplineExportRow[],
): string | undefined {
  if (scope !== 'current') return undefined
  const sp = searchParams
  const tab = tabOf(sp)
  const parts: string[] = [tab === 'rbtd' ? 'RBTD cases' : 'Manpower Deviation']
  if (sp.q?.trim()) parts.push(`search "${sp.q.trim()}"`)
  if (tab === 'deviation' && sp.status && STATUS_LABELS[sp.status]) parts.push(`status: ${STATUS_LABELS[sp.status]}`)
  if (tab === 'deviation' && sp.source && SOURCE_LABELS[sp.source]) parts.push(`source: ${SOURCE_LABELS[sp.source]}`)
  if (sp.det) parts.push(`detachment: ${rows[0]?.detachment ?? 'selected'}`)
  if (sp.sup) parts.push(`filer: ${rows[0]?.filed_by ?? 'selected'}`)
  return parts.join(' · ')
}
