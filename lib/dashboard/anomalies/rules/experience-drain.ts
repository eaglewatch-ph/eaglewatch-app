// lib/dashboard/anomalies/rules/experience-drain.ts
// Fires when trailing-30-day net experience (yrs) falls below the calibrated
// threshold (lib/experience/drain.ts). Reuses the shared experienceWindow (so the
// window matches the ?preset=30d drill exactly) and loadExperienceData (so name/
// detachment/episode loading stays in one parallelized code path). Deep-links to
// the Experience page 30d window.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { experienceDrainSeverity } from '@/lib/experience/drain'
import { loadDrainThresholds } from '@/lib/experience/drain-thresholds'
import { exitReasonLabel } from '@/lib/experience/constants'
import { experienceWindow } from '@/lib/experience/window'
import { loadExperienceData } from '@/lib/experience/load'
import { gainedRows, lostRows, flowKpis } from '@/lib/experience/flow'
import { selectInChunks } from '@/lib/supabase/chunked-in'

const KEY = 'experience-drain'
const LABEL = 'Experience drain'
const DRILL = '/dashboard/admin/human-resources/experience?preset=30d'
const CLASSIFICATION = 'hr' as const

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const experienceDrainRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase, today } = ctx
    // Same 30d window the Experience page + its ?preset=30d drill use (today-29 .. today).
    const win = experienceWindow(today, { preset: '30d' })

    let data
    let resolved
    try {
      ;[data, resolved] = await Promise.all([
        // flow.ts reads factsById strictly by an episode's employee_id, and this rule never reads the whole
        // `facts` list: scope the facts RPC to the episode guards (~2.7 MB -> ~300 KB). Labels are only
        // needed for the rendered items, so skip the guardMeta fetch and read those names below.
        loadExperienceData(supabase as any, { since: win.start, factsScope: 'episode-guards', skipGuardMeta: true }),
        loadDrainThresholds(),
      ])
    } catch {
      return UNAVAILABLE
    }

    // Names are filled in for the rendered items only, after the severity gate (see below).
    const name = () => 'Unknown'
    const code = () => null
    const det = (id: string | null) => (id ? (data.detNames.get(id) ?? '—') : '—')

    // EW scope (matches Experience page default; == 'all' until outside data lands).
    const gained = gainedRows(data.gainedEpisodes, data.factsById, win, 'ew', today, name, code, det)
    const lost = lostRows(data.lostEpisodes, data.factsById, win, 'ew', name, code, det)
    const kpis = flowKpis(gained, lost)
    const severity = experienceDrainSeverity(kpis.netYears, resolved.thresholds)
    if (severity === 'ok') return EMPTY_OK

    // Items: the guards whose exit drove the drain (top by total years lost).
    const top = lost
      .slice()
      .sort((a, b) => b.totalYearsLost - a.totalYearsLost)
      .slice(0, 20)
    const nameById = new Map<string, string>()
    const rows = await selectInChunks<{ id: string; full_name: string }>(
      top.map((r) => r.id),
      (slice) => (supabase as any).from('employees').select('id, full_name').in('id', slice),
    )
    for (const r of rows) nameById.set(r.id, r.full_name)

    const items: AnomalyItem[] = top
      .map((r) => ({
        id: r.id,
        name: nameById.get(r.id) ?? 'Unknown',
        subText: `${exitReasonLabel(r.reason)} · ${r.totalYearsLost.toFixed(1)} yrs lost · ${r.detachment}`,
        href: `/dashboard/admin/human-resources/employees/${r.id}`,
        severity,
      }))

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count: 1,
      severity,
      items,
      drillHref: DRILL,
      subtitle: `Net ${kpis.netYears.toFixed(0)} yrs in last 30 days (${kpis.gainedCount} gained, ${kpis.lostCount} lost; threshold ${resolved.thresholds.warn})`,
    }
  },
}
