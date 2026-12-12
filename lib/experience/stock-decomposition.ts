// lib/experience/stock-decomposition.ts
// Splits the month-to-month movement of "Total experience" into the three
// forces that produce it, from two consecutive get_experience_snapshot()
// readings of the roster.
import { FLAT_YEARS } from './constants'
import { daysToYears } from './experience'

/** The fields this math needs off a `SnapshotFact` (lib/experience/snapshot.ts).
 *  Callers filter out unknown-tenure members first — see the note below. */
export type StockMember = { id: string; days: number }

export type StockDelta = {
  /** Service the guards present at BOTH month-ends added by staying. */
  accrualYears: number
  /** Service carried in by members present at the later month-end only. */
  joinedYears: number
  /** Service carried out by members present at the earlier month-end only.
   *  Positive magnitude — it SUBTRACTS from the total. */
  leftYears: number
  joinedCount: number
  leftCount: number
  stayedCount: number
}

/**
 * `accrualYears + joinedYears − leftYears` equals the change in total
 * experience between the two readings EXACTLY — it is the same sum
 * re-partitioned by membership, not an estimate. That exactness is the whole
 * point: it lets the Experience page show why a rising "Total experience" and
 * a negative "Net change from churn" are both correct, instead of asserting it
 * in prose. (`experienceDelta` below is the identity, and its test asserts it.)
 *
 * Two honest limits, surfaced in the UI rather than hidden:
 *
 * 1. **This is not the Gained/Lost tiles' arithmetic.** Those bucket guards by
 *    hire and exit DATE and count a joiner's prior service only; this buckets
 *    by month-end MEMBERSHIP and counts a joiner's full tenure as of that
 *    month-end. The two track each other closely but are not the same measure,
 *    so they are labelled "Joined"/"Left", not "Gained"/"Lost".
 * 2. **A guard whose tenure merely became KNOWN reads as a joiner.** Callers
 *    drop unknown-tenure members (the convention every "Total experience"
 *    readout uses), so someone acquiring a start date between the two readings
 *    enters the later one as new. That is real movement in the plotted total,
 *    not a bug — but it is membership churn, not a hire.
 */
export function decomposeStockDelta(prev: StockMember[], cur: StockMember[]): StockDelta {
  const prevById = new Map(prev.map(m => [m.id, m.days]))
  let accrualDays = 0
  let joinedDays = 0
  let joinedCount = 0
  let stayedCount = 0
  const seen = new Set<string>()
  for (const m of cur) {
    seen.add(m.id)
    const before = prevById.get(m.id)
    if (before == null) {
      joinedDays += m.days
      joinedCount += 1
    } else {
      // Signed on purpose: a member's reconstructed tenure can fall between
      // readings (a corrected start date), and silently flooring that at zero
      // would break the identity this whole module exists to guarantee.
      accrualDays += m.days - before
      stayedCount += 1
    }
  }
  let leftDays = 0
  let leftCount = 0
  for (const m of prev) {
    if (seen.has(m.id)) continue
    leftDays += m.days
    leftCount += 1
  }
  return {
    accrualYears: daysToYears(accrualDays),
    joinedYears: daysToYears(joinedDays),
    leftYears: daysToYears(leftDays),
    joinedCount, leftCount, stayedCount,
  }
}

/** The movement the three parts add up to — the change in total experience. */
export function experienceDelta(d: StockDelta): number {
  return d.accrualYears + d.joinedYears - d.leftYears
}

/** One decimal — the precision every "yrs" readout in this feature prints at.
 *  Exported so a caller computing `displayStockDelta`'s `target` from two
 *  printed totals rounds them exactly the way this module does. */
export const roundToTenth = (n: number): number => Math.round(n * 10) / 10
const round1 = roundToTenth

/** The three movement figures as they should be PRINTED, guaranteed to add up
 *  to `changeYears` at one decimal place. */
export type DisplayedStockDelta = {
  accrualYears: number
  joinedYears: number
  /** Positive magnitude, same convention as `StockDelta.leftYears`. */
  leftYears: number
  /** `accrualYears + joinedYears − leftYears`, exactly, at one decimal. */
  changeYears: number
}

/**
 * Round the split FOR DISPLAY so the printed rows reconcile.
 *
 * `decomposeStockDelta` is exact, but every surface prints it to one decimal,
 * and independently-rounded parts do not have to sum to an independently-
 * rounded whole. Live example (McDonalds, Aug 2026): the strip printed
 * `640.1 + 12.9 + 0.6 − 7.9`, which comes to 645.7 under a reader's finger
 * while the row below it — and the headline above the chart — said 645.8. Both
 * numbers were right to their own precision, and the identity the strip exists
 * to demonstrate was the casualty.
 *
 * The residual is absorbed into `accrualYears` for two reasons. It is the
 * reconciling term by nature (the standing roster's accrual is what makes a
 * rising total and a negative net-change-from-churn consistent), and it is by
 * far the largest of the three — a ≤0.2-yr adjustment is invisible on ~13 yrs
 * but would be conspicuous on a 0.6-yr "joined" figure. It is also the only
 * signed member, so nudging it can never turn an unsigned magnitude negative.
 *
 * @param target What the parts must add up to on screen. Pass
 *   `round1(curTotal) − round1(prevTotal)` where the surrounding UI prints both
 *   endpoint totals (the reconciliation strip, the CSV's Total column), so the
 *   parts reconcile the endpoints a reader can actually see. Omit where only
 *   the movement is shown (the expand chart's tooltip), and the true delta —
 *   rounded once — is the target instead.
 */
export function displayStockDelta(d: StockDelta, target?: number): DisplayedStockDelta {
  const changeYears = round1(target ?? experienceDelta(d))
  const joinedYears = round1(d.joinedYears)
  const leftYears = round1(d.leftYears)
  return {
    // round1 again only to clear binary-float dust (0.1 + 0.2 …) — every term
    // on the right is already at one decimal, so this shifts nothing.
    accrualYears: round1(changeYears - joinedYears + leftYears),
    joinedYears,
    leftYears,
    changeYears,
  }
}

/**
 * The word an export writes beside an unsigned `accrualYears` magnitude.
 *
 * `accrualYears` is the one SIGNED member of the split (a corrected start date
 * can shrink a staying guard's reconstructed tenure — see the note inside
 * `decomposeStockDelta`), and `lib/csv.ts` neutralizes any `-`-leading cell
 * into TEXT via the shared OWASP predicate, with no numeric carve-out. So a
 * CSV carries the magnitude in one column and this direction in the next,
 * exactly as `TrendCsvRow.netDirection` does for Net. `joinedYears` and
 * `leftYears` need no such treatment: both are sums of tenures as of a
 * month-end, so neither can go negative.
 */
export function accrualDirection(accrualYears: number): 'gain' | 'loss' | 'flat' {
  if (Math.abs(accrualYears) < FLAT_YEARS) return 'flat'
  return accrualYears > 0 ? 'gain' : 'loss'
}
