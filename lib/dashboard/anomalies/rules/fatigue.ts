import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  streakDaysLabel,
  streakStartCaveat,
  type StreakStartEvidence,
} from '@/lib/deviations/streak-label'

/** The streak-start verdicts this card acts on — see isFatigued() below. */
const ACTIONABLE_EVIDENCE: StreakStartEvidence[] = ['rested', 'filing_gap']

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/**
 * Pure helper — returns true when a guard is currently on a fatiguing streak.
 *
 * Three conditions, all required:
 *  - the streak reaches THRESHOLDS.fatigueDays;
 *  - it is "current" — the guard worked at or after recentCutoff (yesterday),
 *    so stale high-streak guards who have since rested are excluded;
 *  - it is BOUNDED — the day before it started is an observed rest day.
 *
 * The bounded test is the same defect PR1.5 fixed for the Statistics metric
 * (migration 20260817170000). v_dtr_consecutive_streaks builds its islands out
 * of dtr_entries rows, so a streak also "starts" wherever the DTR data merely
 * begins — a detachment onboarding, a guard transferring in, a filing gap.
 * Counting those asserts a violation the data cannot support: on 2026-08-17
 * this rule flagged 21 guards of whom 18 were left-censored, and 14 of the 18
 * were the whole SLT1 roster showing one identical 18-day "streak" that is
 * purely an artifact of that detachment's DTR start date.
 *
 * `evidence` comes straight from the RPC (see duty_streak_start_evidence()).
 * The card acts on the two verdicts that mean something:
 *
 *  - `rested`     proven — an observed rest day precedes the run.
 *  - `filing_gap` the site was filing that day and nothing was filed for this
 *                 guard. Not proof of rest, and the run may be LONGER than we
 *                 can see, so this belongs on the alarm (labelled).
 *  - `unknown`    the day predates the site's filing start — no system was
 *                 there to record anything. Excluded; this is the SLT1 case.
 *
 * Bounding alone (migration 20260818090000) was too blunt: it swept away the
 * 14 SLT1 guards correctly, but also hid four real ones — including
 * Pufoti, Difoce S. at 30 consecutive days, dropped over a single blank day
 * at a site that had been filing for two weeks by then. Splitting "no system
 * yet" from "somebody missed a filing" is what 20260818140000 added.
 */
export function isFatigued(
  streak: number,
  latestWorkDate: string,
  _today: string,
  recentCutoff: string,
  evidence: StreakStartEvidence | null | undefined,
): boolean {
  return streak >= THRESHOLDS.fatigueDays
    && latestWorkDate >= recentCutoff
    && (evidence === 'rested' || evidence === 'filing_gap')
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

export const fatigueRule: AnomalyRule = {
  key: 'guard-fatigue',
  label: 'Guard fatigue',
  classification: 'deployment',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    const recentCutoff = addDaysPHT(today, -1)

    // Current-duty-streak read via the is_active_user()-gated definer RPC
    // (v_dtr_duty_streak_current is REVOKE'd from authenticated). p_min_streak /
    // p_since / p_evidence_in apply all three isFatigued() conditions
    // server-side, so nothing unknowable crosses the wire.
    // 🚨 SERVICE KEY (same pattern as rules/awol-batch-behind.ts). This rule is
    // deliberately org-wide — it passes no p_detachment_ids — which is exactly
    // what made the old `authenticated` grant a hole: any plain guard could POST
    // the same call and read every guard's streak. service_role-only since
    // 20260907150000; the gate is the admin dashboard that renders the card.
    const { data: rows, error } = await (createAdminClient() as any)
      .rpc('get_current_duty_streaks', {
        p_min_streak: THRESHOLDS.fatigueDays,
        p_since: recentCutoff,
        p_evidence_in: ACTIONABLE_EVIDENCE,
      })

    if (error) {
      return {
        key: 'guard-fatigue',
        label: 'Guard fatigue',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/anomalies/guard-fatigue',
        unavailable: true,
      }
    }

    const fatigued = (rows ?? []) as {
      guard_id: string
      detachment_id: string
      latest_work_date: string
      current_duty_streak: number
      shift: string | null
      streak_bounded: boolean
      streak_start_evidence: StreakStartEvidence | null
    }[]

    if (fatigued.length === 0) {
      return {
        key: 'guard-fatigue',
        label: 'Guard fatigue',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/anomalies/guard-fatigue',
      }
    }

    // Batch-resolve guard names (≤50 per query)
    const guardIds = [...new Set(fatigued.map((r) => r.guard_id).filter(Boolean))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      const { data: guards } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of guards ?? []) guardMap.set(g.id, g.full_name)
    }

    // Batch-resolve detachment names (≤50 per query)
    const detIds = [...new Set(fatigued.map((r) => r.detachment_id).filter(Boolean))]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      const { data: dets } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of dets ?? []) detMap.set(d.id, d.name)
    }

    const items: AnomalyItem[] = fatigued.map((r) => {
      const guardName = guardMap.get(r.guard_id) ?? 'Guard'
      const detName = detMap.get(r.detachment_id) ?? 'Unknown detachment'
      const streak = Number(r.current_duty_streak)
      // "30+ consecutive days · A&F MOA · prior day unfiled" — the caveat is
      // shown, not hidden, so nobody mistakes an incomplete record for a
      // clean one when they act on the row.
      const caveat = streakStartCaveat(r.streak_start_evidence)
      const parts = [streakDaysLabel(streak, r.streak_start_evidence), detName]
      if (caveat) parts.push(caveat)
      return {
        id: r.guard_id,
        name: guardName,
        subText: parts.join(' · '),
        href: '/dashboard/admin/anomalies/guard-fatigue',
        severity: 'warn',
      }
    })

    const count = items.length
    const severity = count > 0 ? 'warn' : 'ok'

    return {
      key: 'guard-fatigue',
      label: 'Guard fatigue',
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/anomalies/guard-fatigue',
    }
  },
}
