// Pure decisions behind the Authorized Manhours tab's disclosures.
import type { IdofEntry } from '@/types/master-lists'

export type FillRateRowLike = { dateIso: string; required: number; actual: number }

/** Current = open-ended, ends today or later, or not started yet. Ended = end_date strictly before `today`.
 *  Order inside each bucket is the caller's (the panel reads newest request first). */
export function splitIdofLines(idofs: readonly IdofEntry[], today: string) {
  const current: IdofEntry[] = []
  const ended: IdofEntry[] = []
  for (const e of idofs) (e.end_date && e.end_date < today ? ended : current).push(e)
  const latestEndedOn = ended.reduce<string | null>((m, e) => (m === null || (e.end_date as string) > m ? (e.end_date as string) : m), null)
  return { current, ended, latestEndedOn }
}

/** Years to offer: those with data, plus the current and the selected year (never strand the user), newest first. */
export function visibleFillRateYears(a: { candidates: number[]; withData: ReadonlySet<number>; current: number; selected: number }): number[] {
  const out = new Set<number>([a.current, a.selected])
  for (const y of a.candidates) if (a.withData.has(y)) out.add(y)
  return [...out].sort((x, y) => y - x)
}

export const isEmptyFillRateYear = (rows: readonly FillRateRowLike[]) =>
  rows.every((r) => r.required === 0 && r.actual === 0)
