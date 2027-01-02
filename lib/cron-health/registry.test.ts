import { describe, it, expect } from 'vitest'
import { MONITORED_CRONS, processNotificationEmails, sevenDayDeliver, mcdoImportReminder, defineHeartbeatCron, definePgCron, renewalScanSweep, dtrFlagsDrain, dtrFlagsQueueText } from './registry'

describe('defineHeartbeatCron', () => {
  it('derives the exact cron.health.<key>.* names (factory refactor is behavior-identical)', () => {
    // mcdo-import-reminder pre-dates the factory; these literal strings are what
    // #574 shipped and what its app_settings rows already use. Do not change.
    expect(mcdoImportReminder).toMatchObject({
      key: 'mcdo-import-reminder',
      mode: 'heartbeat',
      heartbeatKey: 'cron.health.mcdo-import-reminder.last_cron_at',
      statusKey: 'cron.health.mcdo-import-reminder.last_cron_status',
      errorKey: 'cron.health.mcdo-import-reminder.last_cron_error',
      failCountKey: 'cron.health.mcdo-import-reminder.consecutive_failures',
      lastSuccessKey: 'cron.health.mcdo-import-reminder.last_success_at',
      alertStateKey: 'cron.health.mcdo-import-reminder.alert_state',
      lastAlertAtKey: 'cron.health.mcdo-import-reminder.last_alert_at',
      staleHoursKey: 'cron.health.mcdo-import-reminder.stale_hours',
      failStreakKey: 'cron.health.mcdo-import-reminder.fail_streak',
      enabledKey: 'cron.health.mcdo-import-reminder.enabled',
    })
  })
  it('applies cadence-aware defaults and falls back to the globals', () => {
    const custom = defineHeartbeatCron({ key: 'x', label: 'X', schedule: '* * * * *', defaultStaleHours: 3, defaultFailStreak: 3 })
    expect(custom.defaultStaleHours).toBe(3)
    expect(custom.defaultFailStreak).toBe(3)
    const plain = defineHeartbeatCron({ key: 'y', label: 'Y', schedule: '* * * * *' })
    expect(plain.defaultStaleHours).toBe(30)
    expect(plain.defaultFailStreak).toBe(2)
  })
})

describe('definePgCron', () => {
  it('defaults jobName to the key (jobnames are exact, hyphen/underscore mixed)', () => {
    const j = definePgCron({ key: 'cron_dar_check_deadlines', label: 'D', schedule: '*/15 * * * *' })
    expect(j.mode).toBe('pg_cron')
    expect(j.jobName).toBe('cron_dar_check_deadlines')
    expect(j.enabledKey).toBe('cron.health.cron_dar_check_deadlines.enabled')
  })
})

/** Longest gap, in hours, between two runs of a UTC cron expression (the forms the registry uses), over two years of days. */
function longestGapHours(schedule: string): number {
  const field = (expr: string, min: number, max: number): number[] => {
    const out = new Set<number>()
    for (const part of expr.split(',')) {
      const [range, step = '1'] = part.split('/')
      const [from, to = from] = range === '*' ? [min, max] : range.split('-').map(Number)
      for (let v = Number(from); v <= Number(to); v += Number(step)) out.add(v)
    }
    return [...out].sort((a, b) => a - b)
  }
  const [minute, hour, dom, month, dow] = schedule.trim().split(/\s+/)
  const times = field(hour, 0, 23).flatMap((h) => field(minute, 0, 59).map((m) => h * 60 + m))
  const [doms, months, dows] = [field(dom, 1, 31), field(month, 1, 12), field(dow, 0, 7).map((d) => d % 7)]
  let last: number | null = null
  let longest = 0
  for (let i = 0; i < 731; i++) {
    const day = new Date(Date.UTC(2027, 0, 1 + i))
    const inDom = doms.includes(day.getUTCDate())
    const inDow = dows.includes(day.getUTCDay())
    // cron rule: when both day fields are restricted, either one is enough
    const runs = dom !== '*' && dow !== '*' ? inDom || inDow : inDom && inDow
    if (!runs || !months.includes(day.getUTCMonth() + 1)) continue
    for (const t of times) {
      const at = i * 1440 + t
      if (last !== null) longest = Math.max(longest, at - last)
      last = at
    }
  }
  return longest / 60
}

describe('MONITORED_CRONS', () => {
  it('has unique cron keys', () => {
    const keys = MONITORED_CRONS.map((c) => c.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
  it('has globally unique app_settings key names', () => {
    const all = MONITORED_CRONS.flatMap((c) => [
      c.alertStateKey, c.lastAlertAtKey, c.staleHoursKey, c.failStreakKey, c.enabledKey,
      ...(c.mode === 'heartbeat' ? [c.heartbeatKey, c.statusKey, c.errorKey, c.failCountKey, c.lastSuccessKey, c.durationKey, c.durationBaselineKey] : []),
    ])
    expect(new Set(all).size).toBe(all.length)
  })
  it('every entry carries a non-empty schedule expression', () => {
    for (const c of MONITORED_CRONS) expect(c.schedule).toMatch(/^[\d*,\/\- ]+$/)
  })
  it('covers all 81 scheduled jobs (69 heartbeat + 12 pg_cron)', () => {
    // +1 heartbeat (doc201 hard/soft copy: the daily promise reminder + scan-history sweep).
    // 34 after SA Payroll PR 3 (open-duty nudge); +1 heartbeat for the SA
    // payroll period-close digest (SA Payroll PR 4); +1 heartbeat
    // (cron-health PR2 item 6: weekly digest, self-monitored); +1 heartbeat
    // (AWOL PR7: weekly-batch behind-schedule reminder); +1 heartbeat
    // (IDOF PR3: weekly paper-trail nudge); +1 heartbeat
    // (Post Inspections PR6: hourly automation — missed-round sweep + digest);
    // +1 heartbeat (Management reorg PR2: expired share-token purge);
    // +1 heartbeat (Management reorg PR4: weekly accessibility overdue nudge);
    // +1 heartbeat (Augmentation Reports PR5c Task 5c-1: auto-complete sweep);
    // +1 heartbeat (on-duty guard-code digest: daily blank-code auto-nudge);
    // +1 heartbeat (Guard Experience PR4: daily experience-drain danger watchdog);
    // +1 heartbeat (Guard Experience machinery PR: monthly drain-threshold auto-recalibration);
    // +1 heartbeat (Expiring Files PR3 Task 13: daily 201-import staleness reminder);
    // +1 heartbeat (Guard Experience anniversary-nudge follow-up: monthly loyalty-award
    // milestone nudge — un-actioned last-month backlog escalation);
    // +1 heartbeat (training-assignment-gate follow-up #7: weekly digest of
    // Assignment Orders filed over a training gap);
    // +1 heartbeat for the weekly medical 201 digest (doc201 PR3);
    // +1 pg_cron (Website Leads #825: weekly trash retention purge);
    // +1 pg_cron (Deployment Statistics PR1: nightly stats rollup at 00:45 PHT);
    // +1 heartbeat (CI Email PR4: daily email_delivery_events tiered retention purge);
    // +1 heartbeat (Deployment Statistics defect fix: nightly unmanned-post
    // materialization at 00:15 PHT — the rows used to be written only when
    // somebody loaded Manpower Deviation).
    // +1 heartbeat (SA Payroll queue follow-ups: weekly Monday digest reminding
    // each SA of the payroll periods they still owe a DMC for).
    // ±0 net (materialize-cron Node move: guard-requests-materialize converted
    // pg_cron → heartbeat so the notification fan-out could go through the
    // registry — state RPC unchanged, schedule unchanged at 00:00 PHT).
    // +2 heartbeat (Guard fatigue: a daily admin alert for guards at 14+
    // consecutive duty days, and a weekly Monday per-detachment supervisor
    // digest of the same population plus a 7-13 day watch list).
    // ±0 net (Deployment Statistics PR4: the stats rollup converted
    // pg_cron → heartbeat so empty upstream snapshot sources can surface a
    // `degraded` verdict — compute RPC unchanged, schedule unchanged at
    // 00:45 PHT).
    // +1 heartbeat (Travel Grades PR4: daily route-fill + snapshot);
    // +1 heartbeat (Travel Grades PR4: weekly flagged digest).
    // +1 heartbeat (201 adoption: weekly Monday per-detachment standing-backlog
    // digest — the daily sweep only ever reports NEW crossings, so the 6,012
    // already-expired documents had nothing left that could nudge anyone).
    // +1 heartbeat (Slot linking: daily re-match digest — fires only when an
    // unlinked manpower row that had no confident match becomes a strong
    // one-click link).
    // +1 heartbeat (DMC snapshot-drift sweep: daily re-check of signed charts
    // against live DTR, writing dmc_documents.drift_* — #1001 made the diff
    // checkable on demand, this makes it noticed without anyone looking).
    // +1 heartbeat (Critical Incident Statistics Task 17: 07:00 PHT morning
    // ops digest — open past target, awaiting email, CCTV outstanding —
    // ciOpsDigest, skips when nothing is outstanding).
    // +2 heartbeat (AI grammar PR 2b: overnight batch submit + collect).
    // +1 heartbeat (render follow-ups: renewal-scan-sweep).
    // +1 heartbeat (DAR not-filed morning digest: dar-not-filed-digest).
    // +1 pg_cron (Expired 201 history: nightly month freezer).
    // +1 heartbeat (storage retirement PR C: sound-off selfie retention, 01:30 PHT, strict kill switch).
    // +1 heartbeat (201 import left unfinished: hourly heads-up).
    // +1 heartbeat (IDOF waiting on Accounting: weekly Monday reminder to Accounting).
    // +1 heartbeat (auto-close of stores whose manhours ended: detachment-auto-close).
    // +1 heartbeat (Deployment statistics weekly digest: Monday 08:00 + 12:00 PHT, deployment-stats-weekly-digest).
    // +1 heartbeat (UIR -> McDo form auto-send: the every-minute sender, mcdo-form-send).
    // +1 heartbeat (Beyond 12 Initial reminder: hourly 24 h reminder, beyond-12-initial-overdue).
    // +1 heartbeat (payroll-period auto-close: nightly 01:50 PHT, payroll-period-auto-close).
    // +1 heartbeat (master sheet check: daily 06:00 PHT, master-sheet-check).
    // +1 heartbeat (per-recipient email retry queue: every 15 min, email-retry).
    // +1 pg_cron (DTR flag queue drain: every minute, dtr-flags-drain; #3099/#3114/#2963).
    // +1 heartbeat (signed-DMC overdue reminders: daily 08:30 PHT, dmc-signed-overdue; #3242).
    // +1 heartbeat (discipline-case notice outbox sweep: every 15 min, discipline-notice-sweep; #3416).
    // +3 pg_cron (7th-Day Duty: seven-day-reconcile, seven-day-reconcile-full, seven-day-hourly).
    // +1 heartbeat (7th-Day Duty notice delivery: every 15 min, seven-day-deliver).
    // +1 heartbeat (supervisor daily summary, 06:30 PHT).
    // +1 pg_cron (applicants line: the 23:55 PHT day close, applicants-day-close).
    // +1 heartbeat (photo and video link conversion).
    expect(MONITORED_CRONS).toHaveLength(89)
    expect(MONITORED_CRONS.filter((c) => c.mode === 'heartbeat')).toHaveLength(73)
    expect(MONITORED_CRONS.filter((c) => c.mode === 'pg_cron')).toHaveLength(16)
  })
  it('pg_cron jobNames match the live cron.job names exactly (mixed hyphen/underscore)', () => {
    const names = MONITORED_CRONS.filter((c) => c.mode === 'pg_cron').map((c) => (c as { jobName: string }).jobName).sort()
    expect(names).toEqual([
      'applicants-day-close',
      'borrowed-auto-return',
      'compute_dar_roster_snapshot_nightly',
      'cron-run-details-retention',
      'cron_dar_check_deadlines',
      'demand-daily-snapshot',
      'doc201-freeze-expired-history',
      'dtr-flags-drain',
      'guard-request-access-log-retention',
      'rate_limit_buckets_cleanup',
      'refresh-consecutive-streaks',
      'seven-day-hourly',
      'seven-day-reconcile',
      'seven-day-reconcile-full',
      'snapshot_kpis_daily',
      'website-leads-trash-retention',
    ].sort())
  })
  it('weekly crons carry wide stale windows so they never false-alarm between runs', () => {
    const byKey = new Map(MONITORED_CRONS.map((c) => [c.key, c]))
    expect(byKey.get('manhour-drift-digest')?.defaultStaleHours).toBe(192)
    expect(byKey.get('data-completeness-digest')?.defaultStaleHours).toBe(192)
    expect(byKey.get('guard-request-access-log-retention')?.defaultStaleHours).toBe(192)
    expect(byKey.get('cron-run-details-retention')?.defaultStaleHours).toBe(192)
    expect(byKey.get('website-leads-digest')?.defaultStaleHours).toBe(108)
  })
  // Catches a job reported "stale" between two normal runs (the monthly jobs had the daily 30h limit).
  it('every stale limit is longer than the longest gap between two scheduled runs', () => {
    const tooShort = MONITORED_CRONS
      .filter((c) => !(c.defaultStaleHours > longestGapHours(c.schedule)))
      .map((c) => `${c.key}: ${c.defaultStaleHours}h <= ${longestGapHours(c.schedule)}h (${c.schedule})`)
    expect(tooShort).toEqual([])
  })
  it('every monitored cron carries snooze + last-fired keys in its namespace', () => {
    for (const c of MONITORED_CRONS) {
      expect(c.snoozeUntilKey).toBe(`cron.health.${c.key}.snooze_until`)
      expect(c.lastFiredAtKey).toBe(`cron.health.${c.key}.last_fired_at`)
    }
  })
})

describe('backlog declarations', () => {
  it('the renewal scan sweep, the DTR flag queue drain and the 7th-Day Duty notices declare a backlog (EW #70, #404)', () => {
    expect(renewalScanSweep.backlog).toBe('renewal-scans')
    expect(dtrFlagsDrain.backlog).toBe('dtr-flags-queue')
    expect(MONITORED_CRONS.filter((c) => c.backlog).map((c) => c.key).sort()).toEqual(['dtr-flags-drain', 'renewal-scan-sweep', 'seven-day-deliver'])
  })
  it('the DTR flag queue drain keeps its own wording although it has no run result table (a stuck queue is read through the backlog)', () => {
    expect(dtrFlagsDrain.mode === 'pg_cron' && dtrFlagsDrain.runResult).toBeFalsy()
    expect(dtrFlagsDrain.mode === 'pg_cron' && dtrFlagsDrain.runResultText).toBe(dtrFlagsQueueText)
    expect(dtrFlagsQueueText({ errors: 2, firstSqlstate: 'P0001' })).toBe('2 site-days keep failing the flag recompute (first error code P0001); their flags stay stale')
    expect(dtrFlagsQueueText({ errors: 1, firstSqlstate: null })).toBe('1 site-day keeps failing the flag recompute; its flags stay stale')
    expect(dtrFlagsQueueText({ errors: 0, firstSqlstate: null })).toMatch(/oldest queued flag recompute is more than 2 hours old/)
  })
})

describe('email crons degraded drill links', () => {
  // Catches: the amber run's only link opens status=failed, which can never show given-up emails (status 'suppressed', reason 'given_up'; issue #350).
  it.each([processNotificationEmails, sevenDayDeliver])('$key has a given-up link the email log can show', (cron) => {
    const url = new URL(cron.degradedGivenUpHref!, 'http://x')
    expect(url.pathname).toBe('/dashboard/admin/notifications/email-log')
    expect(Object.fromEntries(url.searchParams)).toEqual({ source: 'personal', status: 'suppressed', reason: 'given_up' })
  })
})
