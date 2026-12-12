// lib/doc201/licence-export.ts
//
// Shared by the Licences list PDF and Excel (admin routes now, the supervisor portal's twins next): the copy of the markers, the
// detachment grouping, the title derived from the PARSED filters (never from the URL), the `ids` parsing and the read that intersects ticked
// guards with the filtered population. Pure apart from the loader call; the caller authorizes FIRST and passes the scope it earned.

import { diffDaysPHT, monthBoundsPHT, addDaysPHT } from '@/lib/datetime/pht'
import { withDetachmentCommanders } from '@/lib/doc201/detachment-commanders'
import { shouldBeOffDuty } from '@/lib/doc201/licence-duty'
import {
  MAX_TICKED_LICENCES, loadAllLicenceRows, parseLicenceListParams,
  type LicenceListParams, type LicenceListScope, type LicenceRow,
} from '@/lib/doc201/licence-list'

export const LICENCE_OFF_DUTY_MARKER = 'Expired — should be off duty'
export const LICENCE_IN_REVIEW_NOTE = 'renewal in review — waiting for HR approval'
export const LICENCE_MARKER_MISSING_FLAG = 'Submission pending — marker missing'
export const NO_DETACHMENT_LABEL = 'No detachment'
export const LICENCE_LIST_TITLE = 'LESP License'
/** Shown where a guard has no licence date (the No licence date window), on screen and in both downloads. */
export const LICENCE_NO_DATE_LABEL = 'No licence date'

/** Fixed texts of the export routes' 400s (never echo the input). */
export const LICENCE_IDS_ERROR = 'Invalid guard selection.'
export const LICENCE_IDS_TOO_MANY_ERROR = `Select at most ${MAX_TICKED_LICENCES} guards per download.`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Marker + notes of one row, in the order the screen shows them: off-duty marker, the in-review note (only beside the marker), the flag. */
export function licenceNotes(r: LicenceRow, today: string): string[] {
  const offDuty = shouldBeOffDuty({ status: r.status, licenceExpiryDate: r.licenceExpiryDate, today })
  const out: string[] = []
  if (offDuty) out.push(LICENCE_OFF_DUTY_MARKER)
  if (offDuty && r.renewalInReview) out.push(LICENCE_IN_REVIEW_NOTE)
  if (r.submissionMarkerMissing) out.push(LICENCE_MARKER_MISSING_FLAG)
  return out
}

/** The same two-state chip the screen shows: received / "No hard copy" (missing or stale) / "—". */
export function licenceHardCopyLabel(state: string | null): string {
  if (state === 'received') return 'Hard copy received'
  if (state === 'missing' || state === 'stale') return 'No hard copy'
  return '—'
}

/** "in 3 days" / "today" / "2 days ago"; blank when the guard has no licence date. */
export function licenceDaysText(expiry: string | null, today: string): string {
  if (!expiry) return ''
  const d = diffDaysPHT(today, expiry)
  if (d === 0) return 'today'
  return d > 0 ? `in ${d} day${d === 1 ? '' : 's'}` : `${-d} day${d === -1 ? '' : 's'} ago`
}

export type LicenceGroup = { detachmentId: string | null; detachmentName: string; rows: LicenceRow[] }

/** Rows grouped by detachment in detachment-name order, "No detachment" LAST; rows keep the list's own order inside a group. */
export function groupLicenceRows(rows: readonly LicenceRow[]): LicenceGroup[] {
  const groups = new Map<string, LicenceGroup>()
  for (const r of rows) {
    const key = r.detachmentId ?? ''
    let g = groups.get(key)
    if (!g) {
      g = { detachmentId: r.detachmentId, detachmentName: r.detachmentName ?? NO_DETACHMENT_LABEL, rows: [] }
      groups.set(key, g)
    }
    g.rows.push(r)
  }
  return [...groups.values()].sort((a, b) => {
    if ((a.detachmentId === null) !== (b.detachmentId === null)) return a.detachmentId === null ? 1 : -1
    return a.detachmentName.localeCompare(b.detachmentName, 'en') || (a.detachmentId ?? '').localeCompare(b.detachmentId ?? '')
  })
}

function monthName(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}
function dayName(ymd: string): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** A scope line built ONLY from the parsed filters, so a link can never put its own words on a printout. A free-text search is named, not echoed. */
export function licenceListScopeLine(p: LicenceListParams): string {
  let line: string
  if (p.expiredOnly) line = 'Expired licences'
  else if (p.noDate) line = 'Guards with no licence date'
  else if (p.from && p.to) {
    const month = p.to.slice(0, 7)
    const b = monthBoundsPHT(month)
    const lastDay = addDaysPHT(b.to, -1)
    if (p.to === lastDay && p.from.slice(0, 7) === month && p.from >= b.from) line = `Licences expiring in ${monthName(month)}${p.from !== b.from ? ` (from ${dayName(p.from)})` : ''}`
    else line = `Licences expiring ${dayName(p.from)} to ${dayName(p.to)}`
  } else if (p.from) line = `Licences expiring from ${dayName(p.from)}`
  else if (p.to) line = `Licences expiring up to ${dayName(p.to)}`
  else line = 'All licences'
  const extras = [p.includePending ? 'renewals in review included' : null, p.detachmentId ? 'one detachment' : null, p.q ? 'name search applied' : null]
    .filter((x): x is string => x != null)
  return extras.length ? `${line} · ${extras.join(' · ')}` : line
}

/** `ids=` -> unique employee ids. Absent = null (every filtered row). Present but empty / malformed is refused (never a silent widen). */
export function parseLicenceIds(raw: string | null): { ok: true; ids: string[] | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, ids: null }
  const parts = raw.split(',').map((s) => s.trim())
  if (parts.length === 0 || parts.some((s) => !UUID.test(s))) return { ok: false, error: LICENCE_IDS_ERROR }
  const ids = [...new Set(parts.map((s) => s.toLowerCase()))]
  if (ids.length > MAX_TICKED_LICENCES) return { ok: false, error: LICENCE_IDS_TOO_MANY_ERROR }
  return { ok: true, ids }
}

export type LicenceExportData = { rows: LicenceRow[]; title: string; scopeLine: string; today: string; ticked: number | null; noDate: boolean }

/**
 * The rows an export carries: every row of the filtered list (read in full, no page cap), or just the ticked ones that are IN it (an id
 * outside the population is ignored, so a link can never export a guard the list would not show). Authorize BEFORE calling; `scope` is what
 * that authorization earned. A failed read throws.
 */
export async function loadLicenceExport(
  searchParams: URLSearchParams, admin: any, today: string, scope: LicenceListScope,
): Promise<{ ok: true; data: LicenceExportData } | { ok: false; status: 400; error: string }> {
  const parsedIds = parseLicenceIds(searchParams.get('ids'))
  if (!parsedIds.ok) return { ok: false, status: 400, error: parsedIds.error }
  const sp: Record<string, string | undefined> = {}
  for (const k of ['month', 'from', 'window', 'pending', 'detachment', 'q', 'sort']) sp[k] = searchParams.get(k) ?? undefined
  const params = parseLicenceListParams(sp, today)
  const all = await loadAllLicenceRows(admin, today, params, scope)
  const wanted = parsedIds.ids ? new Set(parsedIds.ids) : null
  const rows = await withDetachmentCommanders(admin, wanted ? all.filter((r) => wanted.has(r.employeeId.toLowerCase())) : all)
  const scopeLine = licenceListScopeLine(params)
  return { ok: true, data: { rows, title: LICENCE_LIST_TITLE, scopeLine, today, ticked: wanted ? rows.length : null, noDate: params.noDate } }
}

/** `201-licences[-no-date][-ticked<N>]-<today>.<ext>` */
export function licenceExportFilename(d: Pick<LicenceExportData, 'ticked' | 'today'> & { noDate?: boolean }, ext: 'pdf' | 'xlsx'): string {
  return `201-licences${d.noDate ? '-no-date' : ''}${d.ticked != null ? `-ticked${d.ticked}` : ''}-${d.today}.${ext}`
}
