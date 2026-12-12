// lib/sa-payroll/period-digest.ts
// Period-close digest: the day after an SA payroll period ends, send admins a
// per-SA summary (worked/OT/idle/day-offs/cover-ups + incomplete duties).
// Mirrors the DDO overdue-digest pattern: pure gate + message builder here,
// one impure runner the cron route calls. Idempotency = an app_settings
// cursor holding the last digested period END DATE (not "today"), with a
// 3-day catch-up window so a cron outage on close day doesn't skip a digest.

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { formatMins } from '@/lib/sa-payroll/format'
import { ledgerToKpis } from '@/lib/sa-payroll/stats'
import { getSaPayrollLedgerSettings } from '@/lib/sa-payroll/settings'
import { loadSaPayrollLedgersForPeriodChecked } from '@/lib/sa-payroll/ledger-batch'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { readSaPeriods, saPeriodEndingWithin, type SaPeriod } from '@/lib/sa-payroll/periods'
import { readSaRoster } from '@/lib/sa-payroll/roster'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { assertAdminNoticeDelivered, heldWithoutChannel } from '@/lib/notifications/notice-delivered'

export const DIGEST_KIND = 'sa_payroll.period_digest'
export const DIGEST_CURSOR_KEY = 'sa_payroll.period_digest.last_period_end'
/** Catch-up window: a period whose end slipped past unprocessed still digests
 *  for this many days before being dropped. */
export const DIGEST_LOOKBACK_DAYS = 3

/** Pure: fire only for a period strictly newer than the cursor. */
export function shouldFirePeriodDigest(period: SaPeriod | null, cursorEndDate: string): boolean {
  if (!period) return false
  return period.end_date > (cursorEndDate || '')
}

/** Pure: is `today` the last day the catch-up window lets this period's digest run? Until then a partial ledger read is
 *  retried by the next daily run (a blip must not ship a digest that quietly leaves an SA out and advances the cursor);
 *  on this day an SA whose read STILL fails is skipped and named instead of blocking the whole digest. The window is the
 *  only persistence the digest tracks (no per-SA failure counter), so "persistently failing" = failed on every run
 *  through the window. */
export function isFinalDigestAttempt(period: SaPeriod, today: string): boolean {
  return today >= addDaysPHT(period.end_date, DIGEST_LOOKBACK_DAYS)
}

export type DigestRow = {
  name: string
  kpis: { workedMins: number; otMins: number; idlePct: number; dayOffCount: number; coverupCount: number; openDutyCount: number }
}

/** Pure: does this SA's period ledger show any real activity? Decides whether
 *  a permanent-out SA still appears in the digest for the period they went
 *  out in (mid-period dismissals keep their partial stats; long-gone SAs stop
 *  appearing as zero rows). idlePct is deliberately NOT a signal. */
export function hasPeriodActivity(k: DigestRow['kpis'] | null): boolean {
  if (!k) return false
  return k.workedMins > 0 || k.otMins > 0 || k.dayOffCount > 0 || k.coverupCount > 0 || k.openDutyCount > 0
}

/** Pure: title + body for the admin notification (in-app + email). */
export function buildPeriodDigestMessage(
  periodCode: string,
  rows: DigestRow[],
  uncheckedNames: string[] = [],
  /** Correction requests waiting for a reviewer (all SAs). null = unknown (the read failed): the line is dropped, never "0". */
  waitingRequests: number | null = null,
): { title: string; body: string } {
  const openTotal = rows.reduce((n, r) => n + r.kpis.openDutyCount, 0)
  const saNoun = `${rows.length} ${rows.length === 1 ? 'SA' : 'SAs'}`
  // Skipped (unreadable) SAs are NOT in the count above, so the title says how many were left out.
  const notChecked = uncheckedNames.length > 0 ? ` (${uncheckedNames.length} not checked)` : ''
  const title = openTotal > 0
    ? `SA payroll period ${periodCode} closed — ${saNoun}, ${openTotal} incomplete ${openTotal === 1 ? 'duty' : 'duties'}${notChecked}`
    : `SA payroll period ${periodCode} closed — ${saNoun}${notChecked}`
  const lines = rows.map((r) => {
    const base = `${r.name} — worked ${formatMins(r.kpis.workedMins)}, OT ${formatMins(r.kpis.otMins)}, idle ${r.kpis.idlePct}%, day-offs ${r.kpis.dayOffCount}, cover-ups ${r.kpis.coverupCount}`
    return r.kpis.openDutyCount > 0
      ? `${base} — ⚠ ${r.kpis.openDutyCount} open ${r.kpis.openDutyCount === 1 ? 'duty' : 'duties'} (0h, blocks submission)`
      : base
  })
  // Recipient text only (admins' in-app + email): names are never logged.
  const unchecked = uncheckedNames.length > 0
    ? `\n\nCouldn't check: ${uncheckedNames.join(', ')} — their payroll data could not be read after repeated tries, so they are NOT in this summary. Open their SA payroll stats to review.`
    : ''
  const waiting = waitingRequests !== null && waitingRequests > 0
    ? `\n\n${waitingRequests} correction ${waitingRequests === 1 ? 'request' : 'requests'} waiting`
    : ''
  const body = `Period ${periodCode} ended. Per-SA summary:\n${lines.join('\n')}${unchecked}${waiting}\n\nOpen the SA payroll stats page for the full roll-up.`
  return { title, body }
}

export type PeriodDigestOutcome = {
  fired: boolean
  periodCode: string | null
  saCount: number
  /** SAs left out of a sent digest because their ledger read kept failing (named in the digest body). */
  uncheckedCount: number
  /** Reserved withCronHealth keys: a digest that went out without some SAs is amber (non-paging) on Cron Health. */
  degraded?: true
  degraded_detail?: string
  skippedReason: 'no_ended_period' | 'cursor_current' | 'registry_disabled' | 'empty_roster' | 'cadence_held' | null
}

/** Impure runner the cron calls. Service-role client.
 *
 *  A failed periods, roster, cursor, registry or ledger-source read (or a settings fallback) THROWS (strict twins): an unreadable input is not 'no ended period' / 'empty roster' /
 *  'never digested' / 'switched off',
 *  so withCronHealth records the run failed. The cursor is untouched on a throw, so the next daily run retries inside
 *  DIGEST_LOOKBACK_DAYS.
 *
 *  Exception (FU-8b): when only SOME SAs' ledger reads are incomplete and this is the FINAL day of the window
 *  (`isFinalDigestAttempt`), those SAs are skipped and named in the digest ("Couldn't check: …") and the run is stamped
 *  degraded, instead of the whole digest lapsing unsent. Every SA incomplete, or a settings fallback, still throws. */
export async function runSaPayrollPeriodDigest(sb: SupabaseClient): Promise<PeriodDigestOutcome> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = sb as any
  const today = todayPHT()

  const periodsRead = await readSaPeriods(sb)
  if (!periodsRead.ok) throw new Error('SA periods read failed')
  const ended = saPeriodEndingWithin(periodsRead.periods, today, DIGEST_LOOKBACK_DAYS)
  if (!ended) return { fired: false, periodCode: null, saCount: 0, uncheckedCount: 0, skippedReason: 'no_ended_period' }

  // An unreadable cursor is not "never digested": firing anyway could send the same period's digest twice.
  const { data: cursorRow, error: cursorErr, status: cursorStatus } = await s.from('app_settings')
    .select('value').eq('key', DIGEST_CURSOR_KEY).maybeSingle()
  if (readFailed({ error: cursorErr, status: cursorStatus })) throw new Error('digest cursor read failed')
  if (!shouldFirePeriodDigest(ended, cursorRow?.value ?? '')) {
    return { fired: false, periodCode: ended.period_code, saCount: 0, uncheckedCount: 0, skippedReason: 'cursor_current' }
  }

  // Registry kill-switch (notifyAdmins also checks; checking here keeps the
  // cursor untouched while disabled so re-enabling within the window still fires).
  // A failed read is not "disabled": that would be a quiet skip, so throw and let the next daily run retry.
  const { data: reg, error: regErr, status: regStatus } = await s.from('notification_registry')
    .select('enabled').eq('source', 'admin').eq('key', DIGEST_KIND).maybeSingle()
  if (readFailed({ error: regErr, status: regStatus })) throw new Error('notification registry read failed')
  if (reg?.enabled !== true) {
    return { fired: false, periodCode: ended.period_code, saCount: 0, uncheckedCount: 0, skippedReason: 'registry_disabled' }
  }

  const rosterRead = await readSaRoster(sb, { includePermanentOut: true })
  if (!rosterRead.ok) throw new Error('SA roster read failed')
  const roster = rosterRead.roster
  if (roster.length === 0) {
    return { fired: false, periodCode: ended.period_code, saCount: 0, uncheckedCount: 0, skippedReason: 'empty_roster' }
  }

  const settings = await getSaPayrollLedgerSettings(sb)
  const { ledgers, incompleteSaIds, settingsFallback } = await loadSaPayrollLedgersForPeriodChecked(sb, {
    saIds: roster.map((r) => r.id),
    periodStart: ended.start_date,
    periodEnd: ended.end_date,
    settings,
  })
  // A failed source read leaves an SA with too few rows, so the digest would say 'worked 0h' (or understate), send it and
  // advance the cursor — never retried. Same for default settings (regular/OT/idle thresholds). Throw before anything is sent.
  // The one exception: on the final day of the window, SAs that are STILL unreadable are skipped and named (not summarised
  // as 0h). Settings fallback taints every SA and "nobody readable" has nothing to digest, so those always throw.
  if (settingsFallback) throw new Error('SA ledger read incomplete')
  const incomplete = new Set(incompleteSaIds)
  if (incomplete.size > 0 && (!isFinalDigestAttempt(ended, today) || roster.every((r) => incomplete.has(r.id)))) {
    throw new Error('SA ledger read incomplete')
  }
  const uncheckedNames = roster.filter((r) => incomplete.has(r.id)).map((r) => r.full_name)
  const rows: DigestRow[] = roster
    .filter((r) => !incomplete.has(r.id))
    .map((r) => {
      const summary = ledgers.get(r.id)
      const k = summary ? ledgerToKpis(summary) : null
      return { r, k }
    })
    // Permanent-out SAs appear only if they actually worked in this period.
    .filter(({ r, k }) => !r.permanentOut || hasPeriodActivity(k))
    .map(({ r, k }) => ({
      name: r.full_name,
      kpis: {
        workedMins: k?.workedMins ?? 0, otMins: k?.otMins ?? 0, idlePct: k?.idlePct ?? 0,
        dayOffCount: k?.dayOffCount ?? 0, coverupCount: k?.coverupCount ?? 0,
        openDutyCount: k?.openDutyCount ?? 0,
      },
    }))

  // Optional line: a failed read DROPS it (and is logged with a constant message), it never blocks the once-per-period digest and never prints "0".
  const pendingRead = await loadPendingRequests(sb)
  if (!pendingRead.ok) console.error('[sa-payroll] period digest: waiting-requests read failed')
  const waitingRequests = pendingRead.ok ? pendingRead.items.length : null
  const { title, body } = buildPeriodDigestMessage(ended.period_code, rows, uncheckedNames, waitingRequests)
  // Digest cadence dial (owner-tunable, PR4): this digest already fires at
  // most once per payroll period (gated by the end-date cursor above), so
  // 'daily'/'weekly' can't bind meaningfully — the Settings UI only offers
  // 'off' for this kind (cadenceOptions in email-controls-meta.ts: keep the
  // in-app close-out summary, drop the email); the gate still handles any
  // stored value defensively. Reached only on an actual send day (after
  // every skip return above), so a no-send day never touches a claim.
  // 'off'/'held' suppress the EMAIL leg only; the cursor advance below is
  // unaffected either way.
  // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only and claims no cadence slot (nothing to
  // email; emailed-notice.ts, #2235). The occurrence is this period under the cursor value read above; a marker read that fails open
  // only means a possible duplicate email.
  const occ = await beginEmailedOccurrence(s, DIGEST_CURSOR_KEY, cursorRow?.value ?? '', [ended.period_code])
  const gate = occ.inAppOnly ? ({ send: false, reason: 'held' } as const) : await digestCadenceGate('admin', DIGEST_KIND)
  const res = await notifyAdmins({
    allFailed: 'queue',
    type: DIGEST_KIND,
    priority: 'high',
    title,
    body,
    payload: { periodId: ended.id, periodCode: ended.period_code, endDate: ended.end_date, saCount: rows.length, uncheckedCount: uncheckedNames.length },
    restrictChannels: occ.restrictChannels ?? (gate.send ? undefined : ['in_app']),
    // Stable per payroll period (#1995): the daily retry window reuses each recipient's provider key.
    idempotencyBase: `${DIGEST_KIND}:${ended.period_code}`,
  })
  // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
  // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
  await occ.record(res)
  await releaseCadenceWhenNoEmail('admin', DIGEST_KIND, gate, res)
  // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
  assertAdminNoticeDelivered(res, 'sa_payroll_period_digest')
  // A held slot is another run's claim, not a delivery: with no channel left for this run, retain the period (cursor untouched) (#3196).
  if (heldWithoutChannel(res, gate, occ)) return { fired: false, periodCode: ended.period_code, saCount: rows.length, uncheckedCount: uncheckedNames.length, skippedReason: 'cadence_held' }

  // Advance the cursor ONLY after a successful send — a throw above leaves it
  // untouched, so the next daily run retries within the window.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(s, DIGEST_CURSOR_KEY, ended.end_date, emailedMarkerKey(DIGEST_CURSOR_KEY))

  return {
    fired: true, periodCode: ended.period_code, saCount: rows.length, uncheckedCount: uncheckedNames.length,
    ...(uncheckedNames.length > 0
      ? { degraded: true as const, degraded_detail: 'Digest sent without some SAs whose payroll data could not be read' }
      : {}),
    skippedReason: null,
  }
}
