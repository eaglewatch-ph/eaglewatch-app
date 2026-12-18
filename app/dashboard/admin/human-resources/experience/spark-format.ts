// app/dashboard/admin/human-resources/experience/spark-format.ts
// Client-safe formatting for the KPI sparklines' hover tooltip + expand
// dialog. Kept in one place so a hovered point's readout always matches the
// tile's own headline number (same rounding, same +/-/0.0 conventions).
import { monthTick } from '@/lib/experience/trend-clip'
import type { SparkKind } from './spark-types'

function fmt(n: number, digits: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** "Aug '26" — same short month label the big trend chart's x-axis uses. */
export function monthLabel(month: string): string {
  return monthTick(month)
}

/** "5,261.4 yrs" — the reconstructed running-total readout shown under the
 *  Net change dialog's per-point value (comma-grouped like the live "Total
 *  experience" tile, since these two numbers are meant to be compared). */
export function formatTotalYears(n: number): string {
  return `${fmt(n, 1)} yrs`
}

/** "+141.1 yrs" / "−96.3 yrs" — a signed movement in the reconciliation strip
 *  and the decomposition tooltip. Same 0.05-yr dead zone as the tiles, so a
 *  rounding-scale figure never renders as a signed "+0.0". */
export function formatSignedYears(n: number): string {
  if (Math.abs(n) < 0.05) return '0.0 yrs'
  return `${n > 0 ? '+' : '−'}${fmt(Math.abs(n), 1)} yrs`
}

/**
 * Axis-tick rendering: the same number with the unit dropped where spelling
 * it out would overflow the expand dialog's 56px y-axis. "5,258.0 yrs" is a
 * fine tooltip readout and a broken axis tick; "5,258" is neither ambiguous
 * (the dialog title names the metric) nor clipped. Big totals lose the
 * decimal too — a 0.1-yr tick step is meaningless at that scale.
 */
export function formatSparkTick(v: number, kind: SparkKind): string {
  if (kind === 'years') return fmt(v, Math.abs(v) >= 100 ? 0 : 1)
  if (kind === 'count') return fmt(v, 0)
  // Signed flow kinds keep their sign and lose the unit: at 12 px "−200.0 yrs"
  // is wider than the 56px axis and the clipped part is the minus sign.
  if (kind === 'net' || kind === 'gainedYears' || kind === 'lostYears') {
    return formatSparkValue(v, kind).replace(/ yrs$/, '')
  }
  return formatSparkValue(v, kind)
}

/** Render one point's value per its tile's convention. Never "+0.0"/"-0.0"
 *  (a signed near-zero reads as a fake trend) — same 0.05-yr threshold as
 *  `signedYears` in ExperienceKpis.tsx. */
export function formatSparkValue(v: number, kind: SparkKind): string {
  switch (kind) {
    case 'net':
      return Math.abs(v) < 0.05 ? '0.0 yrs' : `${v > 0 ? '+' : '−'}${fmt(Math.abs(v), 1)} yrs`
    case 'gainedYears':
      return Math.abs(v) < 0.05 ? '0.0 yrs' : `+${fmt(v, 1)} yrs`
    case 'lostYears':
      // Lost is stored as a magnitude (>=0) — always rendered with the minus
      // sign the "Lost" tile itself uses, never a raw positive number.
      return Math.abs(v) < 0.05 ? '0.0 yrs' : `−${fmt(v, 1)} yrs`
    case 'percent0':
      return `${fmt(v, 0)}%`
    case 'percent1':
      return `${fmt(v, 1)}%`
    case 'years':
      // Unsigned, one decimal, comma-grouped — exactly how the four stock
      // "yrs" tiles print their headline (`fmt(n)` in ExperienceKpis.tsx).
      // No near-zero special case: 0.0 yrs on a stock measure is a real
      // reading ("nobody at risk"), not a sign that would fake a trend.
      return `${fmt(v, 1)} yrs`
    case 'count':
      return fmt(v, 0)
  }
}
