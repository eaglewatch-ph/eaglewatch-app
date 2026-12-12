// app/api/cron/dar-not-filed-digest/route.ts
//
// Vercel-Cron (daily 02:30 UTC = 10:30 PHT) "DAR not filed" admin digest. Asks
// the dar_not_filed_digest_v2 RPC which detachments have no DAR for YESTERDAY
// (PHT), and fires one in-app admin notification when any site missed it or
// has no active posts to file against. A per-work-date cursor in app_settings
// keeps a re-run the same day silent. Email is gated inside notifyAdmins (the
// kind is in-app first, so an email-off registry row does NOT skip the run).
// Bearer auth, admin-client guard, heartbeat and run-outcome recording live in
// withCronHealth. THROWS (before the cursor upsert, so the next run retries the
// day) on: a registry/cursor read error, an RPC error, a notifyAdmins rejection,
// and an in-app row that was expected but not written (notifyAdmins resolves
// normally when its insert fails, so we check its result). A cursor upsert
// error throws too (the digest may then re-send once; better than a silent gap).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { darNotFiledDigest } from '@/lib/cron-health/registry'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { buildNotFiledDigest, type NotFiledDigestRow } from '@/lib/dar/not-filed-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence } from '@/lib/notifications/emailed-notice'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { assertAdminNoticeDelivered, heldWithoutChannel } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'dar.not_filed_digest'
const CURSOR_KEY = 'dar.not_filed_digest.last_work_date'
/** How many work dates back (ending yesterday) one run may catch up after failed runs. */
const MAX_CATCH_UP_DAYS = 7

export const GET = withCronHealth(darNotFiledDigest, async (sb) => {
  // Owner kill-switch — fails CLOSED: a missing registry row is "off".
  const { data: reg, error: regErr } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (regErr) throw new Error(`notification_registry read failed (code ${regErr.code ?? 'unknown'})`)
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }

  const yesterday = addDaysPHT(todayPHT(), -1)

  const { data: cursorRow, error: cursorErr } = await sb.from('app_settings').select('value').eq('key', CURSOR_KEY).maybeSingle()
  if (cursorErr) throw new Error(`app_settings cursor read failed (code ${cursorErr.code ?? 'unknown'})`)
  let cursor = ((cursorRow?.value as string | undefined) ?? '').trim()
  // Forward-only: a stored work date AT or AFTER this run's yesterday means it is already covered (a later overlapping run, or this run started just
  // before PHT midnight, got there first), so never re-send it or move the cursor back to it.
  const covered = (c: string) => /^\d{4}-\d{2}-\d{2}$/.test(c) && c >= yesterday
  if (covered(cursor)) {
    return { skipped: true, reason: 'already_sent', workDate: yesterday }
  }

  // The cursor row may not exist yet: create it insert-if-absent (never overwriting another run's value) one day before yesterday, then re-read what is
  // stored. From here on the cursor is written ONLY by the forward-only conditional update below, so no run can move it backwards.
  if (!cursorRow) {
    const { error: seedErr } = await sb.from('app_settings').upsert({ key: CURSOR_KEY, value: addDaysPHT(yesterday, -1) }, { onConflict: 'key', ignoreDuplicates: true })
    if (seedErr) throw new Error(`app_settings cursor upsert failed (code ${seedErr.code ?? 'unknown'})`)
    const { data: seeded, error: seededErr } = await sb.from('app_settings').select('value').eq('key', CURSOR_KEY).maybeSingle()
    if (seededErr) throw new Error(`app_settings cursor read failed (code ${seededErr.code ?? 'unknown'})`)
    cursor = ((seeded?.value as string | undefined) ?? '').trim()
    if (covered(cursor)) return { skipped: true, reason: 'already_sent', workDate: yesterday }
  }

  // Forward-only cursor write (#3196): move the stored value from `from` to `to` ONLY while it still holds `from` (one conditional UPDATE), so a slower
  // overlapping run can never move the cursor back over a newer one. false = another run moved it first. The emailed marker is left alone: a work-date
  // cursor never repeats, so a marker of an older cursor generation is ignored (channelsForOccurrence), while a reset here could erase a newer run's
  // marker and make its retry email again.
  const moveCursor = async (from: string, to: string): Promise<boolean> => {
    const { data: moved, error: moveErr } = await sb.from('app_settings').update({ value: to }).eq('key', CURSOR_KEY).eq('value', from).select('key')
    if (moveErr) throw new Error(`app_settings cursor upsert failed (code ${moveErr.code ?? 'unknown'})`)
    return (moved ?? []).length > 0
  }

  // A failed run leaves the cursor on the last delivered date; the next scheduled run works through every outstanding date from there, oldest first
  // (at most MAX_CATCH_UP_DAYS back, ending yesterday) and stops at the first failure. The seeded EMPTY cursor starts one day before yesterday first, so
  // a failure on the very first run is resumed from the cursor instead of being forgotten (no backfill of older dates).
  if (cursor === '') {
    const start = addDaysPHT(yesterday, -1)
    if (!(await moveCursor('', start))) return { skipped: true, reason: 'cursor_moved', workDate: yesterday }
    cursor = start
  }
  const firstDate = /^\d{4}-\d{2}-\d{2}$/.test(cursor) && cursor < yesterday ? addDaysPHT(cursor, 1) : yesterday
  const oldest = addDaysPHT(yesterday, -(MAX_CATCH_UP_DAYS - 1))
  const workDates: string[] = []
  for (let d = firstDate < oldest ? oldest : firstDate; d <= yesterday; d = addDaysPHT(d, 1)) workDates.push(d)

  let last: { fired: boolean; workDate: string; missed: number; cannotFile: number; notYetDue: number } | null = null
  const firedDates: string[] = []
  // The email slot this run itself claimed for an earlier date: a later date of the same run is not "held by another run" and rides on it (one
  // cadence claim per run, every outstanding date still emailed; nothing stalls behind the run's own claim and no date is advanced unsent).
  let ownSlot = false
  const HELD = { send: false, reason: 'held' } as const
  const withFired = () => (firedDates.length > 0 ? { firedDates } : {})
  for (const workDate of workDates) {
    const { data, error } = await sb.rpc('dar_not_filed_digest_v2', { p_work_date: workDate })
    if (error) throw new Error(`dar_not_filed_digest_v2 rpc failed (code ${error.code ?? 'unknown'})`)
    const rows = (data ?? []) as NotFiledDigestRow[]

    const digest = buildNotFiledDigest(rows, workDate)
    if (digest.fire) {
      // Digest cadence dial: 'off'/'held' suppress the EMAIL leg only; the in-app
      // broadcast still fires via restrictChannels (same as the drift digest).
      // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only and claims no cadence slot (nothing to email; emailed-notice.ts, #2235).
      const occ = await beginEmailedOccurrence(sb, CURSOR_KEY, cursor, [workDate])
      const reused = ownSlot && !occ.inAppOnly
      const gate = occ.inAppOnly ? HELD : reused ? ({ send: true } as const) : await digestCadenceGate('admin', KIND)
      const res = await notifyAdmins({
        allFailed: 'queue',
        type: KIND, priority: 'high', title: digest.title, body: digest.body, payload: digest.payload,
        restrictChannels: occ.restrictChannels ?? (gate.send ? undefined : ['in_app']),
        // Stable per work date (#1995): a same-day retry after the released slot reuses each recipient's provider key.
        idempotencyBase: `${KIND}:${workDate}`,
      })
      // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
      // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
      // A slot reused from an earlier date of this run is never released by a later date's failure to email.
      await occ.record(res)
      await releaseCadenceWhenNoEmail('admin', KIND, reused ? HELD : gate, res)
      // notifyAdmins swallows a failed admin_notifications insert; don't advance
      // the cursor (and don't report fired) when the digest was never delivered.
      assertAdminNoticeDelivered(res, 'dar_not_filed_digest')
      // A held slot is another run's claim, not a delivery: with no channel left for this run, skip without advancing the cursor (#3196).
      if (heldWithoutChannel(res, gate, occ)) return { skipped: true, reason: 'cadence_held', workDate, ...withFired() }
      if (gate.send && res.emailSent) ownSlot = true
      firedDates.push(workDate)
    }
    // Advance the cursor on every successful date (fired or nothing to report), forward-only.
    if (!(await moveCursor(cursor, workDate))) return { skipped: true, reason: 'cursor_moved', workDate, ...withFired() }
    cursor = workDate
    last = {
      fired: digest.fire,
      workDate,
      missed: digest.payload.missed.length,
      cannotFile: digest.payload.cannot_file.length,
      notYetDue: digest.payload.not_yet_due.length,
    }
  }

  // Several dates in one run: report every date that fired, not just the last one's outcome (Cron Health shows this record).
  return workDates.length > 1 ? { ...last!, fired: firedDates.length > 0, datesProcessed: workDates.length, ...withFired() } : last!
})
