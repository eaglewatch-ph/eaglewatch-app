// app/dashboard/admin/manhour/single-post-recon/escalate-actions.ts
'use server'

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { factsToPayload } from '@/lib/notifications/facts'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { snapHalfMonthRange } from '@/lib/dmc-period'
import { fetchSinglePostReconData } from '@/lib/manhour/single-post-recon-query'
import { detectDiscrepancies, type FlagCode } from '@/lib/manhour/single-post-recon'
import {
  ESCALATABLE_FLAGS,
  groupEscalatable,
  prefillIASFromSinglePost,
} from '@/lib/manhour/single-post-recon-escalate'
import { todayPHT } from '@/lib/datetime/pht'

export type EscalateInput = {
  detachment_id: string
  guard_id: string
  flag_code: FlagCode
  period_anchor: string   // any date in the target half-month
  work_dates: string[]    // admin-confirmed subset
  narrativeOverride?: string
}

export type EscalateResult =
  | { ok: true; iasId: string; blotter: string; alreadyFiled?: boolean }
  | { ok: false; error: string }

/** Re-throw Next.js redirect / notFound control-flow errors so the framework handles them. */
function isNextControlFlow(e: unknown): boolean {
  if (!e || typeof e !== 'object' || !('digest' in e)) return false
  const digest = (e as { digest?: unknown }).digest
  return typeof digest === 'string' && (digest.startsWith('NEXT_REDIRECT') || digest === 'NEXT_NOT_FOUND')
}

export async function escalateSinglePostFlag(input: EscalateInput): Promise<EscalateResult> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
    // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
    // classification is read-only here. Key is 'manhour' — every caller of this
    // file sits under /dashboard/admin/manhour/single-post-recon.
    await requireAdmin()
    const sectionGate = await requireSectionEdit('manhour')
    if (!sectionGate.ok) return { ok: false, error: sectionGate.error }
    if (!ESCALATABLE_FLAGS.has(input.flag_code)) {
      return { ok: false, error: 'This flag type cannot be escalated.' }
    }

    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { ok: false, error: 'Not authenticated.' }

    const admin = createAdminClient()
    const { from: periodStart, to: periodEnd } = snapHalfMonthRange(input.period_anchor)

    // 1. Re-derive server-side (never trust client). Match the (guard, flag) group.
    const { dtrRows, soundoffRows } = await fetchSinglePostReconData(
      admin, periodStart, periodEnd, input.detachment_id,
    )
    const todayIso = todayPHT()
    const discrepancies = detectDiscrepancies({ dtrRows, soundoffRows, todayIso })
    const group = groupEscalatable(discrepancies).find(
      (g) => g.guard_id === input.guard_id && g.flag_code === input.flag_code,
    )
    if (!group) return { ok: false, error: 'These flags are no longer present — refresh and try again.' }

    // Keep only confirmed dates that are still live.
    const liveDates = new Set(group.dates.map((d) => d.work_date))
    const confirmed = input.work_dates.filter((d) => liveDates.has(d))
    if (confirmed.length === 0) return { ok: false, error: 'No flagged dates remain — refresh and try again.' }
    const snapshot = group.dates.filter((d) => confirmed.includes(d.work_date))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = admin as any

    // 2. Idempotency / dedup by natural key.
    const { data: existing } = await sb
      .from('single_post_recon_escalations')
      .select('id, ias_id, blotter_case_no')
      .eq('guard_id', input.guard_id)
      .eq('flag_code', input.flag_code)
      .eq('period_start', periodStart)
      .maybeSingle()
    if (existing?.ias_id) {
      return { ok: true, iasId: existing.ias_id, blotter: existing.blotter_case_no ?? '', alreadyFiled: true }
    }

    // 2b. Crash recovery: a prior attempt may have inserted the ias_records row but died
    // before linking it back (escalation row left with ias_id = null). Adopt that orphan
    // instead of minting a second blotter + duplicate disciplinary record.
    if (existing) {
      const { data: orphan } = await sb
        .from('ias_records')
        .select('id, blotter_case_no')
        .eq('source_type', 'single_post_recon')
        .eq('source_id', existing.id)
        .maybeSingle()
      if (orphan) {
        await sb
          .from('single_post_recon_escalations')
          .update({ ias_id: orphan.id, blotter_case_no: orphan.blotter_case_no ?? null, updated_at: new Date().toISOString() })
          .eq('id', existing.id)
        return { ok: true, iasId: orphan.id, blotter: orphan.blotter_case_no ?? '', alreadyFiled: true }
      }
    }

    // 3. Persist (or resume) the escalation row FIRST — the unique index is the race guard.
    // `createdHere` gates the rollback deletes below: we only ever delete a row THIS call
    // created, never a resumed prior-attempt row (whose frozen evidence another concurrent
    // call may be relying on).
    let escalationId: string
    let createdHere = false
    if (existing) {
      escalationId = existing.id
    } else {
      const draftNarrative = prefillIASFromSinglePost({ group, workDates: confirmed, narrativeOverride: input.narrativeOverride })
        .incident_what ?? ''
      const { data: esc, error: escErr } = await sb
        .from('single_post_recon_escalations')
        .insert({
          guard_id: input.guard_id,
          detachment_id: input.detachment_id,
          flag_code: input.flag_code,
          period_start: periodStart,
          period_end: periodEnd,
          work_dates: confirmed,
          evidence_snapshot: snapshot,
          narrative: draftNarrative,
          filed_by: user.id,
        })
        .select('id')
        .single()
      if (escErr || !esc) {
        // 23505 = someone else just filed it; return that one.
        if (escErr?.code === '23505') {
          const { data: dup } = await sb
            .from('single_post_recon_escalations')
            .select('ias_id, blotter_case_no')
            .eq('guard_id', input.guard_id).eq('flag_code', input.flag_code).eq('period_start', periodStart)
            .maybeSingle()
          if (dup?.ias_id) return { ok: true, iasId: dup.ias_id, blotter: dup.blotter_case_no ?? '', alreadyFiled: true }
        }
        return { ok: false, error: `Failed to record the case: ${escErr?.message ?? 'unknown error'}` }
      }
      escalationId = esc.id
      createdHere = true
    }

    // 4. Build the IAS draft, allocate a blotter, insert ias_records.
    const draft = prefillIASFromSinglePost({ group, workDates: confirmed, narrativeOverride: input.narrativeOverride })
    const { data: blotterSeq, error: blotterErr } = await sb.rpc('next_ias_blotter_no')
    if (blotterErr) {
      if (createdHere) await sb.from('single_post_recon_escalations').delete().eq('id', escalationId).is('ias_id', null)
      return { ok: false, error: `Failed to allocate blotter: ${blotterErr.message}` }
    }
    const blotterNo = formatBlotterCase(Number(todayPHT().slice(0, 4)), Number(blotterSeq))

    const { data: ias, error: iasErr } = await sb
      .from('ias_records')
      .insert({
        blotter_case_no: blotterNo,
        guard_id: draft.guard_id,
        detachment_id: draft.detachment_id,
        filed_by: user.id,
        deviation: draft.deviation,
        time_observed: draft.time_observed,
        incident_who: draft.incident_who,
        incident_what: draft.incident_what,
        incident_where: draft.incident_where,
        incident_when: draft.incident_when,
        incident_why: draft.incident_why,
        source_type: 'single_post_recon',
        source_id: escalationId,
      })
      .select('id')
      .single()
    if (iasErr || !ias) {
      // A concurrent call may have won the partial-unique-index race on source_id and
      // already created the IAS for this escalation. Adopt the winner rather than failing.
      if (iasErr?.code === '23505') {
        const { data: won } = await sb
          .from('ias_records')
          .select('id, blotter_case_no')
          .eq('source_type', 'single_post_recon')
          .eq('source_id', escalationId)
          .maybeSingle()
        if (won) {
          await sb
            .from('single_post_recon_escalations')
            .update({ ias_id: won.id, blotter_case_no: won.blotter_case_no ?? blotterNo, updated_at: new Date().toISOString() })
            .eq('id', escalationId)
          return { ok: true, iasId: won.id, blotter: won.blotter_case_no ?? '', alreadyFiled: true }
        }
      }
      if (createdHere) await sb.from('single_post_recon_escalations').delete().eq('id', escalationId).is('ias_id', null)
      return { ok: false, error: `Failed to create IAS case: ${iasErr?.message ?? 'unknown error'}` }
    }

    // 5. Link the escalation row to the IAS + denormalize the blotter.
    await sb
      .from('single_post_recon_escalations')
      .update({ ias_id: ias.id, blotter_case_no: blotterNo, narrative: draft.incident_what, updated_at: new Date().toISOString() })
      .eq('id', escalationId)

    // 6. Audit + notify. The case is already fully filed at this point, so these are
    // best-effort: logAuditEvent never throws by contract, and we wrap the block so that
    // even a thrown (vs returned) notify/client error cannot mask a successful filing.
    try {
      await logAuditEvent({
        action: AUDIT_ACTIONS.manhour.single_post_escalate_ias,
        resourceType: 'single_post_recon_escalations',
        resourceId: escalationId,
        metadata: { ias_id: ias.id, blotter_case_no: blotterNo, flag_code: input.flag_code, guard_id: input.guard_id },
      })
      await notifyAdmins({
        allFailed: 'queue',
        type: 'manhour.single_post_escalate_ias',
        priority: 'high',
        detachmentId: input.detachment_id,
        resourceType: 'single_post_recon_escalations',
        resourceId: escalationId,
        title: `Single-post case filed — ${blotterNo}`,
        body: `${draft.incident_who} at ${draft.incident_where}: ${draft.deviation}.`,
        payload: { ias_id: ias.id, guard_id: input.guard_id, flag_code: input.flag_code, ...factsToPayload({ detachmentId: input.detachment_id, guardId: input.guard_id, guardName: draft.incident_who ?? undefined, offense: draft.deviation ?? undefined, iasCaseNo: blotterNo }) },
      })
    } catch {
      // Already filed — swallow audit/notify hiccups rather than report a false failure.
    }

    return { ok: true, iasId: ias.id, blotter: blotterNo }
  } catch (e) {
    if (isNextControlFlow(e)) throw e
    return { ok: false, error: e instanceof Error ? e.message : 'Unexpected error filing the case.' }
  }
}

export type BulkResultItem = {
  guard_id: string
  flag_code: FlagCode
  ok: boolean
  iasId?: string
  blotter?: string
  alreadyFiled?: boolean
  error?: string
}

// Server-side ceiling on one bulk escalation. Matches the 200 used by every peer
// bulk cap (BULK_CAP in lib/uir/bulk.ts, BULK_MOVEMENT_CAP in
// lib/employees/bulk-movements.ts, REASSIGN_CAP in lib/reports/reassign.ts).
// This is the real bound: the ias_escalate_bulk rate limit caps how OFTEN a bulk
// runs, this caps how BIG one can be. Without it a single call could file an
// unbounded number of ias_records rows, each burning a blotter number.
const ESCALATE_BULK_CAP = 200

export async function escalateSinglePostBulk(inputs: EscalateInput[]): Promise<{ results: BulkResultItem[] }> {
  if (inputs.length > ESCALATE_BULK_CAP) {
    const msg = `Too many selected (${inputs.length}). Escalate at most ${ESCALATE_BULK_CAP} at a time.`
    return { results: inputs.map((i) => ({ guard_id: i.guard_id, flag_code: i.flag_code, ok: false, error: msg })) }
  }

  // Rate limit: 10/hr, charged ONCE for the whole bulk rather than per item —
  // see ias_escalate_bulk in lib/rate-limit/limits.ts. The per-item requireAdmin()
  // inside escalateSinglePostFlag authorises each write but bounds neither the
  // size of one call (the cap above) nor how often it runs (the gate below).
  // See escalateSinglePostFlag for why this pairing and this section key.
  await requireAdmin()
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) {
    return { results: inputs.map((i) => ({ guard_id: i.guard_id, flag_code: i.flag_code, ok: false, error: sectionGate.error })) }
  }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { results: inputs.map((i) => ({ guard_id: i.guard_id, flag_code: i.flag_code, ok: false, error: 'Not authenticated.' })) }
  const limit = await gate('ias_escalate_bulk', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    const msg = rateLimitError(limit, 'ias_escalate_bulk').message
    return { results: inputs.map((i) => ({ guard_id: i.guard_id, flag_code: i.flag_code, ok: false, error: msg })) }
  }

  const results: BulkResultItem[] = []
  for (const inp of inputs) {
    try {
      const r = await escalateSinglePostFlag(inp)
      results.push(
        r.ok
          ? { guard_id: inp.guard_id, flag_code: inp.flag_code, ok: true, iasId: r.iasId, blotter: r.blotter, alreadyFiled: r.alreadyFiled }
          : { guard_id: inp.guard_id, flag_code: inp.flag_code, ok: false, error: r.error },
      )
    } catch (e) {
      // escalateSinglePostFlag is total (returns a result for all non-control-flow errors);
      // this guard only re-throws a genuine redirect/notFound so one item can't abort the batch.
      if (isNextControlFlow(e)) throw e
      results.push({ guard_id: inp.guard_id, flag_code: inp.flag_code, ok: false, error: e instanceof Error ? e.message : 'Unexpected error.' })
    }
  }
  return { results }
}
