// lib/awol/discipline-link.ts
// The SINGLE creation path for "AWOL case → IAS discipline record" — called by
// both approveBatch (auto, on permanent) and the manual "File discipline case"
// action. Follows the canonical IAS create recipe (biometric escalate-action):
// prefill → next_ias_blotter_no RPC → insert → audit. NEVER insert ias_records
// from anywhere else on the AWOL side.
//
// Dedup is structural: ias_records_awol_case_source_uniq (partial unique on
// source_id WHERE source_type='awol_case') — on 23505 we adopt the existing
// row (single-post crash-recovery pattern).

import { createAdminClient } from '@/lib/supabase/admin'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { buildAwolIasDraft, canFileDisciplineCase } from './discipline-narrative'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type IasLinkRef = { id: string; blotterCaseNo: string }

export type CreateIasResult =
  | { ok: true; iasId: string; blotterCaseNo: string; alreadyExisted: boolean }
  | { ok: false; error: string }

/** Build the source_id → linked-IAS map from raw ias_records rows
 *  (source_type='awol_case'). Shared by the chunked lookup and the
 *  guard-scoped profile query so the shape + blotter default live in one place. */
export function mapIasRowsToLinks(
  rows: { id: string; source_id: string | null; blotter_case_no: string | null }[],
): Map<string, IasLinkRef> {
  const map = new Map<string, IasLinkRef>()
  for (const r of rows) {
    if (r.source_id && !map.has(r.source_id)) {
      map.set(r.source_id, { id: r.id, blotterCaseNo: r.blotter_case_no ?? '' })
    }
  }
  return map
}

/** Map of awol_cases.id → linked IAS record, chunk-safe (CLAUDE.md 100-UUID rule). THROWS when a chunk read fails.
 *  Voided IAS records still count as linked — the unique index holds the slot;
 *  un-voiding / follow-up is the Discipline Officer's call in the workbench. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getIasLinksForCases(client: any, caseIds: string[]): Promise<Map<string, IasLinkRef>> {
  const ids = Array.from(new Set(caseIds.filter(Boolean)))
  if (ids.length === 0) return new Map<string, IasLinkRef>()
  const rows = await selectInChunksStrict<{ id: string; source_id: string; blotter_case_no: string | null }>(
    ids,
    (chunk) => client
      .from('ias_records')
      .select('id, source_id, blotter_case_no')
      .eq('source_type', 'awol_case')
      .in('source_id', chunk),
  )
  return mapIasRowsToLinks(rows)
}

/** The case's existing link for the two idempotency checks inside createIasFromAwolCase. A failed read keeps what those
 *  checks always did (treat as "no link": the unique index still stops a second record), plus a log. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function existingIasLink(client: any, caseId: string): Promise<IasLinkRef | undefined> {
  try {
    return (await getIasLinksForCases(client, [caseId])).get(caseId)
  } catch (e) {
    console.error('[awol] discipline link lookup failed', { caseId, error: e })
    return undefined
  }
}

export async function createIasFromAwolCase(
  caseId: string,
  filedByUserId: string | null,
  opts: { auto?: boolean } = {},
): Promise<CreateIasResult> {
  if (!filedByUserId) return { ok: false, error: 'Not authenticated.' } // filed_by is NOT NULL
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbAdmin: any = createAdminClient()

  const { data: c, error: caseErr } = await sbAdmin
    .from('awol_cases')
    .select(`
      id, employee_id, detachment_id, last_duty_date, reason, reason_clause,
      confirmed_at, closed_at, outcome,
      employees(full_name, guard_code),
      detachments!detachment_id(name),
      awol_notices(sequence, date_sent)
    `)
    .eq('id', caseId)
    .maybeSingle()
  if (caseErr) return { ok: false, error: `Could not load the AWOL case: ${caseErr.message}` }
  if (!c) return { ok: false, error: 'AWOL case not found.' }

  // Friendly idempotency (fast path before the index catches a race).
  const existing = await existingIasLink(sbAdmin, caseId)
  if (existing) return { ok: true, iasId: existing.id, blotterCaseNo: existing.blotterCaseNo, alreadyExisted: true }

  const eligible = canFileDisciplineCase({
    // hasLinkedIas is hardcoded false: the friendly-idempotency block above
    // already returned on any existing link, so the already_filed branch can't
    // fire here — this call only vets confirmed / closed-not-permanent.
    confirmed_at: c.confirmed_at, closed_at: c.closed_at, outcome: c.outcome, hasLinkedIas: false,
  })
  if (!eligible.ok) {
    return {
      ok: false,
      error: eligible.reason === 'not_confirmed'
        ? 'Only confirmed AWOL cases can be filed as discipline cases.'
        : 'This case closed without going permanent — nothing to file.',
    }
  }

  const draft = buildAwolIasDraft({
    awolCase: {
      id: c.id, employee_id: c.employee_id, detachment_id: c.detachment_id ?? null,
      last_duty_date: c.last_duty_date ?? null, reason: c.reason, reason_clause: c.reason_clause ?? null,
      confirmed_at: c.confirmed_at ?? null, closed_at: c.closed_at ?? null, outcome: c.outcome ?? null,
    },
    guardFullName: c.employees?.full_name ?? '[Unknown guard]',
    guardCode: c.employees?.guard_code ?? null,
    detachmentName: c.detachments?.name ?? '[Unknown detachment]',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sentNotices: ((c.awol_notices ?? []) as any[])
      .filter((n) => n.date_sent)
      .map((n) => ({ sequence: n.sequence as number, date_sent: n.date_sent as string })),
  })

  const { data: blotterSeq, error: blotterErr } = await sbAdmin.rpc('next_ias_blotter_no')
  if (blotterErr) return { ok: false, error: `Failed to allocate blotter: ${blotterErr.message}` }
  const blotterNo = formatBlotterCase(Number(getRequestTodayPHT().slice(0, 4)), Number(blotterSeq))

  const { data: ias, error: iasErr } = await sbAdmin
    .from('ias_records')
    .insert({
      blotter_case_no: blotterNo,
      guard_id: draft.guard_id,
      detachment_id: draft.detachment_id ?? null,
      filed_by: filedByUserId,
      deviation: draft.deviation,
      offense: draft.offense,
      incident_who: draft.incident_who,
      incident_what: draft.incident_what,
      incident_where: draft.incident_where,
      incident_when: draft.incident_when,
      incident_why: draft.incident_why,
      source_type: 'awol_case',
      source_id: caseId,
    })
    .select('id')
    .single()
  if (iasErr || !ias) {
    if (iasErr?.code === '23505') {
      // Auto-vs-manual race — the partial unique index fired; adopt the winner.
      const again = await existingIasLink(sbAdmin, caseId)
      if (again) return { ok: true, iasId: again.id, blotterCaseNo: again.blotterCaseNo, alreadyExisted: true }
    }
    return { ok: false, error: `Failed to create discipline case: ${iasErr?.message ?? 'unknown'}` }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.discipline_file,
    actor: { id: filedByUserId }, // explicit: auto-fire has no session to derive from
    resourceType: 'awol_case',
    resourceId: caseId,
    metadata: {
      ias_id: ias.id, blotter_case_no: blotterNo,
      employee_id: c.employee_id, auto: !!opts.auto,
    },
  }).catch(() => {})

  return { ok: true, iasId: ias.id, blotterCaseNo: blotterNo, alreadyExisted: false }
}
