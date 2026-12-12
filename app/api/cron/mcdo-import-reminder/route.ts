// app/api/cron/mcdo-import-reminder/route.ts
//
// Vercel-Cron (daily 21:00 UTC = 05:00 PHT) staleness-based nudge: fires an admin
// notification when the newest COMMITTED (non-reverted) McDo org-chart import is
// older than the configured threshold, re-nudging every renudge_days until a fresh
// import lands. Kill-switch = notification_registry.enabled. Date cursor in
// app_settings prevents repeat fires within a re-nudge window.
//
// Monitored by cron-health: stamps a heartbeat on every invocation and records its
// run outcome (a disabled-skip counts as a healthy run).
import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { todayPHT, phtDateOf } from '@/lib/datetime/pht'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, clearEmailedMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { decideReminder, buildReminderMessage, parseStaleDays, parseRenudgeDays } from '@/lib/mcdo-stores/import/reminder'
import { recordCronOutcome } from '@/lib/cron-health/outcome'
import { mcdoImportReminder } from '@/lib/cron-health/registry'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'mcdo_import.reminder_due'
const STALE_KEY = 'mcdo.import_reminder.stale_days'
const RENUDGE_KEY = 'mcdo.import_reminder.renudge_days'
const CURSOR_KEY = 'mcdo.import_reminder.last_nudge_date'
const MARKER_KEY = emailedMarkerKey(CURSOR_KEY)

export async function GET(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  if (!hasAdminClient()) return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any

  // Heartbeat on EVERY invocation (after the guards) so the watchdog can detect a
  // stall. Best-effort — a transient stamp failure must not abort the run.
  try {
    await sb.from('app_settings').upsert({ key: mcdoImportReminder.heartbeatKey, value: new Date().toISOString() }, { onConflict: 'key' })
  } catch { /* heartbeat is best-effort observability */ }

  const startedAtMs = Date.now()
  try {
    // Kill-switch — skip WITHOUT advancing the cursor. A disabled feature is still a
    // HEALTHY run (record ok so any stale failCount resets). (In-app-first: don't
    // gate on the email channel; notifyAdmins handles channels internally.)
    const { data: reg } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', KIND).maybeSingle()
    if (!reg || reg.enabled !== true) {
      await recordCronOutcome(sb, mcdoImportReminder, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs, skipFold: true })
      return NextResponse.json({ skipped: true, reason: 'disabled' })
    }

    const today = todayPHT()

    const [{ data: lastImp }, { data: settings }] = await Promise.all([
      sb.from('mcdo_store_imports').select('committed_at').eq('status', 'committed').order('committed_at', { ascending: false }).limit(1).maybeSingle(),
      sb.from('app_settings').select('key, value').in('key', [STALE_KEY, RENUDGE_KEY, CURSOR_KEY, MARKER_KEY]),
    ])
    const cfg = new Map<string, string>(((settings ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]))
    const committedAt = (lastImp as { committed_at: string | null } | null)?.committed_at ?? null
    // The PHT calendar date of the commit: decideReminder compares it with `today` (PHT).
    const latestCommittedAt = committedAt ? phtDateOf(committedAt) : null

    const decision = decideReminder({
      latestCommittedAt,
      today,
      staleDays: parseStaleDays(cfg.get(STALE_KEY)),
      renudgeDays: parseRenudgeDays(cfg.get(RENUDGE_KEY)),
      lastNudgeDate: cfg.get(CURSOR_KEY) ?? '',
    })

    if (decision.fire) {
      const { title, body } = buildReminderMessage(decision)
      // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only (emailed-notice.ts, #2235).
      // The occurrence is this import state (newest commit date) under the last-nudge date read above.
      const occ = await beginEmailedOccurrence(sb, CURSOR_KEY, cfg.get(CURSOR_KEY) ?? '', [latestCommittedAt ?? 'never'], cfg.get(MARKER_KEY) ?? '')
      const res = await notifyAdmins({
        allFailed: 'queue',
        type: KIND, priority: 'medium', title, body,
        payload: { neverImported: decision.neverImported, daysSinceImport: decision.daysSinceImport },
        restrictChannels: occ.restrictChannels,
        // Stable per PHT day (#1995): a same-day retry reuses each recipient's provider key.
        idempotencyBase: `${KIND}:${today}`,
      })
      await occ.record(res)
      // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the reminder was never delivered (#2208).
      assertAdminNoticeDelivered(res, 'mcdo_import_reminder')
      // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
      await advanceCursorAndClearMarker(sb, CURSOR_KEY, today, MARKER_KEY)
    } else if ((cfg.get(MARKER_KEY) ?? '') !== '') {
      // A quiet run writes no cursor, so a leftover marker is reset on its own: a LATER nudge for the same import state must email again.
      await clearEmailedMarker(sb, MARKER_KEY)
    }

    await recordCronOutcome(sb, mcdoImportReminder, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: true, fired: decision.fire, neverImported: decision.neverImported, daysSinceImport: decision.daysSinceImport })
  } catch (e) {
    console.error('[cron/mcdo-import-reminder] failed', e)
    await recordCronOutcome(sb, mcdoImportReminder, { status: 'failed', error: (e as Error)?.message ?? 'McDo import reminder failed.', durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: false, error: (e as Error)?.message ?? 'McDo import reminder failed.' }, { status: 500 })
  }
}
