// lib/dashboard/anomalies/rules/biometrics-staleness.ts
//
// Biometrics-tagged sites whose scans have STOPPED.
//
// WHY THIS EXISTS — it is the biometrics half of the attendance-coverage pair.
// `never-filed-attendance` (PR #876) deliberately scopes itself to
// `timekeeping_mode = 'phone_soundoff'` and says so in its own header: sites on
// 'biometrics' take attendance from the scan pipeline, that rollout has not
// formally started, and "never filed a sound-off" is not a meaningful statement
// about a site that was never meant to file one. It then names the rule that
// should cover them — "tagged biometrics, scans have stopped". This is it.
//
// SILENT BY DESIGN FOR NEVER-SCANNED SITES. 63 of the 64 active biometrics
// sites have never produced a single scan, because biometrics is RETAINED but
// PRE-ROLLOUT. Flagging them would be 63 rows of noise about work nobody has
// scheduled — the same false-red wall the sound-off rules avoid by scoping to
// participating sites. A site enters this rule's universe the moment its first
// scan lands, and never leaves. Nothing here should be "fixed" by flipping a
// site to phone_soundoff to silence it (see the retag note below).
//
// THRESHOLDS TRACK THE IMPORT CADENCE, NOT THE DEVICE. Scans reach the DB only
// when an admin uploads the vendor CSV for a payroll period, so a perfectly
// healthy site's newest scan is routinely ~15 days old just before its next
// upload. THRESHOLDS.biometricScanStaleDays (21) is one period plus upload
// grace; biometricScanDarkDays (45) is two cutoffs missed.
//
// Sites with zero active guards are dropped — a shell record with no roster
// correctly produces no scans and would nag forever (same carve-out as
// never-filed-attendance).
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS, type Severity } from '../thresholds'
import { phtDateOf, diffDaysPHT, formatDatePHT } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectInChunks } from '@/lib/supabase/chunked-in'

const KEY = 'biometrics-staleness'
const LABEL = 'Biometrics sites whose scans have stopped'
const DRILL = '/dashboard/admin/anomalies/biometrics-staleness'
// 'deployment', matching silentRule / neverFiledAttendanceRule: this is an
// attendance-COVERAGE fact (which sites have no attendance source right now),
// not manhour math. Tagging it 'manhour' would split one worklist across two
// audiences — a deployment manager watching coverage would see the sound-off
// half and not the biometrics half of the same question.
const CLASSIFICATION = 'deployment' as const

/** One row of `v_biometric_site_freshness` (migration 20260818210000). */
export type BiometricSiteFreshness = {
  detachment_id: string
  detachment_name: string | null
  /** Newest scan ever recorded for the site, ISO timestamptz. null = never scanned. */
  last_scanned_at: string | null
  first_scanned_at: string | null
  /** Newest period_end across non-failed import batches (YYYY-MM-DD). */
  last_period_end: string | null
  last_uploaded_at: string | null
  batch_count: number
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * Pure helper: turn freshness rows + rosters into ranked items.
 *
 * Severity encodes elapsed silence, because that is what decides urgency:
 *   danger — ≥ biometricScanDarkDays. Two cutoffs' worth of attendance for this
 *            site does not exist anywhere; nothing downstream (manhour audit,
 *            Crosscheck, DTR) can be computed for its guards.
 *   warn   — ≥ biometricScanStaleDays. One period's upload is overdue; still
 *            recoverable by importing the CSV that is sitting somewhere.
 *
 * The subText carries WHICH failure it is, which decides who fixes it:
 *   - imports still arriving past the last scan → the device or the guard
 *     enrolment died; the CSV is being uploaded and is empty at the tail.
 *   - no import covering anything after the last scan → nobody has uploaded.
 */
export function classifyBiometricStaleness(
  sites: BiometricSiteFreshness[],
  activeGuards: Map<string, number>,
  today: string,
): AnomalyItem[] {
  const daysDark = new Map<string, number>()
  const items = sites.flatMap((s): AnomalyItem[] => {
    // Never scanned — pre-rollout, deliberately silent. Not a gap yet.
    if (!s.last_scanned_at) return []

    const guards = activeGuards.get(s.detachment_id) ?? 0
    if (guards === 0) return []

    const lastScanDate = phtDateOf(s.last_scanned_at)
    const days = diffDaysPHT(lastScanDate, today)
    if (days < THRESHOLDS.biometricScanStaleDays) return []
    daysDark.set(s.detachment_id, days)

    // An import whose period extends past the last scan means data IS arriving
    // and simply contains no scans at the tail — a device/enrolment failure,
    // not a missing upload.
    const importsPastLastScan = !!s.last_period_end && s.last_period_end > lastScanDate
    const cause = importsPastLastScan
      ? `imports cover through ${formatDatePHT(s.last_period_end!)} with no scans — device or enrolment likely down`
      : s.last_uploaded_at
        ? `no import since ${formatDatePHT(phtDateOf(s.last_uploaded_at))}`
        : 'no import on record'

    return [{
      id: s.detachment_id,
      name: s.detachment_name ?? 'Detachment',
      subText: `No scans since ${formatDatePHT(lastScanDate)} · ${plural(days, 'day')} dark · ${plural(guards, 'active guard')} · ${cause}`,
      href: `/dashboard/admin/clients/detachments/${s.detachment_id}?tab=dar`,
      mapHref: `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${s.detachment_id}`,
      severity: (days >= THRESHOLDS.biometricScanDarkDays ? 'danger' : 'warn') satisfies Severity,
    }]
  })

  // Worst first: dark above merely stale, then longest silence, then the
  // biggest roster, then name so the order is stable across renders.
  const rank = (s: Severity) => (s === 'danger' ? 0 : 1)
  return items.sort((a, b) => {
    const bySeverity = rank(a.severity) - rank(b.severity)
    if (bySeverity !== 0) return bySeverity
    const byDays = (daysDark.get(b.id) ?? 0) - (daysDark.get(a.id) ?? 0)
    if (byDays !== 0) return byDays
    const bySize = (activeGuards.get(b.id) ?? 0) - (activeGuards.get(a.id) ?? 0)
    if (bySize !== 0) return bySize
    return a.name.localeCompare(b.name)
  })
}

function unavailable(): AnomalyResult {
  return {
    key: KEY, label: LABEL, classification: CLASSIFICATION,
    count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true,
  }
}

function empty(): AnomalyResult {
  return {
    key: KEY, label: LABEL, classification: CLASSIFICATION,
    count: 0, severity: 'ok', items: [], drillHref: DRILL,
  }
}

export const biometricsStalenessRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    // 1. Active biometrics sites that have EVER scanned. The view is already
    //    scoped to timekeeping_mode='biometrics'; `last_scanned_at not null`
    //    is the pre-rollout carve-out, applied server-side so never-scanned
    //    sites never even cross the wire.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('v_biometric_site_freshness')
      .select('detachment_id, detachment_name, last_scanned_at, first_scanned_at, last_period_end, last_uploaded_at, batch_count')
      .in('status', ['operational', 'single_post'])
      .not('last_scanned_at', 'is', null)

    if (error) return unavailable()

    const sites: BiometricSiteFreshness[] = data ?? []
    if (sites.length === 0) return empty()

    // 2. Active-workforce roster per site. Chunked: admin-wide, not SA-scoped.
    let rows: { detachment_id: string }[]
    try {
      rows = await selectInChunks<{ detachment_id: string }>(
        sites.map((s) => s.detachment_id),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any)
          .from('employees')
          .select('detachment_id')
          .in('detachment_id', chunk)
          .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
      )
    } catch {
      return unavailable()
    }

    const activeGuards = new Map<string, number>()
    for (const r of rows) {
      activeGuards.set(r.detachment_id, (activeGuards.get(r.detachment_id) ?? 0) + 1)
    }

    const items = classifyBiometricStaleness(sites, activeGuards, today)
    const count = items.length
    if (count === 0) return empty()

    const guards = items.reduce((n, i) => n + (activeGuards.get(i.id) ?? 0), 0)

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: items.some((i) => i.severity === 'danger') ? 'danger' : 'warn',
      items,
      drillHref: DRILL,
      subtitle: `${plural(guards, 'guard')} with no attendance source — scans stopped, and these sites file no sound-offs`,
    }
  },
}
