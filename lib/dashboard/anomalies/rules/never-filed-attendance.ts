// lib/dashboard/anomalies/rules/never-filed-attendance.ts
//
// Active sound-off sites that are staffed but have NEVER filed attendance.
//
// WHY THIS EXISTS — it is the deliberate blind spot of `silent-detachments`.
// That rule only evaluates *participating* sites (ones appearing in the
// trailing-7d sound-off history); its predecessor helper is @deprecated
// precisely because it "over-fires on non-participating sites". That narrowing
// fixed a real noise problem, but it means a site which has NEVER filed can
// never become silent, and therefore can never be flagged. A site that goes
// dark gets caught; a site that was never lit does not.
//
// The 2026-08-18 audit (docs/ship-reports/2026-08-18-dtr-coverage-gap-audit-review.html)
// found 115 active sites in that hole holding 1,128 active guards — MORE than
// the 870 at every site that does file. This rule closes it.
//
// SCOPE — `timekeeping_mode = 'phone_soundoff'` only. Sites tagged 'biometrics'
// take attendance from the scan pipeline instead, and that rollout has not
// formally started yet, so flagging them would be 46 rows of noise about work
// nobody has scheduled. When biometrics does roll out it wants its own
// staleness rule ("tagged biometrics, scans have stopped"), NOT this one —
// "never filed a sound-off" is not a meaningful statement about a site that
// was never meant to file sound-offs.
//
// Sites with zero active guards are dropped: those are shell records (the
// "(Unguarded)" McDo rows, the Accenture "ADHOC" augmentation placeholders)
// which correctly never file and would nag forever.
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectInChunks } from '@/lib/supabase/chunked-in'

const KEY = 'never-filed-attendance'
const LABEL = 'Sites that have never filed attendance'
const DRILL = '/dashboard/admin/anomalies/never-filed-attendance'
const CLASSIFICATION = 'deployment' as const

export type NeverFiledCandidate = { id: string; name: string | null }
export type NeverFiledRoster = { activeGuards: number; withAccounts: number }

/**
 * Pure helper: turn candidate sites + their roster stats into ranked items.
 *
 * Severity encodes what to DO, not how bad it is:
 *   danger — guards here hold app accounts, so they can file today and don't.
 *            Actionable immediately (chase the site / its supervisor).
 *   warn   — nobody has an account yet; blocked on provisioning first.
 */
export function classifyNeverFiled(
  candidates: NeverFiledCandidate[],
  rosters: Map<string, NeverFiledRoster>,
): AnomalyItem[] {
  const items = candidates.flatMap((c): AnomalyItem[] => {
    const r = rosters.get(c.id)
    if (!r || r.activeGuards === 0) return []

    const guards = `${r.activeGuards} guard${r.activeGuards === 1 ? '' : 's'}`
    const canFile = r.withAccounts > 0
    const detail = canFile
      ? `${guards}, ${r.withAccounts} with app accounts — able to file, never has`
      : `${guards}, no app accounts yet — cannot file`

    return [{
      id: c.id,
      name: c.name ?? 'Detachment',
      subText: `Never filed attendance · ${detail}`,
      href: `/dashboard/admin/clients/detachments/${c.id}?tab=dar`,
      mapHref: `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${c.id}`,
      severity: (canFile ? 'danger' : 'warn') satisfies Severity,
    }]
  })

  // Worst first: actionable-now above blocked-on-provisioning, then by how many
  // guards are invisible, then by name so the order is stable across renders.
  const rank = (s: Severity) => (s === 'danger' ? 0 : 1)
  return items.sort((a, b) => {
    const bySeverity = rank(a.severity) - rank(b.severity)
    if (bySeverity !== 0) return bySeverity
    const bySize = (rosters.get(b.id)?.activeGuards ?? 0) - (rosters.get(a.id)?.activeGuards ?? 0)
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

export const neverFiledAttendanceRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    // 1. Candidate sites: active, sound-off mode, no filing start ever recorded.
    //    dtr_filing_start_date is the fact-of-record added by 20260818140000 —
    //    NULL means no attendance row has ever existed for this site.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: dets, error: detErr } = await (supabase as any)
      .from('detachments')
      .select('id, name')
      .in('status', ['operational', 'single_post'])
      .eq('timekeeping_mode', 'phone_soundoff')
      .is('dtr_filing_start_date', null)

    if (detErr) return unavailable()

    const candidates: NeverFiledCandidate[] = dets ?? []
    if (candidates.length === 0) {
      return { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL }
    }

    // 2. Their active-workforce roster + how much of it can actually reach the
    //    app. Chunked: this set is admin-wide, not SA-scoped (lint:wide-scope).
    let rows: { detachment_id: string; user_id: string | null }[]
    try {
      rows = await selectInChunks<{ detachment_id: string; user_id: string | null }>(
        candidates.map((c) => c.id),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any)
          .from('employees')
          .select('detachment_id, user_id')
          .in('detachment_id', chunk)
          .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
      )
    } catch {
      return unavailable()
    }

    const rosters = new Map<string, NeverFiledRoster>()
    for (const r of rows) {
      const cur = rosters.get(r.detachment_id) ?? { activeGuards: 0, withAccounts: 0 }
      cur.activeGuards += 1
      if (r.user_id) cur.withAccounts += 1
      rosters.set(r.detachment_id, cur)
    }

    const items = classifyNeverFiled(candidates, rosters)
    const count = items.length
    const guards = items.reduce((n, i) => n + (rosters.get(i.id)?.activeGuards ?? 0), 0)

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: items.some((i) => i.severity === 'danger') ? 'danger' : count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle: count > 0
        ? `${guards} guard${guards === 1 ? '' : 's'} invisible to every attendance metric`
        : undefined,
    }
  },
}
