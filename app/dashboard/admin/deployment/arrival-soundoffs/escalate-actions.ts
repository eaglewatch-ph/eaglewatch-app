// app/dashboard/admin/deployment/arrival-soundoffs/escalate-actions.ts
'use server'

import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { factsToPayload } from '@/lib/notifications/facts'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { todayPHT } from '@/lib/datetime/pht'
import {
  getArrivalComplianceForWindow,
  arrivalWindowRange,
} from '@/lib/deployment-soundoff/compliance'
import { resolveChronicThreshold, ARRIVAL_CHRONIC_KEYS } from '@/lib/deployment-soundoff/settings'
import { prefillIASFromArrivalChronic } from '@/lib/deployment-soundoff/escalate-to-ias'

export type EscalateArrivalInput = {
  guard_id: string
  detachment_id: string
  claimed_movement_ids: string[] // the missed AOs being charged
  narrativeOverride?: string
}

export type EscalateArrivalResult =
  | { ok: true; iasId: string; blotter: string; alreadyFiled?: boolean }
  | { ok: false; error: string }

function isNextControlFlow(e: unknown): boolean {
  if (!e || typeof e !== 'object' || !('digest' in e)) return false
  const digest = (e as { digest?: unknown }).digest
  return typeof digest === 'string' && (digest.startsWith('NEXT_REDIRECT') || digest === 'NEXT_NOT_FOUND')
}

export async function escalateArrivalChronic(input: EscalateArrivalInput): Promise<EscalateArrivalResult> {
  try {
    const gate = await requireAdminSectionEdit('deployment', 'file arrival-discipline cases')
    if (!gate.ok) return { ok: false, error: 'Not authorized to file discipline cases.' }

    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { ok: false, error: 'Not authenticated.' }

    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = admin as any

    // 1. Re-derive server-side (never trust the client).
    const { data: settingRows } = await sb.from('app_settings').select('key, value')
      .in('key', [ARRIVAL_CHRONIC_KEYS.windowDays])
    const { windowDays } = resolveChronicThreshold((settingRows ?? []) as { key: string; value: string }[])
    const today = todayPHT()
    const { from: windowStart, to: windowEnd } = arrivalWindowRange(windowDays, today)

    const aggregates = await getArrivalComplianceForWindow({
      detachmentIds: [input.detachment_id], windowDays, today,
    })
    const agg = aggregates.find((a) => a.guardId === input.guard_id && a.detachmentId === input.detachment_id)
    if (!agg) return { ok: false, error: 'No arrival record for this guard — refresh and try again.' }

    const missedById = new Map(agg.missed.map((m) => [m.movementId, m]))
    const claimed = input.claimed_movement_ids.filter((id) => missedById.has(id))
    if (claimed.length === 0) return { ok: false, error: 'No missed arrivals remain to charge — refresh and try again.' }

    // 2. Resume / dedup: are any of these AOs already claimed?
    const { data: priorClaims } = await sb
      .from('arrival_discipline_escalation_dates')
      .select('movement_id, escalation_id')
      .in('movement_id', claimed)

    let escalationId: string | null = null
    let createdHere = false

    if ((priorClaims ?? []).length > 0) {
      const escIds = Array.from(new Set((priorClaims as { escalation_id: string }[]).map((c) => c.escalation_id)))
      if (escIds.length === 1) {
        const { data: esc } = await sb
          .from('arrival_discipline_escalations')
          .select('id, ias_id, blotter_case_no')
          .eq('id', escIds[0])
          .maybeSingle()
        if (esc?.ias_id) {
          return { ok: true, iasId: esc.ias_id, blotter: esc.blotter_case_no ?? '', alreadyFiled: true }
        }
        if (esc) escalationId = esc.id
      }
      if (!escalationId) {
        return { ok: false, error: 'Some of these dates were already filed — refresh and try again.' }
      }
    }

    // 3. Create the header + claim the dates (UNIQUE(movement_id) is the race guard).
    if (!escalationId) {
      const missedEvidence = claimed.map((id) => missedById.get(id)!)
      const snapshot = [
        ...missedEvidence.map((m) => ({
          movement_id: m.movementId, effective_date: m.effectiveDate, shift: m.shift,
          deadline: m.deadline, acknowledged_at: m.acknowledgedAt, outcome: 'missed', minutes_late: null,
        })),
        ...agg.late.map((l) => ({
          movement_id: l.movementId, effective_date: l.effectiveDate, shift: l.shift,
          deadline: null, acknowledged_at: null, outcome: 'late', minutes_late: l.minutesLate,
        })),
      ]
      const draftNarrative = prefillIASFromArrivalChronic({
        guardId: input.guard_id, guardName: agg.guardName, detachmentId: input.detachment_id,
        detachmentName: agg.detachmentName, windowDays,
        missed: missedEvidence.map((m) => ({ effectiveDate: m.effectiveDate, shift: m.shift, deadline: m.deadline })),
        late: agg.late.map((l) => ({ effectiveDate: l.effectiveDate, shift: l.shift, minutesLate: l.minutesLate })),
        narrativeOverride: input.narrativeOverride,
      }).incident_what ?? ''

      const { data: esc, error: escErr } = await sb
        .from('arrival_discipline_escalations')
        .insert({
          guard_id: input.guard_id, detachment_id: input.detachment_id,
          window_start: windowStart, window_end: windowEnd,
          missed_count: claimed.length, late_count: agg.late.length,
          narrative: draftNarrative, evidence_snapshot: snapshot, filed_by: user.id,
        })
        .select('id')
        .single()
      if (escErr || !esc) return { ok: false, error: `Failed to record the case: ${escErr?.message ?? 'unknown error'}` }
      escalationId = esc.id
      createdHere = true

      const childRows = claimed.map((id) => {
        const m = missedById.get(id)!
        return { escalation_id: escalationId, movement_id: id, effective_date: m.effectiveDate, shift: m.shift, outcome: 'missed', minutes_late: null }
      })
      const { error: childErr } = await sb.from('arrival_discipline_escalation_dates').insert(childRows)
      if (childErr) {
        if (createdHere) await sb.from('arrival_discipline_escalations').delete().eq('id', escalationId).is('ias_id', null)
        if (childErr.code === '23505') return { ok: false, error: 'Some of these dates were just filed by another case — refresh and try again.' }
        return { ok: false, error: `Failed to claim the dates: ${childErr.message}` }
      }
    }

    // 4. Build the IAS draft, allocate a blotter, insert ias_records.
    const draft = prefillIASFromArrivalChronic({
      guardId: input.guard_id, guardName: agg.guardName, detachmentId: input.detachment_id,
      detachmentName: agg.detachmentName, windowDays,
      missed: claimed.map((id) => { const m = missedById.get(id)!; return { effectiveDate: m.effectiveDate, shift: m.shift, deadline: m.deadline } }),
      late: agg.late.map((l) => ({ effectiveDate: l.effectiveDate, shift: l.shift, minutesLate: l.minutesLate })),
      narrativeOverride: input.narrativeOverride,
    })

    const { data: blotterSeq, error: blotterErr } = await sb.rpc('next_ias_blotter_no')
    if (blotterErr) {
      if (createdHere) await sb.from('arrival_discipline_escalations').delete().eq('id', escalationId).is('ias_id', null)
      return { ok: false, error: `Failed to allocate blotter: ${blotterErr.message}` }
    }
    const blotterNo = formatBlotterCase(Number(todayPHT().slice(0, 4)), Number(blotterSeq))

    // Insert mirrors single-post-recon, plus `offense` (Section B): ias_records
    // HAS a nullable `offense` text column. Single-post leaves it for the officer
    // to fill, but the chronic-arrival case carries a known offense from the
    // `chronic_arrival` template (spec §6), so we populate it at filing.
    const { data: ias, error: iasErr } = await sb
      .from('ias_records')
      .insert({
        blotter_case_no: blotterNo,
        guard_id: draft.guard_id,
        detachment_id: draft.detachment_id,
        filed_by: user.id,
        deviation: draft.deviation,
        offense: draft.offense,
        time_observed: draft.time_observed,
        incident_who: draft.incident_who,
        incident_what: draft.incident_what,
        incident_where: draft.incident_where,
        incident_when: draft.incident_when,
        incident_why: draft.incident_why,
        source_type: 'arrival_soundoff_chronic',
        source_id: escalationId,
      })
      .select('id')
      .single()
    if (iasErr || !ias) {
      if (iasErr?.code === '23505') {
        const { data: won } = await sb
          .from('ias_records')
          .select('id, blotter_case_no')
          .eq('source_type', 'arrival_soundoff_chronic')
          .eq('source_id', escalationId)
          .maybeSingle()
        if (won) {
          await sb.from('arrival_discipline_escalations')
            .update({ ias_id: won.id, blotter_case_no: won.blotter_case_no ?? blotterNo, updated_at: new Date().toISOString() })
            .eq('id', escalationId)
          return { ok: true, iasId: won.id, blotter: won.blotter_case_no ?? '', alreadyFiled: true }
        }
      }
      if (createdHere) await sb.from('arrival_discipline_escalations').delete().eq('id', escalationId).is('ias_id', null)
      return { ok: false, error: `Failed to create IAS case: ${iasErr?.message ?? 'unknown error'}` }
    }

    // 5. Link the escalation row to the IAS.
    await sb.from('arrival_discipline_escalations')
      .update({ ias_id: ias.id, blotter_case_no: blotterNo, narrative: draft.incident_what, updated_at: new Date().toISOString() })
      .eq('id', escalationId)

    // 6. Audit + notify (deployment + discipline admins). Best-effort.
    try {
      await logAuditEvent({
        action: AUDIT_ACTIONS.arrival.escalate_ias,
        resourceType: 'arrival_discipline_escalations',
        resourceId: escalationId ?? undefined,
        metadata: { ias_id: ias.id, blotter_case_no: blotterNo, guard_id: input.guard_id, missed_count: claimed.length },
      })
      // Registry-gated (arrival.escalate_ias): in-app broadcasts to all admins; email goes
      // to the configured deployment+discipline audience.
      await notifyAdmins({
        allFailed: 'queue',
        type: 'arrival.escalate_ias',
        priority: 'high',
        detachmentId: input.detachment_id,
        resourceType: 'arrival_discipline_escalations',
        resourceId: escalationId ?? undefined,
        title: `Arrival discipline case filed — ${blotterNo}`,
        body: `${draft.incident_who} at ${draft.incident_where}: ${claimed.length} missed arrival(s).`,
        payload: { ias_id: ias.id, guard_id: input.guard_id, ...factsToPayload({ detachmentId: input.detachment_id, guardId: input.guard_id, guardName: draft.incident_who ?? undefined, iasCaseNo: blotterNo, offense: `${claimed.length} missed arrival(s)` }) },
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

export type BulkArrivalResultItem = {
  guard_id: string
  detachment_id: string
  ok: boolean
  iasId?: string
  blotter?: string
  alreadyFiled?: boolean
  error?: string
}

export async function escalateArrivalChronicBulk(inputs: EscalateArrivalInput[]): Promise<{ results: BulkArrivalResultItem[] }> {
  const results: BulkArrivalResultItem[] = []
  for (const inp of inputs) {
    try {
      const r = await escalateArrivalChronic(inp)
      results.push(
        r.ok
          ? { guard_id: inp.guard_id, detachment_id: inp.detachment_id, ok: true, iasId: r.iasId, blotter: r.blotter, alreadyFiled: r.alreadyFiled }
          : { guard_id: inp.guard_id, detachment_id: inp.detachment_id, ok: false, error: r.error },
      )
    } catch (e) {
      if (isNextControlFlow(e)) throw e
      results.push({ guard_id: inp.guard_id, detachment_id: inp.detachment_id, ok: false, error: e instanceof Error ? e.message : 'Unexpected error.' })
    }
  }
  return { results }
}
