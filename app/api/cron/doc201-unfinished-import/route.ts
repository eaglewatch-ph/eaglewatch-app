// app/api/cron/doc201-unfinished-import/route.ts
//
// Hourly heads-up (Vercel cron, :25 past every hour) for a 201-list import that
// was left unfinished (stopped halfway, or superseded by a newer import) for
// MORE than an hour. Nothing else tells anyone: the Overview notice and the
// Import page only help whoever happens to open them.
//
// Fetch -> decide -> act. Reads EVERY unfinished batch through
// readAllUnfinishedDoc201Imports (complete and throwing: a partial list would
// silently drop batches, and a missing supersession read would mislabel rows),
// hands them to the pure lib/doc201/unfinished-reminder.ts decision, then acts.
//
// Two verdicts, deliberately independent:
//  - `degraded` (amber on /cron-health) is computed from the overdue batches
//    alone, so it stays lit while dedupe or the kill switch holds the
//    notification back. Never `failing`: the cron did its job.
//  - the notification: ONE aggregated notifyAdmins per run, at most one nudge
//    per batch per PHT day (cursor in app_settings, id -> date). The kill switch
//    is the notification_registry row doc201_import.unfinished, read explicitly
//    and failing CLOSED (notifyAdmins itself treats a missing row as enabled).
//    Disabled or missing: no notify and NO cursor write, so re-enabling nudges
//    what is still unfinished. Unlike the daily digests this does NOT return the
//    reserved `skipped: true` - it computed fully, and the degraded verdict must
//    still reach the cron-health page.
//
// THROWS (a failed run, retried next hour) on any read error, on a notifyAdmins
// rejection, on an in-app row that was expected but not written (notifyAdmins
// resolves normally when its insert fails), and on a cursor write error. The
// in-app check happens BEFORE the cursor write, so a lost notification retries.
//
// The notification carries counts, the oldest age and where to go - NEVER a
// filename or any other uploaded text (filenames are free text and can name a
// person).
//
// Concurrency: the cursor covers sequential runs. Two overlapping invocations
// (withCronHealth has no execution lock) or a notify followed by a failed cursor
// write can send one duplicate; acceptable for an hourly heads-up.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { doc201UnfinishedImport } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, clearEmailedMarker, readEmailedMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { todayPHT } from '@/lib/datetime/pht'
import { readAllUnfinishedDoc201Imports } from '@/app/dashboard/admin/deployment/expiring-files/import/unfinished'
import {
  decideDoc201UnfinishedNudges,
  formatUnfinishedNudgeCursor,
  parseUnfinishedNudgeCursor,
  unfinishedNudgeText,
} from '@/lib/doc201/unfinished-reminder'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'doc201_import.unfinished'
const CURSOR_KEY = 'doc201.unfinished_import.notified'
const MARKER_KEY = emailedMarkerKey(CURSOR_KEY)

export const GET = withCronHealth(doc201UnfinishedImport, async (sb) => {
  const today = todayPHT()
  const nowMs = Date.now()

  const rows = await readAllUnfinishedDoc201Imports(sb)

  // Owner kill-switch - fails CLOSED (see header).
  const { data: reg, error: regErr } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (regErr) throw new Error(`notification_registry read failed (code ${regErr.code ?? 'unknown'})`)
  const enabled = !!reg && reg.enabled === true

  const { data: cursorRow, error: cursorErr } = await sb.from('app_settings').select('value').eq('key', CURSOR_KEY).maybeSingle()
  if (cursorErr) throw new Error(`app_settings cursor read failed (code ${cursorErr.code ?? 'unknown'})`)
  const cursor = parseUnfinishedNudgeCursor(cursorRow?.value)

  const decision = decideDoc201UnfinishedNudges({ rows, cursor, nowMs, today })

  // A STATE, not an event: lit for as long as a batch is overdue, regardless of
  // dedupe or the kill switch.
  const overdue = decision.overdue.length
  const verdict = overdue > 0
    ? {
        degraded: true,
        degraded_detail: `${overdue} 201 import${overdue === 1 ? '' : 's'} unfinished for over an hour`,
      }
    : {}

  // A quiet run (nothing due, nothing pruned) writes no cursor, so a leftover emailed marker is reset on its own: when the same import is
  // later left unfinished again under an identical cursor, that nudge must email again (same rule as mcdo-import-reminder).
  if (decision.due.length === 0 && !decision.cursorChanged && (await readEmailedMarker(sb, MARKER_KEY)) !== null) {
    await clearEmailedMarker(sb, MARKER_KEY)
  }

  if (!enabled) {
    return { unfinished: decision.unfinished, overdue, notified: 0, disabled: true, ...verdict }
  }

  let notified = 0
  if (decision.due.length > 0) {
    const text = unfinishedNudgeText(decision.due, nowMs)
    // Email accepted but the in-app row missing last hour? Then this run delivers the inbox copy only (emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, CURSOR_KEY, (cursorRow?.value as string | undefined) ?? '', decision.due.map((r) => r.importId))
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'medium',
      title: text.title,
      body: text.body,
      payload: { importIds: decision.due.map((r) => r.importId), stopped: text.stopped, superseded: text.superseded },
      restrictChannels: occ.restrictChannels,
    })
    await occ.record(res)
    // notifyAdmins swallows a failed admin_notifications insert; don't stamp the
    // batches as nudged when nobody was told.
    assertAdminNoticeDelivered(res, 'doc201_unfinished_import')
    notified = decision.due.length
  }

  // Also persists pruning when nothing was due.
  if (decision.cursorChanged) {
    // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
    await advanceCursorAndClearMarker(sb, CURSOR_KEY, formatUnfinishedNudgeCursor(decision.nextCursor), MARKER_KEY)
  }

  return { unfinished: decision.unfinished, overdue, notified, ...verdict }
})
