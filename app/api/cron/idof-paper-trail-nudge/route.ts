// app/api/cron/idof-paper-trail-nudge/route.ts
//
// Vercel-Cron (Mon 03:00 UTC = 11:00 PHT) weekly IDOF paper-trail nudge. Loads
// app-created idof_entries older than 7 days still missing reported_by /
// received_by / accounting acknowledged (backfilled/enriched sheet rows are
// excluded), and fires an admin digest ONLY when the missing-entry set changed
// since the last run (fingerprint cursor in app_settings). A line stored in parts
// (lib/idof/split-lines.ts) is one entry, under its first part's id. Bearer auth,
// admin client, heartbeat + run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { idofPaperTrailNudge } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { addDaysPHT, todayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import {
  type NudgeRow,
  missingPaperTrailFields,
  decidePaperTrailNudge,
  buildPaperTrailNudgeMessage,
} from '@/lib/idof/paper-trail-nudge'
import { groupSplitLines } from '@/lib/idof/split-lines'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'idof.paper_trail_nudge'
const FP_KEY = 'idof.paper_trail_nudge.last_fingerprint'
const SINCE_KEY = 'idof.paper_trail_nudge.since'
// The paper-trail columns (reported_by / received_by / accounting_confirmed_at)
// went live 2026-07-06 unbackfilled — every app entry created before then reads
// as "missing paper trail" (historical debt back to April). Floor the query at
// the feature-launch date so the nudge only surfaces recently-forgotten entries,
// not the whole pre-feature backlog. Overridable via the SINCE_KEY app_setting.
const DEFAULT_PAPER_TRAIL_SINCE = '2026-07-06'

export const GET = withCronHealth(idofPaperTrailNudge, async (sb) => {
  // Owner kill-switch, or no channel left at all: skip without advancing the cursor. The Email toggle alone never skips.
  const { data: reg } = await sb
    .from('notification_registry').select('enabled, channels')
    .eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }
  const channels: unknown[] = Array.isArray(reg.channels) ? reg.channels : []
  const emailOn = channels.includes('email')
  if (!emailOn && !channels.includes('in_app')) return { skipped: true, reason: 'no_channel' }

  const cutoff = addDaysPHT(todayPHT(), -7) // entries created on/before this date

  // Feature-launch floor — exclude the unbackfilled pre-feature backlog.
  const { data: sinceRow } = await sb
    .from('app_settings').select('value').eq('key', SINCE_KEY).maybeSingle()
  const since = ((sinceRow?.value as string | undefined) ?? '').trim() || DEFAULT_PAPER_TRAIL_SINCE

  // Age off created_at; exclude sheet-backfilled/enriched rows (import_source set)
  // and anything before the paper-trail workflow launch. Oldest-first (most
  // overdue lead the digest's top-5). Every matching row is read, in pages
  // (#822): complete rows match too, so any fixed bound would fill up with them
  // and hide newer incomplete lines.
  const data = await fetchAllRows<any>(() => sb
    .from('idof_entries')
    .select('id, reported_by, reported_by_employee_id, received_by, accounting_confirmed_at, import_source, created_at, detachment_id, request_type, post_assignment, idof_number, start_date, end_date, import_row_ref, augmentation_report_id, detachment:detachments!detachment_id(name)')
    .is('import_source', null)
    .gte('created_at', phtDayBoundsUtc(since).gteUtc)
    .lte('created_at', phtDayBoundsUtc(cutoff).lteUtc)
    .order('created_at', { ascending: true }),
  ).catch((e: Error) => { throw new Error(`idof_entries fetch failed: ${e.message}`, { cause: e }) })

  // Every field name, in the order the digest lists them.
  const fieldOrder = missingPaperTrailFields({ reported_by: null, reported_by_employee_id: null, received_by: null, accounting_confirmed_at: null })
  const rows: NudgeRow[] = []
  // Group before dropping complete rows: a completed first part still gives the line its id.
  for (const parts of groupSplitLines(data)) {
    const gaps = new Set(parts.flatMap((p) => missingPaperTrailFields(p)))
    const missing = fieldOrder.filter((f) => gaps.has(f))
    if (missing.length === 0) continue
    rows.push({ entryId: parts[0].id, detachmentName: parts[0].detachment?.name ?? 'Unknown detachment', missing })
  }

  const { data: fpRow } = await sb
    .from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()

  const decision = decidePaperTrailNudge(rows, lastFp)
  if (decision.fire) {
    const { title, body } = buildPaperTrailNudgeMessage(rows)
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only (emailed-notice.ts, #2235).
    // The digest names the whole current set, so the occurrence covers every current entry: a set that only shrank between attempts is
    // still the same occurrence, a genuinely new entry goes out in full.
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, rows.map((r) => r.entryId))
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND, priority: 'low', title, body,
      payload: { count: decision.count, fingerprint: decision.fingerprint },
      // Email channel off: inbox only. The restriction matters: the legacy all-admin path ignores registry channels.
      restrictChannels: occ.restrictChannels ?? (emailOn ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${todayPHT()}`,
    })
    await occ.record(res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'idof_paper_trail_nudge')
    // Email off and no inbox channel in the notifier's copy of the registry: nothing was delivered, so leave the cursor.
    if (!emailOn && !res.inAppExpected) return { skipped: true, reason: 'no_channel' }
  }
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  return { fired: decision.fire, count: decision.count }
})
