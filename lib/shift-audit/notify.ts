import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { employeeNamesByLogin } from '@/lib/employees/login-employee-names'
import { todayPHT } from '@/lib/datetime/pht'
import { fmtHrs } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { fmtOrderRates, readOrderRows, shiftHours } from './order-hours'
import { resolveChangerName } from './shift-change-feed'

// In-app notice to admins when an SA (a non-admin) saves duty-shift times. Called by saveDutyShift AFTER the
// sa_save_duty_shift RPC reported a real change (it returns false for a no-op or a repeated identical save, #3086), with THIS
// call's own arguments (owner decision R5c: no before-read, no audit lookup, so the notice states what was saved, not a from-value).
// The body also sets the saved window against the guard order's hours per day (today's order).
// Lives here, not in the 'use server' actions file, so it is not a callable endpoint. Never throws: the change already
// committed. Every Supabase read below inspects .error.

type Shift = 'ds' | 'ns'

const hhmm = (v: string | null | undefined): string | null => (v ? v.slice(0, 5) : null)

/** What can be said for certain about the saved window against the order; '' when nothing can (no order, read failed). */
function orderSentence(rows: Parameters<typeof shiftHours>[0], shift: Shift, start: string | null, end: string | null, today: string): string {
  const { hours, rates, differs } = shiftHours(rows, shift, start, end, today)
  if (!rates?.length) return ''
  if (hours === null) return ` The order says ${fmtOrderRates(rates)}.`
  return differs ? ` The order says ${fmtOrderRates(rates)}, this is ${fmtHrs(hours)} h.` : ''
}

export async function emitSaShiftChange(args: {
  detachmentId: string; changedBy: string; shift: Shift; start: string | null; end: string | null
}): Promise<void> {
  const { detachmentId, changedBy, shift, start, end } = args
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const today = todayPHT()
    const [det, who, employeeNames, orders] = await Promise.all([
      admin.from('detachments').select('name').eq('id', detachmentId).maybeSingle(),
      admin.from('profiles').select('full_name, email').eq('id', changedBy).maybeSingle(),
      employeeNamesByLogin(admin, [changedBy]).catch((error: unknown) => {
        console.error('[shift-notify] employee-name lookup failed', { userId: changedBy, error })
        return new Map<string, string>()
      }),
      readOrderRows(admin, [detachmentId], today), // never throws: null = no sentence
    ])
    if (det.error) console.error('[shift-notify] detachment lookup failed', { detachmentId, code: det.error.code })
    if (who.error) console.error('[shift-notify] changer lookup failed', { userId: changedBy, code: who.error.code })
    const detName = (det.data?.name as string | null | undefined)?.trim() || 'a detachment'
    const resolved = resolveChangerName({
      employeeName: employeeNames.get(changedBy),
      profileName: who.data?.full_name as string | null | undefined,
      email: who.data?.email as string | null | undefined,
    })
    // resolveChangerName falls back to the email when no name exists: a notice body must never carry it.
    const person = resolved === 'Unknown' || resolved.includes('@') ? 'An SA' : resolved
    const label = shift === 'ds' ? 'day' : 'night'
    const s = hhmm(start)
    const e = hhmm(end)
    const saved = s === null && e === null
      ? `${person} cleared the ${label} shift at ${detName}.`
      : `${person} saved the ${label} shift at ${detName} as ${s ?? 'not set'}–${e ?? 'not set'}.`
    const body = saved + orderSentence(orders && (orders.get(detachmentId) ?? []), shift, s, e, today)
    await notifyAdmins({
      allFailed: 'queue',
      type: 'detachment.shift_time_changed',
      priority: 'low',
      detachmentId,
      resourceType: 'detachment',
      resourceId: detachmentId,
      title: 'Shift time changed',
      body,
      payload: { detachment_id: detachmentId, shift, start: s, end: e },
    }, { detachmentId })
  } catch (error) {
    console.error('[shift-notify] fan-out failed', { detachmentId, userId: changedBy, error })
  }
}
