'use server'

// Flag / clear one day of an SA's half-month payroll (A2 day reviews PR 2; spec 2.4 and 6.5).
// Gate = requireDecider (lib/sa-payroll/decider-gate.ts): admin tier + reports-admin EDIT, never your own DMC, service-role writer.
// Flag: DMC must be submitted AND pending. Clear: no pending test (a stale flag on a withdrawn / decided DMC must stay clearable).
// Both use the sa_payroll_day_tick rate bucket, like the tick actions. Every outcome is a fixed string (lint:raw-error-text);
// the note is never logged and never audited.
// The admin client calls router.refresh() once after the action, so no revalidatePath here (hard rule h21, same as day-review-actions.ts). The SA's own payroll
// page needs none either: it is rendered per request (cookie client, no cache or revalidate setting), so the SA sees the flag (or its removal) on the next load.
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { createClient } from '@/lib/supabase/server'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireDecider } from '@/lib/sa-payroll/decider-gate'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { cleanFlagNote, dateInPeriod, isDateKey, isUuid } from '@/lib/sa-payroll/day-flag-rules'
import { notifySaOfDayFlag } from '@/lib/sa-payroll/day-flag-notify'
import { FLAG_ALREADY_CLEARED, FLAG_ALREADY_OPEN, FLAG_BAD_INPUT, FLAG_NOT_PENDING, FLAG_OUT_OF_PERIOD } from '@/lib/sa-payroll/day-flag-copy'

// The refusal copy lives in day-flag-copy.ts (client-safe): the admin panel recognises the stale ones to refresh once.


// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC; pending-only; the service-role insert happens after it and the rate gate.
export async function flagSaPayrollDay(
  dmcId: string,
  workDate: string,
  note: string,
): Promise<{ ok: true; data: { flagId: string; notified: boolean } } | { error: string }> {
  if (!isUuid(dmcId) || !isDateKey(workDate)) return { error: FLAG_BAD_INPUT }
  const cleaned = cleanFlagNote(note)
  if (!cleaned.ok) return { error: cleaned.error }

  const decider = await requireDecider(dmcId)
  if (decider.error !== null) return { error: decider.error }
  const { writer, userId, dmc } = decider
  // Check-then-act: an approve that lands between this check and the insert below can leave a flag on an approved DMC. Accepted: flags never
  // gate Approve, and clear works on any status, so the stale flag stays clearable. Same accepted-race class as the plan's open points.
  if (!dmc.submitted_at || dmc.review_status !== 'pending') return { error: FLAG_NOT_PENDING }
  const rl = await rateGate('sa_payroll_day_tick', userId, { userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { error: rateLimitError(rl, 'sa_payroll_day_tick').message }

  // The period (for the in-period test and the SA notice) - requireDecider returns only sa_id / status / submitted_at.
  const per = await writer
    .from('sa_payroll_dmcs')
    .select('payroll_period_id, payroll_periods(period_code, start_date, end_date)')
    .eq('id', dmcId)
    .maybeSingle()
  if (readFailed(per) || !per.data) return { error: 'Could not load this DMC — try again.' }
  const period = per.data.payroll_periods as { period_code: string; start_date: string; end_date: string } | null
  if (!period || !dateInPeriod(workDate, period.start_date, period.end_date)) return { error: FLAG_OUT_OF_PERIOD }

  const ins = await writer
    .from('sa_payroll_day_flags')
    .insert({ dmc_id: dmcId, work_date: workDate, note: cleaned.note, flagged_by: userId })
    .select('id')
    .single()
  if (ins.error?.code === '23505') return { error: FLAG_ALREADY_OPEN }
  if (readFailed(ins) || !ins.data?.id) return { error: 'Could not flag this day — try again.' }
  const flagId = ins.data.id as string

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.day_flagged,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmcId,
    metadata: { flagId, workDate, saId: dmc.sa_id },
  })

  // The flag is saved; the notice is best effort and never undoes it.
  let notified = false
  try {
    const sent = await notifySaOfDayFlag(writer, {
      saId: dmc.sa_id, flagId, dmcId, workDate,
      periodId: per.data.payroll_period_id as string, periodStart: period.start_date, periodEnd: period.end_date, note: cleaned.note,
    })
    notified = sent.notified > 0
  } catch (error) {
    console.error('[sa-payroll/day-flags] SA notice failed', { saId: dmc.sa_id, recordId: flagId, error })
  }

  return { ok: true, data: { flagId, notified } }
}

// authz-ok: gated by requireDecider (lib/sa-payroll/decider-gate.ts) = requireAdminSectionEdit('reports-admin') + never-your-own-DMC; the flag is first read through the caller's session (RLS shows it to the admin tier only); the write is a conditional service-role update after the gate and the rate gate.
export async function clearSaPayrollDayFlag(
  flagId: string,
): Promise<{ ok: true; data: { flagId: string } } | { error: string }> {
  if (!isUuid(flagId)) return { error: 'This flag could not be cleared — reload and try again.' }

  // The DMC is needed to run the gate. Read the flag through the CALLER'S session: the SELECT policy admits the admin tier and the
  // DMC's own SA, so a non-admin learns nothing here and anyone the gate refuses afterwards learns nothing new.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const session = (await createClient()) as any
  const f = await session.from('sa_payroll_day_flags').select('id, dmc_id, work_date, cleared_at').eq('id', flagId).maybeSingle()
  if (readFailed(f)) return { error: 'Could not load this flag — try again.' }
  if (!f.data) return { error: 'Flag not found.' }
  const dmcId = f.data.dmc_id as string
  const workDate = f.data.work_date as string

  const decider = await requireDecider(dmcId)
  if (decider.error !== null) return { error: decider.error }
  const { writer, userId } = decider
  const rl = await rateGate('sa_payroll_day_tick', userId, { userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { error: rateLimitError(rl, 'sa_payroll_day_tick').message }
  if (f.data.cleared_at) return { error: FLAG_ALREADY_CLEARED }

  const upd = await writer
    .from('sa_payroll_day_flags')
    .update({ cleared_by: userId, cleared_at: new Date().toISOString() })
    .eq('id', flagId)
    .is('cleared_at', null)
    .select('id')
  if (upd.error) return { error: 'Could not clear this flag — try again.' }
  if (!upd.data || upd.data.length === 0) return { error: FLAG_ALREADY_CLEARED }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.day_flag_cleared,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmcId,
    metadata: { flagId, workDate },
  })
  return { ok: true, data: { flagId } }
}
