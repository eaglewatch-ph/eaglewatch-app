// lib/notifications/coverage-snapshot.ts
import { createAdminClient } from '@/lib/supabase/admin'
import { authorizedGdsForDateWithTemp, countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { CoverageFacts } from './facts'

/**
 * Best-effort coverage snapshot for a detachment + work date, for the
 * notification facts strip. Never throws — returns null if the data is
 * unavailable so the notification still fires. Individual fields are omitted
 * when they can't be computed.
 *
 * - mdbddoRequired: authorized headcount across all posts (permanent + temporary),
 *   both shifts, from the IDOF ledger. Uses authorizedGdsForDate per invariant #3
 *   — never ds_count/ns_count. Matches the same universe as mdbddoPresent (all
 *   dar_entries rows, which include both permanent and temporary post rows).
 * - mdbddoPresent: DAR rows whose status_code counts_as_present.
 * - unmannedPosts: DAR rows with no guard assigned.
 * - onDayOff: DAR rows with the 'day_off' status code.
 * - dayOffAllowed: the reliever-pool allowance has no clean single source in
 *   the current schema (it's a relief-rules computation) — deliberately omitted.
 */
export async function coverageSnapshot(
  detachmentId: string,
  workDate: string,
): Promise<CoverageFacts | null> {
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = admin as any

    const [{ data: idofRows, error: idofError }, { data: rows }, { data: statusCodes }, { data: store }] = await Promise.all([
      sb.from('idof_entries').select('*').eq('detachment_id', detachmentId),
      sb.from('dar_entries')
        .select('guard_id, status_code')
        .eq('detachment_id', detachmentId)
        .eq('work_date', workDate),
      sb.from('dar_status_codes').select('code, counts_as_present'),
      sb.from('detachments').select('ds_count, ns_count, status, start_date').eq('id', detachmentId).maybeSingle(),
    ])
    // Count ledger: the saved-count stand-in for an active store no permanent IDOF covers (CLAUDE.md invariant #3).
    // (a) the IDOF read above has no date filter, so idofCoversStore(rows) is the whole-store answer.
    // A failed IDOF read is not "uncovered": Supabase resolves with {data:null,error} instead of throwing, so keep the
    // pre-rule behaviour (no stand-in, required omitted) rather than publish a saved count for a store that may be covered.
    const idofs = store && !idofError
      ? countLedgerForStore(idofRows ?? [], { id: detachmentId, ds_count: store.ds_count, ns_count: store.ns_count, status: store.status, start_date: store.start_date }, idofCoversStore(idofRows ?? []))
      : (idofRows ?? [])

    const presentCodes = new Set<string>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (statusCodes ?? []).filter((c: any) => c.counts_as_present).map((c: any) => c.code),
    )

    // Effective per shift — clamp(perm+temp,0) — so a temporary reduction
    // lowers "required"; clamp(perm)+clamp(temp) silently ignored reductions
    // (owner decision 2026-09-24).
    const requiredDs = authorizedGdsForDateWithTemp(idofs, workDate, 'day').effective
    const requiredNs = authorizedGdsForDateWithTemp(idofs, workDate, 'night').effective
    const mdbddoRequired = requiredDs + requiredNs

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const darRows = (rows ?? []) as any[]
    const facts: CoverageFacts = {}

    // Only surface required when an IDOF actually defines it (>0); otherwise omit
    // so we don't show a misleading "0 required".
    if (mdbddoRequired > 0) facts.mdbddoRequired = mdbddoRequired

    if (darRows.length > 0) {
      facts.mdbddoPresent = darRows.filter(r => r.status_code && presentCodes.has(r.status_code)).length
      facts.unmannedPosts = darRows.filter(r => !r.guard_id).length
      facts.onDayOff = darRows.filter(r => r.status_code === 'day_off').length
    }

    // Return null only when we have literally nothing useful to show.
    return Object.keys(facts).length ? facts : null
  } catch (e) {
    console.error('[coverageSnapshot] failed', e)
    return null
  }
}
