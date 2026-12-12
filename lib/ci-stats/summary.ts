// The templated "Summary for this view" (spec §7, mockup). Pure; drives the MD export.
import { fmtInt, fmtDays, shortDate, plural, NBSP } from './format'
import type { Basis } from './types'
import type { CiStatsForViewerShape } from './viewer-projection'

/**
 * The clause that attaches the window to the basis it is measured on. The opening line
 * said "filed ... between" on EVERY basis, so an incident-basis August report described
 * an August incident that was filed in September as having been FILED in August — and
 * this text has a Copy button, ships in the .md export and is the sentence a client
 * report opens with. Same ruling as the card faces (lib/stats/basis.ts): no surface may
 * state a cohort without naming the date that defines it.
 */
const BASIS_CLAUSE: Record<Basis, string> = {
  incident: 'that happened',
  filed: 'filed',
  resolved: 'resolved',
  emailed: 'emailed to the client',
}

function pct(num: number, den: number): string { return den ? `${Math.round((num / den) * 100)}${NBSP}%` : '—' }

// Projected shape for the same reason as kpiDeltas — and D17b already records
// that the markdown export emits no delivery text, so nothing here reads a
// redacted field.
export function buildSummary(cur: CiStatsForViewerShape, prev: CiStatsForViewerShape | null): string[] {
  const k = cur.kpis
  const sameYear = cur.meta.from.slice(0, 4) === cur.meta.to.slice(0, 4)
  const lines: string[] = []
  let l0 = `${plural(k.total, 'critical incident')} ${BASIS_CLAUSE[cur.meta.basis]} between ${shortDate(cur.meta.from, !sameYear)} and ${shortDate(cur.meta.to)}, from ${plural(k.sas, 'Security Assistant')} at ${plural(k.sites, 'site')}`
  if (prev && prev.kpis.total > 0) {
    const diff = k.total - prev.kpis.total
    const change = Math.round((diff / prev.kpis.total) * 100)
    // Branch on the UNROUNDED diff, not on `change`: 996 vs 1000 is -0.4 %, which
    // rounds to `-0`, and `-0 >= 0` is true in JS — so a real decrease used to print
    // "up 0 %". A rounded-to-zero change also reads oddly as "up/down 0 %", so it
    // gets its own wording.
    l0 += change === 0 ? ', roughly level with the previous period'
      : diff > 0 ? `, up ${change}${NBSP}% on the previous period` : `, down ${Math.abs(change)}${NBSP}% on the previous period`
  }
  lines.push(l0 + '.')
  lines.push(`${fmtInt(k.resolved_any)} resolved (${pct(k.resolved_any, k.total)}), ${fmtInt(k.open)} open. Median time to resolve is ${fmtDays(k.ttr_p50_d)}; the slowest 10% took ${fmtDays(k.ttr_p90_d, 0)}. ${fmtInt(k.within_target)} of ${fmtInt(k.resolved_n)} met the ${cur.meta.targets.resolve_days}-day target (${pct(k.within_target, k.resolved_n)}).`)
  lines.push(k.open
    ? `The open backlog: median age ${fmtDays(k.median_open_age_d, 0)} since filing, ${plural(k.open_past_30d, 'case')} older than 30 days, the oldest ${fmtDays(k.oldest_open_days, 0)}${k.oldest_open_ref ? ` (${k.oldest_open_ref}${k.oldest_open_site ? `, ${k.oldest_open_site}` : ''})` : ''}.`
    : 'Nothing is open in this view.')
  lines.push(`Police CCTV: ${plural(k.cctv_requested, 'request')} → ${plural(k.cctv_form, 'request form')} on file → ${plural(k.cctv_given, 'recording')} given to police.` + (k.given_no_form ? ` ${plural(k.given_no_form, 'recording')} ${k.given_no_form === 1 ? 'was' : 'were'} handed over with no form on file.` : ''))
  const top = cur.type_totals.slice(0, 3).map((t) => `${t.type} (${fmtInt(t.n)})`).join(', ')
  lines.push(top ? `${top} ${cur.type_totals.length === 1 ? 'leads' : 'lead'}; Red code is ${pct(cur.series_risk.filter((r) => r.risk === 'red').reduce((a, r) => a + r.n, 0), k.total)} of everything filed.` : 'No incident types in this view.')
  lines.push(`Incidents reach the app a median ${k.filing_lag_p50_h == null ? '—' : `${Math.round(k.filing_lag_p50_h)}${NBSP}h`} after they happen; ${fmtInt(k.filed_within_24h)} of ${fmtInt(k.total)} within a day.`)
  return lines
}

export function summaryToMarkdown(cur: CiStatsForViewerShape, prev: CiStatsForViewerShape | null): string {
  const head = `# Critical Incident Statistics — ${shortDate(cur.meta.from)} to ${shortDate(cur.meta.to)}\n\nBasis: ${cur.meta.basis} date · grouped by ${cur.meta.by} · generated ${cur.meta.generated_at}\n\n`
  return head + buildSummary(cur, prev).map((l) => `- ${l}`).join('\n') + '\n'
}
