// lib/dashboard/anomalies/rules/doc201-renewal-stuck-claim.ts
//
// 201 renewals whose approval started and never finished (#2745, #2748): status 'approved' with claim_id still set (a committed apply consumes
// the claim), older than STALE_CLAIM_MINUTES. The document was never updated, the record's marker still points at the submission, and until an
// admin approves again or rejects it (the Renewals queue takes the stale claim over) the guard's next submission is blocked. Sibling of
// doc201-renewal-aging: that one lists submissions nobody has decided, this one lists a decision that died half-way.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { STALE_CLAIM_MINUTES, staleClaimCutoffIso, isStaleClaim } from '@/lib/doc201/renewal'

const KEY = 'doc201-renewal-stuck-claim'
const LABEL = '201 renewals stuck mid-approval'
const DRILL = '/dashboard/admin/anomalies/doc201-renewal-stuck-claim'
const CLASSIFICATION = 'deployment' as const

export type StuckClaimCandidate = {
  id: string
  status: string
  claimId: string | null
  decidedAt: string | null // ISO timestamp of the claim
  employeeId: string
  fullName: string | null
  documentLabel: string | null
  detachmentName: string | null
}

/** Pure selection: approved with a claim still set and claimed more than STALE_CLAIM_MINUTES before `nowMs`; the longest-stuck first. */
export function selectStuckClaims(candidates: StuckClaimCandidate[], nowMs: number): (StuckClaimCandidate & { minutes: number })[] {
  return candidates
    .filter((c) => isStaleClaim({ status: c.status, claim_id: c.claimId, decided_at: c.decidedAt }, nowMs))
    .map((c) => ({ ...c, minutes: Math.floor((nowMs - Date.parse(c.decidedAt as string)) / 60_000) }))
    .sort((a, b) => b.minutes - a.minutes)
}

function stuckFor(minutes: number): string {
  if (minutes < 60) return `${minutes} min`
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)} h`
  return `${Math.floor(minutes / (60 * 24))} d`
}

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const doc201RenewalStuckClaimRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, nowMs }: AnomalyCtx): Promise<AnomalyResult> {
    try {
      const now = nowMs ?? Date.now()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any)
        .from('doc201_renewal_submissions')
        .select(
          'id, status, claim_id, decided_at, employee_id, employees!employee_id(full_name), document_types!document_type_id(label), detachments!detachment_id(name)',
        )
        .eq('status', 'approved') // idx_drs_status_submitted
        .not('claim_id', 'is', null)
        .lt('decided_at', staleClaimCutoffIso(now))
        .order('decided_at', { ascending: true })
        .limit(200)
      if (error) throw error

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stuck = selectStuckClaims(((data ?? []) as any[]).map((r) => ({
        id: r.id as string,
        status: r.status as string,
        claimId: (r.claim_id ?? null) as string | null,
        decidedAt: (r.decided_at ?? null) as string | null,
        employeeId: r.employee_id as string,
        fullName: r.employees?.full_name ?? null,
        documentLabel: r.document_types?.label ?? null,
        detachmentName: r.detachments?.name ?? null,
      })), now)

      const items: AnomalyItem[] = stuck.map((s) => ({
        id: s.id,
        name: `${s.fullName ?? '(unknown)'} — ${s.documentLabel ?? 'document'}`,
        subText: `approval stuck ${stuckFor(s.minutes)}${s.detachmentName ? ` · ${s.detachmentName}` : ''}`,
        href: `/dashboard/admin/deployment/expiring-files?tab=renewals&remp=${s.employeeId}`,
        severity: 'danger',
      }))
      const count = items.length
      return {
        ...EMPTY_OK,
        count,
        severity: count > 0 ? 'danger' : 'ok',
        items,
        subtitle: count > 0 ? `approved but never applied for over ${STALE_CLAIM_MINUTES} minutes: approve again or reject` : undefined,
      }
    } catch (e) {
      console.error('[anomalies] doc201-renewal-stuck-claim failed', e)
      return UNAVAILABLE
    }
  },
}
