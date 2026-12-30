'use server'

// The supervisors' portal draft DMC (#535): a watermarked preview of one site's payroll period. Nothing is saved, numbered or
// signed. Every read is the session client's, so row security applies on top of the portal's own site check.

import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { validPeriodParams } from '@/lib/datetime/pht'
import { canonicalUuid } from '@/lib/dtr/own-record-text'
import { isServedInPeriod, loadClosedPeriods } from '@/lib/detachments/served-on'
import { buildDmcProps, renderDmcBuffer, DmcSourceReadError } from '@/lib/dmc/render'

type Result = { ok: true; data: { base64: string } } | { ok: false; error: string }

const MSG = {
  invalid: 'Reload the page and try again.',
  notYours: "This store isn't one of yours.",
  check: "Couldn't check this store — try again.",
  noPeriod: 'These dates are not a payroll period of this store.',
  notOpen: "This store wasn't open during this period.",
  read: "Couldn't read this store's hours — try again.",
  failed: "Couldn't make the draft DMC — try again.",
} as const
const fail = (error: string): Result => ({ ok: false, error })

export async function previewSupervisorDmc(input: { detachmentId: string; periodStart: string; periodEnd: string }): Promise<Result> {
  const detachmentId = canonicalUuid(input?.detachmentId)
  const period = validPeriodParams(input?.periodStart, input?.periodEnd)
  if (!detachmentId || !period) return fail(MSG.invalid)
  // Throws on denial.
  const access = await requireSupervisorOrAdmin()
  if (!access.detachmentIds.includes(detachmentId)) return fail(MSG.notYours)
  const limit = await gate('default_server_action', `user:${access.userId}`, { userId: access.userId })
  if (!limit.allowed) return fail(rateLimitError(limit, 'default_server_action').message)

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = (await createClient()) as any
    const { data: det, error: detErr } = await sb.from('detachments')
      .select('id, batch_id, status, end_date, client_id').eq('id', detachmentId).maybeSingle()
    if (detErr || !det) return fail(MSG.check)
    if (!det.batch_id) return fail(MSG.noPeriod)
    const [client, payroll] = await Promise.all([
      det.client_id ? sb.from('clients').select('name').eq('id', det.client_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      // Both ends must match a period of the site's OWN batch.
      sb.from('payroll_periods').select('period_code').eq('batch_id', det.batch_id)
        .eq('start_date', period.start).eq('end_date', period.end).order('period_code').limit(1).maybeSingle(),
    ])
    if (client.error || payroll.error || (det.client_id && !client.data)) return fail(MSG.check)
    if (!payroll.data) return fail(MSG.noPeriod)
    if (det.status === 'terminated') {
      const closures = await loadClosedPeriods(sb, [det.id])
      if (!isServedInPeriod({ id: det.id, status: det.status, end_date: det.end_date }, closures, period.start, period.end)) return fail(MSG.notOpen)
    }
    const { props } = await buildDmcProps(sb, {
      detachmentId, clientName: client.data?.name ?? '', periodCode: payroll.data.period_code, periodStart: period.start,
      periodEnd: period.end, periodType: 'payroll', preparedBy: '', reviewedBy: '', approvedBy: '', watermark: 'PREVIEW — not final',
    })
    const buffer = await renderDmcBuffer(props)
    return { ok: true, data: { base64: buffer.toString('base64') } }
  } catch (e) {
    if (e instanceof DmcSourceReadError) return fail(MSG.read)
    console.error('[supervisor-dmc] draft failed', { detachment_id: detachmentId, error: e })
    return fail(MSG.failed)
  }
}
