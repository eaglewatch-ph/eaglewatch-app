// lib/accessibility/address-check/hr-loader.ts  (SERVER-ONLY)
//
// Thin callers of the F6 list functions, for HR's panel, the Submissions column and the employee history. The admin client is passed IN by a caller
// that has already passed its own gate (an active admin; the Submissions paths also need the Deployment view): this file gates nothing itself.
// The full address and the supervisor's private note leave the database only through HR's list function, which re-checks "active admin" in SQL.
// Failures log a constant message plus a SQLSTATE code: never an address, a name or a note.
import 'server-only'
import {
  mapHrRow, type FlagReason, type HowChecked, type HrAddressRow, type HrListRowRaw, type Ruling,
} from './types'
import type { CheckLabelRow, HistoryEvent } from './status'
import type { CheckStatus } from './types'

export type HrView = 'cases' | 'needs_hr'

/** `total` = the size of the whole view; null when the page asked for was past the end (no row carries it then). */
export type HrListResult = { ok: true; rows: HrAddressRow[]; total: number | null; liveSince: string | null } | { error: string }

export const HR_LIST_UNAVAILABLE = "Couldn't load the address list. Check your connection and try again."

/** HR's two lists: `cases` = open flags (with the private note), `needs_hr` = updates nobody can check in time. The database proves the actor is an
 *  active admin in the same statement; a refusal comes back as one row with a code other than 'ok'. No data rows is a normal, empty list.
 *  The database cuts the page (`page`: limit + zero-based offset; the API returns at most 1,000 rows per call) and reports the whole view's size. */
export async function loadHrAddressList(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  actorUserId: string,
  view: HrView,
  page: { limit: number; offset: number },
): Promise<HrListResult> {
  const { data, error } = await admin.rpc('accessibility_address_hr_list', { p_actor: actorUserId, p_view: view, p_limit: page.limit, p_offset: page.offset })
  if (error) {
    console.error('[accessibility/address-check] HR list read failed', { code: error.code, view })
    return { error: HR_LIST_UNAVAILABLE }
  }
  const raw = (Array.isArray(data) ? data : []) as HrListRowRaw[]
  const refusal = raw.find((r) => r.code !== 'ok')
  if (refusal) {
    console.error('[accessibility/address-check] HR list refused', { code: refusal.code, view })
    return { error: refusal.code === 'not_allowed' ? 'Only an admin can see profile flags.' : HR_LIST_UNAVAILABLE }
  }
  const rows = raw.map(mapHrRow).filter((r): r is HrAddressRow => r !== null)
  return { ok: true, rows, total: raw[0]?.total_count ?? null, liveSince: raw[0]?.live_since ?? null }
}

type LabelRaw = {
  report_id: string
  status: CheckStatus
  submitted_at: string
  decided_by_name: string | null
  how_checked: HowChecked | null
}

const LABEL_CHUNK = 500

/** The check status of each given update, keyed by report id (an update with no check has no entry), and the go-live the overdue rule needs.
 *  No address, no note. The caller has passed the Submissions gate (an active admin who can view Deployment). Null = the read failed (never "no checks"). */
export async function loadCheckLabels(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  reportIds: string[],
): Promise<{ labels: Map<string, CheckLabelRow>; liveSince: string | null } | null> {
  const labels = new Map<string, CheckLabelRow>()
  if (reportIds.length === 0) return { labels, liveSince: null }
  const settings = await admin.from('accessibility_address_check_settings').select('live_since').limit(1).maybeSingle()
  if (settings.error) {
    console.error('[accessibility/address-check] settings read failed', { code: settings.error.code })
    return null
  }
  for (let i = 0; i < reportIds.length; i += LABEL_CHUNK) {
    const { data, error } = await admin.rpc('accessibility_address_check_labels', { p_report_ids: reportIds.slice(i, i + LABEL_CHUNK) })
    if (error) {
      console.error('[accessibility/address-check] label read failed', { code: error.code })
      return null
    }
    for (const r of (data ?? []) as LabelRaw[]) {
      labels.set(r.report_id, { status: r.status, submittedAt: r.submitted_at, decidedByName: r.decided_by_name, howChecked: r.how_checked })
    }
  }
  return { labels, liveSince: (settings.data?.live_since as string | null | undefined) ?? null }
}

const HISTORY_LIMIT = 50

type EventRaw = { id: number; at: string; event: string; actor: string | null; detail: { how?: string; reason?: string; ruling?: string } | null }

const REASONS: readonly string[] = ['wrong_address', 'looks_fake', 'could_not_explain', 'other']
const HOWS: readonly string[] = ['knows_area', 'interviewed', 'hr']
const RULINGS: readonly string[] = ['keep_old', 'accept_flagged', 'typed', 'address_correct', 'confirm']

/** The newest address-check events of ONE guard, newest first, with who did each. The event log never holds an address or a note. The caller has
 *  passed an active-admin gate. A failed read is `null`, never an empty history. */
export async function loadAddressCheckHistory(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  employeeId: string,
): Promise<HistoryEvent[] | null> {
  const { data, error } = await admin.from('accessibility_address_check_events')
    .select('id, at, event, actor, detail').eq('employee_id', employeeId)
    .order('id', { ascending: false }).limit(HISTORY_LIMIT)
  if (error) {
    console.error('[accessibility/address-check] history read failed', { code: error.code })
    return null
  }
  const events = (data ?? []) as EventRaw[]
  const actorIds = Array.from(new Set(events.flatMap((e) => (e.actor ? [e.actor] : []))))
  const names = new Map<string, string>()
  if (actorIds.length > 0) {
    // at most HISTORY_LIMIT distinct ids: under the 100-id rule
    // pii-read: service-role — callers pass createAdminClient() behind their admin gate
    const { data: profs, error: pErr } = await admin.from('profiles').select('id, full_name, email').in('id', actorIds)
    if (pErr) {
      console.error('[accessibility/address-check] history names read failed', { code: pErr.code })
      return null
    }
    for (const p of (profs ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>) {
      const n = (p.full_name ?? '').trim() || (p.email ?? '').trim()
      if (n) names.set(p.id, n)
    }
  }
  return events.map((e) => ({
    id: e.id,
    at: e.at,
    event: e.event,
    actorName: e.actor ? names.get(e.actor) ?? null : null,
    how: e.detail?.how && HOWS.includes(e.detail.how) ? (e.detail.how as HowChecked) : null,
    reason: e.detail?.reason && REASONS.includes(e.detail.reason) ? (e.detail.reason as FlagReason) : null,
    ruling: e.detail?.ruling && RULINGS.includes(e.detail.ruling) ? (e.detail.ruling as Ruling) : null,
  }))
}
