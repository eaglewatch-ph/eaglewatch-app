// lib/accessibility/address-check/supervisor-loader.ts  (SERVER-ONLY)
//
// A thin typed caller of `accessibility_address_supervisor_list` for the supervisor page and the Home count. The admin client is passed IN by
// a caller that has passed the portal gate (requireSupervisorOrAdminPage). The database proves the actor's scope in the SAME statement that projects the
// address, so a guard transferred since the page loaded is never returned with an address. A refusal is one row with a code other than 'ok'.
import 'server-only'
import type { CaseStatus, CheckStatus, ClearanceResult, FlagReason, HowChecked, RestoreOutcome, SupervisorAddressRow, SupervisorListRowRaw } from './types'

export type SupervisorView = 'waiting' | 'recent' | 'count'

export type SupervisorListResult =
  | { ok: true; rows: SupervisorAddressRow[]; liveSince: string | null; waitingCount: number }
  | { notLive: true }
  | { error: string }

export const SUPERVISOR_LIST_UNAVAILABLE = "Couldn't load the address list. Check your connection and try again."

const CHECKS: readonly string[] = ['waiting', 'carried', 'confirmed', 'flagged', 'superseded', 'case_open', 'hr_ruled']
const CASES: readonly string[] = ['open', 'withdrawn', 'ruled']
const OUTCOMES: readonly string[] = ['restored', 'changed_since', 'disputed']
const REASONS: readonly string[] = ['wrong_address', 'looks_fake', 'could_not_explain', 'other']
const HOWS: readonly string[] = ['knows_area', 'interviewed', 'hr']
const CLEARANCES: readonly string[] = ['match', 'differs', 'unknown']

function pick<T extends string>(allowed: readonly string[], v: string | null): T | null {
  return v !== null && allowed.includes(v) ? (v as T) : null
}

function mapRow(r: SupervisorListRowRaw): SupervisorAddressRow | null {
  if (r.code !== 'ok' || !r.report_id || !r.employee_id || !r.submitted_at) return null
  const kind = r.clearance_kind === 'matches' || r.clearance_kind === 'corrected' ? r.clearance_kind : null
  const result = pick<ClearanceResult>(CLEARANCES, r.clearance)
  return {
    id: r.report_id,
    employeeId: r.employee_id,
    guardCode: r.guard_code,
    guardName: r.guard_name,
    detachmentName: r.detachment_name,
    submittedAt: r.submitted_at,
    checkStatus: pick<CheckStatus>(CHECKS, r.check_status) ?? 'waiting',
    version: r.decision_version ?? 0,
    isOverdue: r.is_overdue === true,
    caseId: r.case_id,
    caseStatus: pick<CaseStatus>(CASES, r.case_status),
    decidedAt: r.decided_at,
    caseOpen: r.case_open === true,
    inScope: r.in_scope === true,
    canAct: r.can_act === true,
    flagReason: pick<FlagReason>(REASONS, r.flag_reason),
    howChecked: pick<HowChecked>(HOWS, r.how_checked),
    restoreOutcome: pick<RestoreOutcome>(OUTCOMES, r.restore_outcome),
    restoreNeverChecked: r.restore_never_checked === true,
    before: { street: r.before_street, barangay: r.before_barangay, city: r.before_city },
    sent: { street: r.sent_street, barangay: r.sent_barangay, city: r.sent_city },
    current: { street: r.current_street, barangay: r.current_barangay, city: r.current_city },
    restore: { street: r.restore_street, barangay: r.restore_barangay, city: r.restore_city },
    sharedCount: r.shared_count ?? 0,
    detachmentAddress: { line1: r.detachment_address_1, line2: r.detachment_address_2, city: r.detachment_city },
    clearance: kind && result ? { kind, result, at: r.clearance_at } : null,
  }
}

/** Rows per call. The API returns at most 1,000 per call (supabase/config.toml max_rows); a page this size stays well under it. */
export const SUPERVISOR_LIST_PAGE = 500
/** Re-reads from offset 0 when the unique rows read fall short of the reported total (a row left the list between pages). */
export const SUPERVISOR_LIST_REREADS = 2
/** A hard stop: 40 pages = 20,000 rows. Past it the load fails loudly rather than showing a silently cut list. */
export const SUPERVISOR_LIST_MAX_PAGES = 40

/** The supervisor's list. `previewEmployeeId` is for an admin previewing a supervisor: the supervisor's EMPLOYEE id, rows come back read-only.
 *  `detachmentIds` narrows to the guards CURRENTLY in those detachments (null = no narrowing, the whole supervisor; [] = nothing); the caller has
 *  already intersected it with the user's own access, and the database's scope verdict still decides every row.
 *  `waiting` and `recent` read EVERY page (the API cuts one call at 1,000 rows), so the caller's "Check first" sort sees the whole list. */
export async function loadSupervisorAddressList(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  actorUserId: string,
  view: SupervisorView,
  previewEmployeeId: string | null | undefined,
  scope: { detachmentIds: string[] | null },
): Promise<SupervisorListResult> {
  const base = { p_actor: actorUserId, p_view: view, p_preview_employee: previewEmployeeId ?? null, p_detachments: scope.detachmentIds }
  const raw: SupervisorListRowRaw[] = []
  if (view === 'count') {
    const { data, error } = await admin.rpc('accessibility_address_supervisor_list', { ...base, p_limit: null, p_offset: 0 })
    if (error) {
      console.error('[accessibility/address-check] supervisor list read failed', { code: error.code, view })
      return { error: SUPERVISOR_LIST_UNAVAILABLE }
    }
    raw.push(...((Array.isArray(data) ? data : []) as SupervisorListRowRaw[]))
  } else {
    let refused = false
    let complete = false
    // Each call reads its own snapshot, so a row that leaves the list between two pages (a peer's decision) shifts the rest up and one row at the
    // page boundary is never read; one row leaving while another joins keeps the total equal, so every page also carries a fingerprint of WHICH reports
    // are in the list and whether each is in scope now (scope_fingerprint; the earlier revision's ids-only set_fingerprint is deliberately not read). A pass counts as complete only when every page reported the SAME total and fingerprint and the pass's own unique rows reach the total;
    // otherwise read again from offset 0 with fresh rows, at most twice more, then fail loudly rather than show a cut list.
    for (let pass = 0; pass <= SUPERVISOR_LIST_REREADS && !refused && !complete; pass++) {
      const seen = new Set<string>()
      const rows: SupervisorListRowRaw[] = []
      let total: number | null = null
      let fingerprint: number | string | null = null
      let totalChanged = false
      let pagesRead = 0
      let fingerprintMissing = false
      for (let page = 0; ; page++) {
        if (page >= SUPERVISOR_LIST_MAX_PAGES) {
          console.error('[accessibility/address-check] supervisor list too long', { view, pages: page })
          return { error: SUPERVISOR_LIST_UNAVAILABLE }
        }
        const offset = page * SUPERVISOR_LIST_PAGE
        const { data, error } = await admin.rpc('accessibility_address_supervisor_list', { ...base, p_limit: SUPERVISOR_LIST_PAGE, p_offset: offset })
        if (error) {
          console.error('[accessibility/address-check] supervisor list read failed', { code: error.code, view })
          return { error: SUPERVISOR_LIST_UNAVAILABLE }
        }
        const chunk = (Array.isArray(data) ? data : []) as SupervisorListRowRaw[]
        // a refusal (not_allowed / not_live / bad_view) is one non-ok row: stop at once
        if (chunk.some((r) => r.code !== 'ok')) { raw.push(...chunk); refused = true; break }
        for (const r of chunk) {
          if (r.report_id && seen.has(r.report_id)) continue
          if (r.report_id) seen.add(r.report_id)
          rows.push(r)
        }
        const pageTotal = chunk[0]?.total_count ?? null
        if (pageTotal !== null) {
          pagesRead++
          const pageFingerprint = chunk[0]?.scope_fingerprint ?? null
          if (pageFingerprint === null) fingerprintMissing = true
          if (total !== null && (pageTotal !== total || pageFingerprint !== fingerprint)) totalChanged = true
          total = pageTotal
          fingerprint = pageFingerprint
        }
        if (chunk.length < SUPERVISOR_LIST_PAGE || (total !== null && offset + chunk.length >= total)) break
      }
      if (refused) break
      // a database still on the earlier revision returns no fingerprint: with two or more pages two missing values would compare equal, so the read cannot be trusted
      if (pagesRead > 1 && fingerprintMissing) {
        console.error('[accessibility/address-check] supervisor list pages carry no fingerprint', { view, pages: pagesRead })
        return { error: SUPERVISOR_LIST_UNAVAILABLE }
      }
      if (total === null || (!totalChanged && seen.size >= total)) { raw.push(...rows); complete = true }
    }
    if (!refused && !complete) {
      console.error('[accessibility/address-check] supervisor list incomplete after re-reads', { view })
      return { error: SUPERVISOR_LIST_UNAVAILABLE }
    }
  }
  const refusal = raw.find((r) => r.code !== 'ok')
  if (refusal) {
    if (refusal.code === 'not_live') return { notLive: true }
    console.error('[accessibility/address-check] supervisor list refused', { code: refusal.code, view })
    return { error: refusal.code === 'not_allowed' ? 'You cannot see this list.' : SUPERVISOR_LIST_UNAVAILABLE }
  }
  return {
    ok: true,
    rows: raw.map(mapRow).filter((r): r is SupervisorAddressRow => r !== null),
    liveSince: raw[0]?.live_since ?? null,
    waitingCount: raw.find((r) => r.waiting_count !== null)?.waiting_count ?? 0,
  }
}
