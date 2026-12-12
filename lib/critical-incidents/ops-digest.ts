// lib/critical-incidents/ops-digest.ts
// Pure builders for the 07:00 PHT digest (spec §9). The cron calls ci_stats_now with
// the service role and hands the result here; nothing in this file touches the DB.
import type { CiStatsNow, CiCase } from '@/lib/ci-stats/types'
import { BLOCKER_LABEL } from '@/lib/ci-stats/format'

const STATS = '/dashboard/reports/securityassistant/critical-incident/stats'
const RISK_LETTER: Record<string, string> = { blue: 'B', red: 'R', orange: 'O', green: 'G' }

function caseLine(c: CiCase): string {
  const parts = [c.ref ?? c.id.slice(0, 8), c.site ?? 'no site', c.type ?? '—', RISK_LETTER[c.risk] ?? '?', `crit ${c.criticality ?? '—'}`, `${c.age_days} d`, c.owner_name ?? (c.owner_id ? 'owner' : 'unowned')]
  const b = c.blockers.map((x) => BLOCKER_LABEL[x]).join(', ')
  return parts.join(' · ') + (b ? ` · ${b}` : '')
}

/** Null when all three lists are empty (the cron then reports skipped). */
export function buildOpsDigest(now: CiStatsNow, appUrl: string): { title: string; body: string } | null {
  const target = now.targets.resolve_days
  // c.past_target, NOT c.age_days > target — age_days is rounded (see CiCase).
  const past = now.cases.filter((c) => c.past_target).sort((a, b) => b.age_days - a.age_days)
  const awaiting = now.awaiting
  const cctv = now.cases.filter((c) => c.cctv_state === 'requested' || c.cctv_state === 'form')
  if (past.length === 0 && awaiting.length === 0 && cctv.length === 0) return null
  const lines: string[] = []
  lines.push(`OPEN PAST TARGET (${past.length}) — older than ${target} days`)
  past.forEach((c) => lines.push(caseLine(c)))
  lines.push('')
  lines.push(`AWAITING EMAIL (${awaiting.length}) — resolved, client not yet told`)
  awaiting.forEach((a) => lines.push(`${a.ref ?? a.id.slice(0, 8)} · ${a.site ?? 'no site'} · ${a.type ?? '—'} · ${a.days} d since resolved`))
  lines.push('')
  lines.push(`CCTV OUTSTANDING (${cctv.length}) — requested, not yet given to police`)
  cctv.forEach((c) => lines.push(caseLine(c)))
  lines.push('')
  lines.push(`Open the board: ${appUrl}${STATS}?view=board`)
  return { title: `Critical incidents — ${past.length} past target · ${awaiting.length} awaiting email · ${cctv.length} CCTV outstanding`, body: lines.join('\n') }
}

export type OwnerDigest = { ownerId: string; ownerName: string | null; caseIds: string[]; summary: string; body: string }
/** One digest per owner who has a case past target or a CCTV hand-over outstanding. */
export function buildOwnerDigests(now: CiStatsNow, appUrl: string): OwnerDigest[] {
  const target = now.targets.resolve_days
  const byOwner = new Map<string, { name: string | null; cases: CiCase[] }>()
  for (const c of now.cases) {
    if (!c.owner_id) continue
    if (!(c.past_target || c.cctv_state === 'requested' || c.cctv_state === 'form')) continue
    const e = byOwner.get(c.owner_id) ?? { name: c.owner_name, cases: [] }; e.cases.push(c); byOwner.set(c.owner_id, e)
  }
  return [...byOwner.entries()].map(([ownerId, e]) => {
    const past = e.cases.filter((c) => c.past_target).length, cctv = e.cases.filter((c) => c.cctv_state === 'requested' || c.cctv_state === 'form').length
    const summary = [past ? `${past} case${past === 1 ? '' : 's'} past target` : '', cctv ? `${cctv} CCTV hand-over${cctv === 1 ? '' : 's'} outstanding` : ''].filter(Boolean).join(', ')
    const body = e.cases.sort((a, b) => b.age_days - a.age_days).map((c) => `${caseLine(c)} — ${appUrl}/dashboard/reports/securityassistant/critical-incident/${c.id}`).join('\n')
    return { ownerId, ownerName: e.name, caseIds: e.cases.map((c) => c.id), summary, body }
  })
}
