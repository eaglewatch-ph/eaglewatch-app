import type { NotificationSource } from './registry-types'

export type EmailControlDescriptor = {
  /** Plain-English description shown under the row label. */
  description: string
  /** Friendly cron cadence, e.g. "Every Mon & Thu, 8:00 AM PHT" — derived
   *  from `cron` via humanizeCron() at module init (or `scheduleOverride`
   *  when the raw cron would mislead, e.g. a cutoff-day-gated send whose
   *  cron itself just polls every few hours). */
  schedule: string
  /** The vercel.json cron expression this digest's send is driven by (UTC).
   *  Paired with `cronPath` so a vitest drift test can assert vercel.json
   *  still matches — see email-controls-meta-drift.test.ts. Omit for
   *  non-cron-driven kinds. */
  cron?: string
  /** The vercel.json `path` for `cron`, e.g. "/api/cron/website-leads-digest". */
  cronPath?: string
  /** Wins over the humanized `cron` string when the raw cron would mislead
   *  (e.g. ddo.overdue_digest polls every 6h but only SENDS on a
   *  owner-configured cutoff day — "Every 6 hours" would be wrong). */
  scheduleOverride?: string
  /** app_settings key holding an ISO timestamp of the last successful send (only where one exists). */
  lastSentKey?: string
  /** Who receives this email. */
  recipients: string
  /** True for the digest rollups — drives the "Digests" view filter. */
  isDigest?: boolean
  /** When there is no timestamp cursor, explain why "last sent" is absent. */
  cadenceNote?: string
  /** Which digest-cadence overrides are honest for this kind (absent = all
   *  three). Kinds whose events are stamped on discovery with NO accumulation
   *  window can't aggregate held days — a sub-cron cadence would silently
   *  drop content from email — so they only offer 'off'. Filters the
   *  VolumeEditor selector; the enforcement gate still handles any stored
   *  value defensively. */
  cadenceOptions?: ('daily' | 'weekly' | 'off')[]
}

const keyOf = (source: NotificationSource, key: string) => `${source}:${key}`

const DOW_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

function formatClockPHT(h: number, m: number): string {
  const period = h < 12 ? 'AM' : 'PM'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, '0')} ${period}`
}

/** Pure: render a standard 5-field cron expression (vercel.json, always UTC)
 *  as a plain-English PHT cadence string. Only handles the two shapes our
 *  digest crons actually use:
 *    - `m h * * *`         → "Daily, H:MM AM/PM PHT"
 *    - `m h * * d[,d...]`  → "Every Mon & Thu, H:MM AM/PM PHT"
 *  Anything else (step values, month/day-of-month fields, unparsed minute/hour)
 *  falls back to the raw expression rather than rendering something wrong —
 *  the caller can supply `scheduleOverride` for those. Deliberately pure
 *  string/number math on the cron FIELDS (not a Date object), so it can never
 *  trip the lint:tz hydration guard. */
export function humanizeCron(expr: string): string {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return expr
  const [mStr, hStr, dom, mon, dow] = parts
  const m = Number(mStr)
  const h = Number(hStr)
  if (!Number.isInteger(m) || !Number.isInteger(h) || m < 0 || m > 59 || h < 0 || h > 23) return expr
  if (dom !== '*' || mon !== '*') return expr
  if (dow !== '*' && !/^\d(,\d)*$/.test(dow)) return expr

  // UTC → PHT is a fixed +8h; if that pushes past midnight, the PHT calendar
  // day (and therefore the weekday label) is one day later than the UTC one.
  const totalMinUtc = h * 60 + m
  const totalMinPht = totalMinUtc + 8 * 60
  const dayShift = Math.floor(totalMinPht / (24 * 60))
  const minPht = ((totalMinPht % (24 * 60)) + 24 * 60) % (24 * 60)
  const time = formatClockPHT(Math.floor(minPht / 60), minPht % 60)

  if (dow === '*') return `Daily, ${time} PHT`

  const days = dow.split(',').map(Number).filter((d) => d >= 0 && d <= 6)
  if (days.length === 0) return expr
  const names = days.map((d) => DOW_ABBR[(d + dayShift) % 7])
  const joined = names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`
  return `Every ${joined}, ${time} PHT`
}

function scheduleFor(cron: string, override?: string): string {
  return override ?? humanizeCron(cron)
}

// vercel.json cron expressions (UTC) for every digest kind below — the single
// source humanizeCron()/scheduleFor() render from, and what the drift test
// checks against the actual vercel.json entries.
const CRON = {
  leadsDigest: '0 0 * * 1,4',
  manhourDrift: '30 0 * * 1',
  dataCompleteness: '30 1 * * 1',
  ddoAutomation: '0 */6 * * *',
  expiringDocsSweep: '0 0 * * *',
  saPayrollPeriodDigest: '30 21 * * *',
  aoTrainingGapDigest: '30 2 * * 1',
  medicalDocsDigest: '0 22 * * 0',
  guardFatigueAlert: '45 23 * * *',
  guardFatigueDigest: '45 0 * * 1',
  doc201BacklogDigest: '15 0 * * 1',
  ondutyGuardCodeDigest: '30 23 * * *',
  postInspectionsAutomation: '0 * * * *',
  cronHealthDigest: '0 2 * * 1',
} as const

export const EMAIL_CONTROL_META: Record<string, EmailControlDescriptor> = {
  [keyOf('admin', 'website.leads_digest')]: {
    description: 'Rollup of new website inquiries & applications received since the last send.',
    cron: CRON.leadsDigest,
    cronPath: '/api/cron/website-leads-digest',
    schedule: scheduleFor(CRON.leadsDigest),
    lastSentKey: 'website_leads.last_digest_at',
    recipients: 'Inquiry & HR recipient lists',
    isDigest: true,
  },
  [keyOf('admin', 'manhour.idof_hours_drift_digest')]: {
    description: 'Weekly summary of detachments whose IDOF authorized hours drifted from billing.',
    cron: CRON.manhourDrift,
    cronPath: '/api/cron/manhour-drift-digest',
    schedule: scheduleFor(CRON.manhourDrift),
    recipients: 'Manhour admins',
    isDigest: true,
    cadenceNote: 'Only sends when there is drift to report.',
  },
  [keyOf('admin', 'detachment.data_completeness_digest')]: {
    description: 'Weekly summary of detachments missing key profile data (emails, coordinates, contacts).',
    cron: CRON.dataCompleteness,
    cronPath: '/api/cron/data-completeness-digest',
    schedule: scheduleFor(CRON.dataCompleteness),
    recipients: 'Admins',
    isDigest: true,
    cadenceNote: 'Only sends when there are data gaps to report.',
  },
  [keyOf('admin', 'ddo.overdue_digest')]: {
    description: 'Cutoff-day summary of active detachments still missing this month’s Duty Detail Order.',
    cron: CRON.ddoAutomation,
    cronPath: '/api/cron/ddo-automation',
    // The cron itself polls every 6h — only the CUTOFF-DAY check inside it
    // actually sends, so the raw humanized cron ("Every 6 hours") would
    // mislead. scheduleOverride wins over humanizeCron(cron) for this reason.
    scheduleOverride: 'Monthly, on the configured DDO filing cutoff day',
    schedule: 'Monthly, on the configured DDO filing cutoff day',
    recipients: 'Materials & Deployment admins',
    isDigest: true,
    cadenceNote: 'Only sends on the cutoff day, and only when sites are still missing a DDO.',
  },
  [keyOf('admin', 'document.expiry_digest')]: {
    description: 'Agency-wide rollup of employee documents newly expiring or expired.',
    cron: CRON.expiringDocsSweep,
    cronPath: '/api/cron/expiring-documents-sweep',
    schedule: scheduleFor(CRON.expiringDocsSweep),
    recipients: 'Admins',
    isDigest: true,
    cadenceNote: 'Only sends when there are newly expiring/expired documents to report.',
    // 'off' only: the sweep stamps crossings on discovery (reminded_thresholds)
    // with no accumulation window, so a daily/weekly cadence would silently
    // drop held days' crossings from email forever — only Off (skip the email
    // leg entirely) is honest; the native daily cron already equals 'daily'.
    cadenceOptions: ['off'],
  },
  [keyOf('admin', 'guard.fatigue_alert')]: {
    description: 'Guards who have reached 14+ consecutive duty days, grouped by site. Fires on crossing and again every 7 further days the streak continues — not daily.',
    cron: CRON.guardFatigueAlert,
    cronPath: '/api/cron/guard-fatigue-alert',
    schedule: scheduleFor(CRON.guardFatigueAlert),
    recipients: 'Deployment admins',
    isDigest: true,
    cadenceNote: 'Only sends when a guard newly crosses 14 days, or a known streak has run another 7.',
    // 'off' only, for the same reason as document.expiry_digest: the sweep
    // stamps guard_fatigue_alerts on send with no accumulation window, so a
    // held day's crossings are dropped from email forever rather than
    // accumulating. Off (skip the email leg, keep the in-app row) is the only
    // honest sub-cadence; the native daily cron already equals 'daily'.
    cadenceOptions: ['off'],
  },
  [keyOf('supervisor', 'guard.fatigue_digest')]: {
    description: 'Each detachment’s own fatigue list — guards already past 14 consecutive duty days, plus a 7-13 day watch list a rest day can still be scheduled for.',
    cron: CRON.guardFatigueDigest,
    cronPath: '/api/cron/guard-fatigue-digest',
    schedule: scheduleFor(CRON.guardFatigueDigest),
    recipients: 'Supervisors of the affected detachment',
    isDigest: true,
    cadenceNote: 'Only sends to sites that have someone on a long run.',
    // Unlike the admin alert this keeps NO ledger — every Monday restates the
    // current standing position, so a held week loses nothing and the full
    // cadence range is safe to offer.
  },
  [keyOf('supervisor', 'doc201.expired_backlog_digest')]: {
    description: 'Each detachment’s standing 201 backlog — the documents already expired there, split into over-a-year and under-a-year overdue.',
    cron: CRON.doc201BacklogDigest,
    cronPath: '/api/cron/doc201-backlog-digest',
    schedule: scheduleFor(CRON.doc201BacklogDigest),
    recipients: 'Supervisors of the affected detachment',
    isDigest: true,
    cadenceNote: 'Only sends to sites that still have an expired document.',
    // Keeps NO ledger — every Monday restates the current position, so a held
    // week loses nothing and the full cadence range is safe to offer. (The
    // daily document.expiry_digest is the opposite: it stamps on send, which
    // is exactly why the standing backlog needed its own kind.)
  },
  [keyOf('admin', 'document.medical_digest')]: {
    description: 'Weekly rollup of overdue and upcoming APE / Chest PA renewals, the heaviest sites, and the clinic-batch printouts.',
    cron: CRON.medicalDocsDigest,
    cronPath: '/api/cron/medical-docs-digest',
    schedule: scheduleFor(CRON.medicalDocsDigest),
    recipients: 'Medical-classified admins + owner',
    isDigest: true,
    cadenceNote: 'Only sends when there are medical renewals to report.',
    // Unlike document.expiry_digest this digest recomputes world-state every
    // run, so a held week drops nothing — but the cron itself is weekly, so a
    // 'daily' dial would out-pace it and never fire twice anyway.
    cadenceOptions: ['weekly', 'off'],
  },
  [keyOf('supervisor', 'document.clinic_month')]: {
    description: 'Once-a-month per-detachment heads-up naming next month’s guards due for APE / Chest PA, so supervisors can schedule the clinic visit.',
    // Driven by the SAME cron as document.medical_digest (the month-end fan-out
    // is a second job inside that same weekly run) — reuse its cron/cronPath
    // exactly so the drift test below still matches vercel.json.
    cron: CRON.medicalDocsDigest,
    cronPath: '/api/cron/medical-docs-digest',
    schedule: scheduleFor(CRON.medicalDocsDigest),
    recipients: 'Supervisors of the affected detachment',
    isDigest: true,
    cadenceNote: 'Fires once a month, only for detachments with guards due for medical renewal next month.',
    // 'off' only: the fan-out is already monthly, so a daily/weekly dial would
    // never bind (its claim interval is shorter than the gap between sends) and
    // would read as a control that does nothing. Off genuinely suppresses the
    // email leg via digestCadenceGate in lib/doc201/clinic-month-fanout.ts;
    // the in-app notification still reaches supervisors either way.
    cadenceOptions: ['off'],
  },
  [keyOf('supervisor', 'document.expiry_digest')]: {
    description: 'Per-detachment rollup of employee documents newly expiring or expired at your site(s).',
    cron: CRON.expiringDocsSweep,
    cronPath: '/api/cron/expiring-documents-sweep',
    schedule: scheduleFor(CRON.expiringDocsSweep),
    recipients: 'Supervisors of the affected detachment',
    isDigest: true,
    cadenceNote: 'Only sends when your detachment has newly expiring/expired documents.',
    // Same as the admin row: stamp-on-discovery, no accumulation window —
    // sub-cron cadences would silently drop crossings from email; 'off' only.
    cadenceOptions: ['off'],
  },
  [keyOf('admin', 'sa_payroll.period_digest')]: {
    description: 'Per-SA close-out summary (worked/OT/idle/day-offs/cover-ups + incomplete duties) the day after a payroll period ends.',
    cron: CRON.saPayrollPeriodDigest,
    cronPath: '/api/cron/sa-payroll-period-digest',
    // The cron polls daily — the raw humanized cron ("Daily, 5:30 AM PHT")
    // would mislead: the send is gated to the day after a period ends
    // (end-date cursor). scheduleOverride wins over humanizeCron(cron).
    scheduleOverride: 'Day after each payroll period ends, 5:30 AM PHT',
    schedule: 'Day after each payroll period ends, 5:30 AM PHT',
    recipients: 'Admins',
    isDigest: true,
    cadenceNote: 'Only sends the day after an SA payroll period ends (not every day the cron runs).',
    // 'off' only: period-anchored (at most one send per ~15-day period), and
    // the end-date cursor advances whether or not the email leg fired — a
    // held send's period email would be dropped, never re-presented. Daily/
    // weekly can't bind meaningfully on a per-period digest anyway.
    cadenceOptions: ['off'],
  },
  [keyOf('admin', 'movement.ao_training_gap_digest')]: {
    description: 'Weekly rollup of Assignment Orders filed for a guard with an incomplete or overdue enforced-training requirement, grouped by detachment.',
    cron: CRON.aoTrainingGapDigest,
    cronPath: '/api/cron/ao-training-gap-digest',
    schedule: scheduleFor(CRON.aoTrainingGapDigest),
    recipients: 'Admins',
    isDigest: true,
    cadenceNote: 'Only sends when an Assignment Order was filed over a training gap that week.',
  },
  // The four below are rollups by behaviour but were never tagged `isDigest`,
  // so the Settings "Digests" view filtered them out — an admin turning the
  // digests back on one at a time from that view would never see them.
  [keyOf('admin', 'deployment.onduty_missing_guard_code_digest')]: {
    description: 'Daily rollup of guards marked on duty who have no guard code on file.',
    cron: CRON.ondutyGuardCodeDigest,
    cronPath: '/api/cron/onduty-guard-code-digest',
    schedule: scheduleFor(CRON.ondutyGuardCodeDigest),
    recipients: 'Deployment admins & managers',
    isDigest: true,
    cadenceNote: 'Only sends when there are on-duty guards missing a code.',
  },
  [keyOf('admin', 'post_inspections.shift_digest')]: {
    description: 'End-of-shift rollup of post inspection rounds, findings and misses.',
    cron: CRON.postInspectionsAutomation,
    cronPath: '/api/cron/post-inspections-automation',
    // The cron polls hourly; it only SENDS at a detachment's shift end, so the
    // humanized "every hour" would misdescribe what lands in the inbox.
    schedule: scheduleFor(CRON.postInspectionsAutomation, 'At each shift end (checked hourly)'),
    recipients: 'Deployment admins & managers',
    isDigest: true,
    cadenceNote: 'Sends once per detachment shift end, not on a fixed clock.',
  },
  [keyOf('supervisor', 'post_inspections.shift_digest')]: {
    description: 'End-of-shift rollup of your detachment’s inspection rounds and findings.',
    cron: CRON.postInspectionsAutomation,
    cronPath: '/api/cron/post-inspections-automation',
    schedule: scheduleFor(CRON.postInspectionsAutomation, 'At each shift end (checked hourly)'),
    recipients: 'Detachment supervisors',
    isDigest: true,
    cadenceNote: 'Sends once per detachment shift end, not on a fixed clock.',
  },
  [keyOf('admin', 'cron.health_digest')]: {
    description: 'Weekly summary of every monitored background job and its health verdict.',
    cron: CRON.cronHealthDigest,
    cronPath: '/api/cron/cron-health-digest',
    schedule: scheduleFor(CRON.cronHealthDigest),
    recipients: 'Owner & department managers',
    isDigest: true,
  },
}

export function getEmailControlMeta(
  source: NotificationSource, key: string,
): EmailControlDescriptor | undefined {
  return EMAIL_CONTROL_META[keyOf(source, key)]
}

/** Set of "source:key" strings that are digest rollups (for the Digests view filter). */
export const DIGEST_KEYS = new Set(
  Object.entries(EMAIL_CONTROL_META).filter(([, v]) => v.isDigest).map(([k]) => k),
)
