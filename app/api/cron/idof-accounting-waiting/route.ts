// app/api/cron/idof-accounting-waiting/route.ts
//
// Vercel-Cron (Mon 03:10 UTC = 11:10 PHT) weekly reminder to ACCOUNTING listing
// IDOF lines that were sent to Accounting 7+ days ago and are still not
// acknowledged: exactly the hub ledger rule (applyWaitingOnAccounting in
// lib/idof/history-filters.ts, shared with the Waiting on Accounting tab's ledger
// and its badge). It chases LINES: a line stored in parts (lib/idof/split-lines.ts)
// counts once here, while the tab and badge list each part.
// Re-sends EVERY week while anything is still waiting (no fingerprint cursor: a
// reminder that goes silent because nobody acted defeats its purpose); an empty
// set skips with reason 'none_waiting'.
// Sheet-imported rows are NOT excluded: a line sent and never acknowledged still
// waits, and the tab badge counts it. Bearer auth, admin client, heartbeat +
// run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { idofAccountingWaiting } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { todayPHT } from '@/lib/datetime/pht'
import { applyWaitingOnAccounting } from '@/lib/idof/history-filters'
import {
  type AccountingWaitingRow,
  decideAccountingWaiting,
  buildAccountingWaitingMessage,
} from '@/lib/idof/accounting-waiting'
import { groupSplitLines } from '@/lib/idof/split-lines'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'idof.accounting_waiting'

export const GET = withCronHealth(idofAccountingWaiting, async (sb) => {
  // Owner kill-switch, or no channel left at all: skip. The Email toggle alone never skips.
  // A lost read must fail the run, not masquerade as a 'disabled' skip (which
  // withCronHealth records as ok).
  const { data: reg, error: regErr } = await sb
    .from('notification_registry').select('enabled, channels')
    .eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (regErr) throw new Error(`notification_registry read failed (code ${regErr.code ?? 'unknown'})`)
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }
  const channels: unknown[] = Array.isArray(reg.channels) ? reg.channels : []
  const emailOn = channels.includes('email')
  if (!emailOn && !channels.includes('in_app')) return { skipped: true, reason: 'no_channel' }

  const today = todayPHT()

  // Oldest-sent first (the longest-waiting lead the top-5) + a hard row bound
  // (safety); `count: exact` keeps the title's total honest past the bound.
  const base = sb
    .from('idof_entries')
    .select('id, accounting_informed_at, detachment_id, created_at, request_type, post_assignment, idof_number, start_date, end_date, import_row_ref, augmentation_report_id, detachment:detachments!detachment_id(name)', { count: 'exact' })
  const { data, error, count } = await applyWaitingOnAccounting(base, today)
    .order('accounting_informed_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(200)
  if (error) throw new Error(`idof_entries fetch failed: ${error.message}`)

  const fetched = (data ?? []) as any[]
  const rows: AccountingWaitingRow[] = groupSplitLines(fetched).map((parts) => ({
    entryId: parts[0].id,
    detachmentName: parts[0].detachment?.name ?? 'Unknown detachment',
    // The line has waited since its earliest-sent part.
    informedAt: parts.map((p) => p.accounting_informed_at as string).sort()[0],
  }))
  const tabRows = Math.max(count ?? 0, fetched.length)
  const total = tabRows - (fetched.length - rows.length)

  const decision = decideAccountingWaiting(rows)
  if (!decision.fire) return { skipped: true, reason: 'none_waiting' }
  const { title, body } = buildAccountingWaitingMessage(rows, today, total, tabRows)
  const res = await notifyAdmins({
    allFailed: 'queue',
    type: KIND, priority: 'low', title, body,
    payload: { count: total },
    // Email channel off: inbox only. The restriction matters: the legacy all-admin path ignores registry channels.
    restrictChannels: emailOn ? undefined : ['in_app'],
  })
  // notifyAdmins swallows a failed admin_notifications insert; don't report
  // fired when the reminder was never delivered.
  assertAdminNoticeDelivered(res, 'idof_accounting_waiting')
  // Email off and no inbox channel in the notifier's copy of the registry: nothing was delivered, so do not report fired.
  if (!emailOn && !res.inAppExpected) return { skipped: true, reason: 'no_channel' }

  return { fired: true, count: total }
})
