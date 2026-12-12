// Shared reader: guards counted as on duty (status `on_duty` or `borrowed` —
// EMPLOYEE_ON_DUTY_COUNTED_STATUSES) whose `guard_code` is missing (null /
// empty / whitespace-only). Such a guard is a data-integrity hole — biometric
// scans, sound-offs, DTR rows and payroll all key on `guard_code`, so a blank
// one silently detaches this guard's attendance from every downstream record.
// `guard_code` is canonical and set at hire (see CLAUDE.md invariant #16), so a
// blank one on an actively-deployed guard should never persist. Surfaced two ways:
//   - admin anomaly → lib/dashboard/anomalies/rules/onduty-missing-guard-code.ts
//   - SA-home card   → components/sa-home/cards/OnDutyMissingGuardCodeCard.tsx
//
// The DB filter narrows the ~1.9k on-/borrowed-duty guards down to only the
// misconfigured ones server-side (never fetch the whole cohort), matching NULL
// and empty codes. `isMissingGuardCode` is then re-applied in JS as the single
// source of truth for "missing" — it also catches whitespace-only codes among
// the rows the server returns. Borrowed guards count as on duty because they're
// actively deployed at a borrowing detachment and their manhours are billed.
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/**
 * A guard code is "missing" when it is null/undefined or contains no
 * non-whitespace characters. Pure + exhaustively unit-tested so the rule and
 * the reader agree on exactly what counts as a hole.
 */
export function isMissingGuardCode(code: string | null | undefined): boolean {
  return code == null || code.trim() === ''
}

export type OnDutyGuardMissingCode = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
  detachment_id: string | null
  detachment_name: string | null
}

/**
 * @param opts.detachmentIds — when provided (and non-empty), restrict to this
 *   set (used by the SA-home card to scope to the SA's own detachments). An
 *   empty array returns `[]` (no scope = nothing to show). Omit for the
 *   admin-wide view.
 */
export async function getOnDutyGuardsMissingGuardCode(
  supabase: SupabaseClient,
  opts?: { detachmentIds?: string[] | null },
): Promise<OnDutyGuardMissingCode[]> {
  // Scoped caller passed an explicit (possibly empty) set → empty means nothing.
  if (opts && 'detachmentIds' in opts) {
    if (!opts.detachmentIds || opts.detachmentIds.length === 0) return []
  }

  // `employees` has two FKs to `detachments` (detachment_id + home_detachment_id)
  // so the `!detachment_id` hint is required; LEFT join (not inner) because a
  // misconfigured guard may also have no detachment assigned at all.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = () => (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status, detachment_id, detachments!detachment_id(name)')
    .in('status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES])
    .or('guard_code.is.null,guard_code.eq.')
    .order('full_name', { ascending: true })

  let data: unknown[] | null
  if (opts?.detachmentIds && opts.detachmentIds.length > 0) {
    // The SA-home card passes ctx.detachmentIds, which for a head SA is a whole client (McDonald's = 223):
    // chunk the filter and page each chunk (selectAllInChunks throws on a failed chunk), then restore the
    // full_name order across chunks.
    const rows = await selectAllInChunks<{ full_name: string | null }>(
      opts.detachmentIds,
      (chunk) => base().in('detachment_id', chunk),
    )
    data = rows.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''))
  } else {
    const res = await base().limit(1000)
    if (res.error) throw res.error
    data = res.data
  }

  return (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((data ?? []) as any[])
      .map((r) => ({
        id: r.id as string,
        full_name: (r.full_name ?? null) as string | null,
        guard_code: (r.guard_code ?? null) as string | null,
        status: r.status as string,
        detachment_id: (r.detachment_id ?? null) as string | null,
        detachment_name: (r.detachments?.name ?? null) as string | null,
      }))
      // Defensive re-check: guarantees the rule's notion of "missing" is the
      // single source of truth even if a whitespace-only code slips the filter.
      .filter((r) => isMissingGuardCode(r.guard_code))
  )
}
