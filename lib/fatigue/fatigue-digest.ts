// lib/fatigue/fatigue-digest.ts
// Pure message builders for the Guard Fatigue notifications. No I/O.
//
// Bodies are emitted in the shared digest wire format — `— Group —` headers,
// `Name — detail — timing` rows, an optional `…and N more` tail — because both
// renderers already understand it: renderAdminEmailBody/renderSupervisorEmailBody
// turn it into line-by-line HTML, and DigestBody parses it into the structured
// in-app card. Emitting anything else would render as a run-on paragraph.

import { dayBeforeRun, evidenceBelowAdmin, streakDaysLabel, streakStartCaveat } from '@/lib/deviations/streak-label'
import {
  FATIGUE_ALERT_DAYS,
  FATIGUE_WATCH_DAYS,
  splitBands,
  type FatigueRow,
  type FiredAlert,
} from './fatigue-rules'

/** Cap by GUARDS, not lines — group headers must not eat the budget (the bug
 *  buildAdminDigest fixed for documents). Overflow surfaces as a tail line. */
const ADMIN_GUARD_CAP = 100
const SUPERVISOR_GUARD_CAP = 25

/** Compact PHT calendar date, e.g. "Aug 1". Noon-UTC anchor so the calendar day
 *  is stable in any host timezone (invariant #5; the tz guard allows this form). */
export function shortDatePHT(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    day: 'numeric', month: 'short', timeZone: 'UTC',
  })
}

/**
 * `Name — 18 consecutive days · no duty Jul 31 (day off, not filed) — since Aug 1`
 *
 * `withSite` splices the detachment in between, matching the anomaly card's
 * subText order (`18 consecutive days · A&F MOA · no duty Jul 31 (day off, not filed)`). The
 * admin alert needs it because it spans sites; the supervisor digest does not
 * because every row in it belongs to the one detachment being messaged.
 */
export function fatigueLine(r: FatigueRow, withSite = false): string {
  const caveat = streakStartCaveat(r.evidence, dayBeforeRun(r.latestWorkDate, r.streak))
  const detail = [streakDaysLabel(r.streak)]
  if (withSite) detail.push(r.detachmentName || 'Unassigned')
  if (caveat) detail.push(caveat)
  return `${r.guardName} — ${detail.join(' · ')} — since ${shortDatePHT(r.streakStart)}`
}

/**
 * Emit `— header —` + rows for each section, honouring a guard budget.
 *
 * Exactly ONE level of header is emitted. Both renderers (renderBodyLines and
 * DigestBody) style every `— X —` line identically, so a nested second level
 * would read as a sibling of the first and destroy the hierarchy rather than
 * add one — which is why the admin alert carries the site inline on each row
 * instead of grouping by it.
 */
function emitSections(
  sections: Map<string, FatigueRow[]>,
  cap: number,
  withSite: boolean,
): { lines: string[]; shown: number } {
  const lines: string[] = []
  let shown = 0
  for (const [header, rows] of sections) {
    if (shown >= cap) break
    const take = rows.slice(0, cap - shown)
    if (take.length === 0) break
    // Header only written once at least one of its rows fits, so a truncated
    // body never ends on a dangling header with nothing under it.
    lines.push(`— ${header} —`)
    for (const r of take) lines.push(fatigueLine(r, withSite))
    shown += take.length
    if (take.length < rows.length) break
  }
  return { lines, shown }
}

/**
 * The daily admin alert. Null when nothing fired — no "nothing to report" mail.
 *
 * Split into new crossings and continuing streaks: "3 guards just crossed 14
 * days" and "2 guards you were told about last week are still working" are
 * different asks, and flattening them hides the second one.
 */
export function buildAdminFatigueAlert(fired: FiredAlert[]): { title: string; body: string } | null {
  if (fired.length === 0) return null

  const fresh = fired.filter((r) => !r.escalation).sort((a, b) => b.streak - a.streak)
  const ongoing = fired.filter((r) => r.escalation).sort((a, b) => b.streak - a.streak)
  const worst = Math.max(...fired.map((r) => r.streak))

  const n = fired.length
  const title =
    `Guard fatigue — ${n} guard${n === 1 ? '' : 's'} at ${FATIGUE_ALERT_DAYS}+ consecutive duty days` +
    (worst >= FATIGUE_ALERT_DAYS * 2 ? ` (worst ${worst})` : '')

  // New crossings read first — they are the ones nobody has seen yet. Each row
  // carries its own site, so the alert stays one header level deep.
  const sections = new Map<string, FatigueRow[]>()
  if (fresh.length > 0) sections.set(`Newly at ${FATIGUE_ALERT_DAYS}+ days`, fresh)
  if (ongoing.length > 0) sections.set('Still working since the last alert', ongoing)

  const { lines, shown } = emitSections(sections, ADMIN_GUARD_CAP, true)
  const hidden = n - shown
  const body = lines.join('\n') +
    (hidden > 0 ? `\n…and ${hidden} more guard${hidden === 1 ? '' : 's'}` : '')
  return { title, body }
}

/**
 * One weekly digest per detachment that has anyone on a long run.
 *
 * Two bands: those already past the alarm (act now) and the 7-13 day watch list
 * a supervisor can still schedule a rest day for. A supervisor seeing "18 days"
 * and "9 days" in one flat list has no signal about which to fix today.
 *
 * Rows with no detachment are covered by the admin alert only — there is no
 * supervisor to route them to.
 *
 * Supervisors are below the admin tier and the rows come from a service-key read, so the start evidence is reduced to what
 * they may be told (`evidenceBelowAdmin`).
 */
export function buildSupervisorFatigueDigests(
  rows: FatigueRow[],
): Map<string, { title: string; body: string }> {
  const byDet = new Map<string, FatigueRow[]>()
  for (const r of rows) {
    if (!r.detachmentId) continue
    const told = { ...r, evidence: evidenceBelowAdmin(r.evidence) }
    const list = byDet.get(r.detachmentId)
    if (list) list.push(told)
    else byDet.set(r.detachmentId, [told])
  }

  const out = new Map<string, { title: string; body: string }>()
  for (const [detId, group] of byDet) {
    const { urgent, watch } = splitBands(group)
    if (urgent.length === 0 && watch.length === 0) continue

    const total = urgent.length + watch.length
    const title = urgent.length > 0
      ? `${urgent.length} guard${urgent.length === 1 ? '' : 's'} at ${FATIGUE_ALERT_DAYS}+ consecutive days` +
        (watch.length > 0 ? `, ${watch.length} approaching` : '')
      : `${watch.length} guard${watch.length === 1 ? '' : 's'} approaching ${FATIGUE_ALERT_DAYS} consecutive days`

    const sections = new Map<string, FatigueRow[]>()
    if (urgent.length > 0) sections.set(`Needs action (${FATIGUE_ALERT_DAYS}+ days)`, urgent)
    if (watch.length > 0) {
      sections.set(`Watch list (${FATIGUE_WATCH_DAYS}-${FATIGUE_ALERT_DAYS - 1} days)`, watch)
    }

    const { lines, shown } = emitSections(sections, SUPERVISOR_GUARD_CAP, false)
    const hidden = total - shown
    const body = lines.join('\n') +
      (hidden > 0 ? `\n…and ${hidden} more guard${hidden === 1 ? '' : 's'}` : '')
    out.set(detId, { title, body })
  }
  return out
}
