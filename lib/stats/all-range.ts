// lib/stats/all-range.ts
// Pure helpers behind the "All" chip on Critical Incident and UIR statistics. "All" is a
// concrete from/to pair (earliest record .. today), never an open range, so the URL, the CSV
// export, the auto grouping and compare keep working unchanged. No Supabase or React imports.
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'

/**
 * The PHT date of the earliest timestamp, or null when there is none or it is after `today`
 * (a from later than `to` is not a range). Unparseable values are ignored, so one bad row
 * cannot blank the chip.
 */
export function earliestPhtDate(stamps: ReadonlyArray<string | null | undefined>, today: string): string | null {
  let min: number | null = null
  for (const s of stamps) {
    if (!s) continue
    const t = Date.parse(s)
    if (Number.isNaN(t)) continue
    if (min === null || t < min) min = t
  }
  if (min === null) return null
  const d = phtDateOf(new Date(min).toISOString())
  return d <= today ? d : null
}

/**
 * True when the window before [from, to] ends before the earliest record, i.e. it can only
 * be empty. Comparing against it would print every figure as a change from zero (an "All"
 * range always lands here), so the callers treat compare as unavailable instead.
 * `earliest` null (unknown) never claims this: the compare behaves as it always did.
 */
export function compareHasNoPriorData(from: string, earliest: string | null | undefined): boolean {
  if (!earliest) return false
  return addDaysPHT(from, -1) < earliest
}

/**
 * The search string handed to a stats action. When compare is on but the previous window
 * ends before the earliest record (an All range always does), the action would run its
 * whole previous-window query for a window that can only be empty, so cmp is dropped from
 * what it receives. The URL and the toggle keep cmp; `earliest` unknown changes nothing.
 */
export function searchForAction(search: string, from: string, earliest: string | null | undefined): string {
  if (!compareHasNoPriorData(from, earliest)) return search
  const sp = new URLSearchParams(search)
  if (!sp.has('cmp')) return search
  sp.delete('cmp')
  return sp.toString()
}

/**
 * The params patch for a period change from the chips. An empty pair resets to the default
 * range (the existing behaviour). Landing exactly on the All range also re-picks the grouping
 * with the page's own auto rule: otherwise the grouping chosen for the previous, shorter range
 * stays, and an All range of months would draw one bar per day.
 *
 * The same goes for any other range when the grouping in force was implicit (`current.by` is
 * what the auto rule picks for `current`'s own range): without it All (months) followed by 7d
 * keeps drawing the week as one monthly bar. A grouping the viewer chose (one that differs
 * from the auto pick) is kept.
 */
export function periodChangePatch<B extends string>(
  from: string, to: string,
  ctx: { allStart?: string | null; today: string; current?: { from: string; to: string; by: B } },
  autoGroupBy: (from: string, to: string) => B,
): { from: string; to: string; by?: B } | Record<string, never> {
  if (!from || !to) return {}
  if (ctx.allStart && from === ctx.allStart && to === ctx.today) return { from, to, by: autoGroupBy(from, to) }
  const cur = ctx.current
  if (cur && cur.by === autoGroupBy(cur.from, cur.to)) return { from, to, by: autoGroupBy(from, to) }
  return { from, to }
}
