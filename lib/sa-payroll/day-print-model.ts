// lib/sa-payroll/day-print-model.ts
//
// Pure model of the printable A2 "Area Operation Daily Visitation Report" for one SA and one day (spec 6.2). Inspections only; one row
// per visit (time order) then one blank row per assigned store that was not visited.
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import type { AssignedStore } from '@/lib/sa-payroll/assigned-stores'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { isInspection } from '@/lib/sa-payroll/planned-vs-actual'

/** Audit columns of the paper form, mapped onto the REAL DayVisit.checks / ratings keys (lib/sa-payroll/day-data.ts). */
export const CHECK_COLUMNS: readonly { label: string; checkKeys: readonly string[]; ratingKey: string | null }[] = [
  { label: 'Uniform', checkKeys: ['noUniformDeviations', 'uniformHaircut'], ratingKey: 'uniformAppearance' },
  { label: 'Logbook', checkKeys: ['logbookRecording'], ratingKey: 'logbook' },
  { label: 'CP', checkKeys: ['cellphonePolicy'], ratingKey: 'cellphone' },
  { label: 'Travel Path', checkKeys: ['travelPathSigned'], ratingKey: null },
]

const SOURCE_ORDER: [string, string][] = [
  ['sp_mcdo', 'McDo SP'], ['sp_ps', 'Planet Sports SP'], ['det_mcdo', 'McDo DET'], ['det_ps', 'Planet Sports DET'],
]

/** C = Compliant (checked true), V = Violation (any check false), else the numeric rating when the visit has one, else blank. */
export function auditMark(v: Pick<DayVisit, 'checks' | 'ratings'>, col: { checkKeys: readonly string[]; ratingKey: string | null }): string {
  const vals = col.checkKeys.map((k) => v.checks[k]).filter((x): x is boolean => x === true || x === false)
  if (vals.includes(false)) return 'V'
  if (vals.includes(true)) return 'C'
  const rating = col.ratingKey ? v.ratings[col.ratingKey] : null
  return rating !== null && rating !== undefined ? String(rating) : ''
}

export type PrintRow = {
  store: string; planned: 'Yes' | 'Outside' | 'Not visited'; arrived: string; departed: string
  travel: string; inside: string; marks: string[]; guard: string; findings: string
}
export type DayPrintModel = {
  saName: string; workDate: string; weekday: string; checkLabels: string[]; rows: PrintRow[]
  totals: {
    storesVisited: number; inspections: number
    /** Spec §6.2: minutes per BRANCH, aggregated by detachment id (repeat visits summed), named by branch. THE required totals. */
    minutesByBranch: { storeId: string | null; name: string; visits: number; mins: number }[]
    /** Extra information only (source-category totals, e.g. "McDo SP: 60"); never a substitute for the per-branch lines. */
    minutesBySource: { label: string; mins: number }[]
  }
  reviewers: { name: string; time: string }[] | null
}

const num = (n: number | null) => (n === null || n === undefined ? '' : String(n))
const time = (iso: string | null) => (iso ? formatPhtTimeIso(iso) : '')

export function buildDayPrintModel(i: {
  saName: string; workDate: string; stores: AssignedStore[]; visits: DayVisit[]; reviewers: { name: string; time: string }[] | null
}): DayPrintModel {
  const insp = i.visits.filter(isInspection)
    .sort((a, b) => (a.arrivedAt ?? '￿').localeCompare(b.arrivedAt ?? '￿') || a.id.localeCompare(b.id))
  const assigned = new Set(i.stores.map((s) => s.detachmentId))
  const visited = new Set(insp.map((v) => v.storeId).filter((x): x is string => x !== null))
  const rows: PrintRow[] = insp.map((v) => ({
    store: v.storeName ?? 'Unnamed store',
    planned: v.storeId !== null && assigned.has(v.storeId) ? 'Yes' : 'Outside',
    arrived: time(v.arrivedAt), departed: time(v.departedAt),
    travel: num(v.travelMins), inside: num(v.spentMins),
    marks: CHECK_COLUMNS.map((c) => auditMark(v, c)),
    guard: v.guardName ?? '', findings: v.findings ?? '',
  }))
  for (const s of i.stores) {
    if (visited.has(s.detachmentId)) continue
    rows.push({ store: s.name, planned: 'Not visited', arrived: '', departed: '', travel: '', inside: '', marks: CHECK_COLUMNS.map(() => ''), guard: '', findings: '' })
  }
  const minutesBySource = SOURCE_ORDER
    .map(([key, label]) => ({ label, count: insp.filter((v) => v.source === key).length, mins: insp.filter((v) => v.source === key).reduce((n, v) => n + (v.spentMins ?? 0), 0) }))
    .filter((x) => x.count > 0)
    .map(({ label, mins }) => ({ label, mins }))
  // Minutes per BRANCH (spec 6.2): group by detachment id, repeat visits summed; a visit with no id goes under "Unknown store".
  const branch = new Map<string, { storeId: string | null; name: string; visits: number; mins: number }>()
  for (const v of insp) {
    const key = v.storeId ?? '\u0000unknown'
    const b = branch.get(key) ?? { storeId: v.storeId, name: v.storeId === null ? 'Unknown store' : (v.storeName ?? 'Unnamed store'), visits: 0, mins: 0 }
    b.visits++
    b.mins += v.spentMins ?? 0
    branch.set(key, b)
  }
  const minutesByBranch = [...branch.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.storeId).localeCompare(String(b.storeId)))
  return {
    saName: i.saName,
    workDate: i.workDate,
    weekday: new Date(`${i.workDate}T12:00:00Z`).toLocaleDateString('en-PH', { weekday: 'long', timeZone: 'UTC' }),
    checkLabels: CHECK_COLUMNS.map((c) => c.label),
    rows,
    totals: { storesVisited: visited.size, inspections: insp.length, minutesByBranch, minutesBySource },
    reviewers: i.reviewers,
  }
}
