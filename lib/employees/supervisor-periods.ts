// lib/employees/supervisor-periods.ts
// Pure helpers over position periods (supervisor_position_history). Client-safe.
// A period runs from started_on up to, not including, ended_on (started_on null = not known, ended_on null = still in it).

import { formatTenure, tenureMonths } from '@/lib/tenure'

/** A supervisor_position_history row, with the site's current name embedded. */
export interface PositionHistoryRow {
  id: number
  employee_id: string
  detachment_id: string | null
  /** The name when the period was opened; shown when the site was deleted. */
  detachment_name: string
  detachments?: { name: string | null } | null
  position: string
  started_on: string | null
  ended_on: string | null
  reason: string | null
  end_reason: string | null
  source: 'app' | 'opening' | 'manual' | 'paper'
  merged_away: boolean
  evidence_order_id: string | null
  created_at: string
  created_by: string | null
  closed_by: string | null
}

/** The site name to show for a period. */
export function periodSiteName(row: Pick<PositionHistoryRow, 'detachment_name' | 'detachments'>): string {
  return row.detachments?.name ?? row.detachment_name
}

/** "Eaglewatch 5y 2m / As supervisor 3y 9m"; a date that is not known shows a dash. */
export function tenureText(joinedOn: string | null | undefined, supervisorSince: string | null | undefined, today: string): string {
  return `Eaglewatch ${formatTenure(joinedOn, today) ?? '—'} / As supervisor ${formatTenure(supervisorSince, today) ?? '—'}`
}

/** "15 days" within the first month, else the tenure wording; null when the date is not known or is after today. */
export function sinceAge(since: string | null, today: string): string | null {
  const months = tenureMonths(since, today)
  if (months === null) return null
  if (months > 0) return formatTenure(since, today)
  const days = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${since}T12:00:00Z`)) / 86_400_000)
  return `${days} ${days === 1 ? 'day' : 'days'}`
}

/** One line of a person's position history: the same position over the same dates, on one or several sites. */
export interface PositionLine<P> {
  position: string
  startedOn: string | null
  endedOn: string | null
  sites: string[]
  /** The rows behind the line, for correcting them. */
  rows: P[]
}

type LineRow = Pick<PositionHistoryRow, 'position' | 'started_on' | 'ended_on' | 'detachment_name' | 'detachments'>

/** One person's periods as lines, current ones first, then newest first. */
export function positionLines<P extends LineRow>(periods: readonly P[]): PositionLine<P>[] {
  const lines = new Map<string, PositionLine<P>>()
  for (const row of periods) {
    const key = JSON.stringify([row.position, row.started_on, row.ended_on])
    let line = lines.get(key)
    if (!line) {
      line = { position: row.position, startedOn: row.started_on, endedOn: row.ended_on, sites: [], rows: [] }
      lines.set(key, line)
    }
    const site = periodSiteName(row)
    if (!line.sites.includes(site)) line.sites.push(site)
    line.rows.push(row)
  }
  return [...lines.values()].sort((a, b) =>
    (b.endedOn ?? '9999').localeCompare(a.endedOn ?? '9999') || (b.startedOn ?? '').localeCompare(a.startedOn ?? ''))
}

/** The dates of the "Guard" line: from joining up to the first day as a supervisor. Null when that day is not known or is not
 *  after the joining date. */
export function guardPeriod(
  periods: readonly Pick<PositionHistoryRow, 'started_on'>[],
  joinedOn: string | null | undefined,
  supervisorSince: string | null | undefined,
): { startedOn: string; endedOn: string } | null {
  if (!joinedOn) return null
  // A period with an unknown start may reach back to the joining date: only "Supervisor since" can say when it began.
  if (!supervisorSince && periods.some((p) => !p.started_on)) return null
  const firsts = [supervisorSince, ...periods.map((p) => p.started_on)].filter((d): d is string => !!d).sort()
  return firsts.length > 0 && joinedOn < firsts[0] ? { startedOn: joinedOn, endedOn: firsts[0] } : null
}

/** One row of correct_position_periods' p_rows. */
export interface PeriodCorrection {
  id: number
  expected: { started_on: string | null; ended_on: string | null }
  started_on: string | null
  ended_on: string | null
}

/** A correction as the screen holds it: with what says which rows are neighbours. */
export type PeriodEdit = PeriodCorrection &
  Pick<PositionHistoryRow, 'employee_id' | 'detachment_id' | 'detachment_name' | 'merged_away'>

/**
 * The rows to send to correct_position_periods. Moving one side of a boundary that two periods share moves the other side
 * too, so a later row that also asks for it would be answered `stale`. Such a row is rewritten to start from the moved date,
 * and left out when nothing else of it changes: `coveredBy[leftOutId]` is the id whose result then stands for it.
 */
export function singleSidedCorrections(edits: readonly PeriodEdit[]): { rows: PeriodCorrection[]; coveredBy: Record<number, number> } {
  const work = edits.map((e) => ({ ...e, expected: { ...e.expected } }))
  const coveredBy: Record<number, number> = {}
  const site = (e: PeriodEdit) => JSON.stringify([e.employee_id, e.detachment_id ?? e.detachment_name])
  for (let i = 0; i < work.length; i++) {
    const a = work[i]
    if (a.id in coveredBy) continue
    for (let j = i + 1; j < work.length; j++) {
      const b = work[j]
      if (b.id in coveredBy || site(a) !== site(b)) continue
      let moved = false
      // a ends where b starts
      const end = a.expected.ended_on
      if (!a.merged_away && end && a.ended_on && a.ended_on !== end && b.expected.started_on === end
        && (b.started_on === end || b.started_on === a.ended_on)) {
        b.expected.started_on = b.started_on = a.ended_on
        moved = true
      }
      // b ends where a starts
      const start = a.expected.started_on
      if (!b.merged_away && start && a.started_on && a.started_on !== start && b.expected.ended_on === start
        && (b.ended_on === start || b.ended_on === a.started_on)) {
        b.expected.ended_on = b.ended_on = a.started_on
        moved = true
      }
      if (moved && b.started_on === b.expected.started_on && b.ended_on === b.expected.ended_on) coveredBy[b.id] = a.id
    }
  }
  return {
    rows: work.filter((e) => !(e.id in coveredBy)).map(({ id, expected, started_on, ended_on }) => ({ id, expected, started_on, ended_on })),
    coveredBy,
  }
}
