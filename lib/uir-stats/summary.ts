// The templated "Summary for this view" (spec §7). Pure; also drives the MD export.
import { fmtInt, fmtPct, fmtHours, NBSP, sentenceCase } from './format'
import { kpiDeltas } from './deltas'
import { DEFAULT_TARGETS, type UirStatsTargets } from './targets'
import type { UirStatsResult } from './types'

function pct(num: number, den: number): string {
  return den ? `${Math.round((num / den) * 100)}${NBSP}%` : '—'
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function shortDate(iso: string): string {
  // Anchored to noon UTC on a date-only value — the pattern lint:tz sanctions
  // for a date-only render (same calendar day in any zone). No en-* locale's
  // toLocaleDateString reproduces the wanted 'D Mon YYYY' shape exactly:
  // en-PH renders month-first ('May 1, 2026'), and every day-first locale
  // (en-GB/en-AU/en-IN/...) abbreviates September as 'Sept', not 'Sep'. Build
  // it directly off the UTC fields instead of fighting CLDR month names.
  const d = new Date(`${iso}T12:00:00Z`)
  return `${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

export function buildSummary(cur: UirStatsResult, prev: UirStatsResult | null, targets?: UirStatsTargets): string[] {
  const k = cur.kpis
  const lines: string[] = []

  let l0 = `${fmtInt(k.total)} UIRs filed by ${fmtInt(k.guards)} guards at ${fmtInt(k.sites)} sites between ${shortDate(cur.meta.from)} and ${shortDate(cur.meta.to)}`
  if (prev && prev.kpis.total > 0) {
    const change = Math.round(((k.total - prev.kpis.total) / prev.kpis.total) * 100)
    l0 += change >= 0 ? `, up ${change}${NBSP}% on the previous period` : `, down ${Math.abs(change)}${NBSP}% on the previous period`
  }
  lines.push(l0 + '.')

  lines.push(
    `${fmtPct(k.approved, k.decided)} approved, ${fmtPct(k.rejected, k.decided)} rejected, ${fmtPct(k.pending, k.total)} still pending. ` +
    `Median time to a decision is ${fmtHours(k.turnaround_p50_h)}; the slowest 10% wait ${fmtHours(k.turnaround_p90_h)}.`,
  )

  lines.push(
    `${fmtInt(k.pending)} pending, of which ${fmtInt(k.pending_over_7d)} older than a week` +
    (k.pending ? `; the oldest has waited ${Math.round(k.oldest_pending_days)} days.` : '.'),
  )

  const top = cur.type_totals.slice(0, 3).map((t) => `${t.type ?? 'No type'} (${pct(t.n, k.total)})`).join(', ')
  lines.push(top ? `Top incident types: ${top}.` : 'No incident types in this view.')

  const gd = cur.guard_days
  const perGuardDay = gd.days ? (k.total / gd.days).toFixed(2) : '—'
  lines.push(
    `${perGuardDay} UIRs per guard-day; ${pct(gd.ge2, gd.days)} of guard-days met the 2-a-day rule. ` +
    `${pct(k.with_photo, k.total)} carry photos, ${pct(k.red_blue_agency, k.red_blue)} of Red and Blue reports were agency-notified.`,
  )

  // 6. The pipeline line. kpiDeltas is the ONE place every headline KPI is
  // measured against the previous window; this reports its verdict rather than
  // recomputing eight comparisons. It returns [] without a previous window,
  // which is why "comparison is off" is a separate sentence and not a zero.
  const deltas = kpiDeltas(cur, prev, targets ?? DEFAULT_TARGETS)
  if (deltas.length === 0) {
    lines.push('Comparison is off, so nothing above is measured against the previous period. Turn it on to see what moved.')
  } else {
    const better = deltas.filter((d) => d.delta?.tone === 'good').length
    const worse = deltas.filter((d) => d.delta?.tone === 'bad').length
    const short = deltas.filter((d) => d.underTarget)
    lines.push(
      `Against the previous period ${better} of ${deltas.length} headline figures improved and ${worse} slipped` +
      (short.length
        ? `; still short of target on ${short.map((d) => sentenceCase(d.label)).join(', ')}.`
        : ', and every figure with a target behind it is meeting it.'),
    )
  }
  return lines
}

export function summaryToMarkdown(cur: UirStatsResult, prev: UirStatsResult | null, targets?: UirStatsTargets): string {
  const head = `# UIR Statistics — ${shortDate(cur.meta.from)} to ${shortDate(cur.meta.to)}\n\n` +
    `Basis: ${cur.meta.basis} date · grouped by ${cur.meta.by} · generated ${cur.meta.generated_at}\n\n`
  return head + buildSummary(cur, prev, targets).map((l) => `- ${l}`).join('\n') + '\n'
}
