// lib/sa-payroll/open-duty-shared.ts
//
// DEPENDENCY-FREE on purpose: no `import` statements at all. Client components import this at
// runtime (formatAge, labels, window options, the cell key for badge lookups); anything that
// reaches the scan / ledger-batch / supabase admin must not live here. The client-boundary
// test (Task 6) fails if an import is ever added.

export type OpenDutyKind = 'unpaired_start' | 'orphan_end'

export const OPEN_DUTY_KIND_LABEL: Record<OpenDutyKind, string> = {
  unpaired_start: 'Start with no End within 24h',
  orphan_end: 'End with no Start',
}

export const OPEN_DUTY_WINDOWS = [6, 12, 24] as const
export const DEFAULT_OPEN_DUTY_WINDOW = 12

/** Same shape as saLedgerPairKey (ledger-batch.ts) — duplicated here ONLY because that module is
 *  server-only; a test pins the two together. */
export function cellKeyOf(saId: string, periodStart: string): string {
  return `${saId}|${periodStart}`
}

export function formatAge(ageMs: number): string {
  const mins = Math.max(0, Math.floor(ageMs / 60_000))
  if (mins < 60) return `${mins} min`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const d = Math.floor(hours / 24), h = hours % 24
  return h === 0 ? `${d}d` : `${d}d ${h}h`
}

/** The late-End story: an unpaired Start next to an orphan End (within a week) is usually one duty filed late.
 *  Shared by the table and the CSV so the two can never word it differently. Null when there is no partner. */
export function partnerHintText(r: { kind: OpenDutyKind; at: string; partnerAt: string | null }): string | null {
  if (!r.partnerAt) return null
  const gap = formatAge(Math.abs(Date.parse(r.partnerAt) - Date.parse(r.at)))
  return r.kind === 'unpaired_start'
    ? `Likely its late End, filed ${gap} later`
    : `Likely the late End of the Start ${gap} earlier`
}
