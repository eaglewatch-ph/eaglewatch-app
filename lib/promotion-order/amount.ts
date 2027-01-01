// The one form of an allowance amount on an order: what is printed, compared, fingerprinted and totalled. Client-safe.
import { formatAllowance } from './format-pure'
import type { CanonicalAmount } from './types'

/** A number (also written with ₱, commas or spaces) gives 2 decimals, other text stays as typed (trimmed), blank gives null. */
export function canonicalAmount(raw: string | number | null | undefined): CanonicalAmount {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw.toFixed(2) : null
  const text = raw.trim()
  if (!text) return null
  const cleaned = text.replace(/[₱,\s]/g, '')
  const n = Number(cleaned)
  return cleaned !== '' && Number.isFinite(n) ? n.toFixed(2) : text
}

/** For the sheet and screens: "₱8,700.00", the literal, or "—". */
export function amountText(a: CanonicalAmount): string {
  return formatAllowance(a)
}

/** The total of the numeric amounts, each printed line once (rows of one line share `printNo`). null when none is a number. */
export function sumAmounts(lines: readonly { printNo: number; amount: CanonicalAmount }[]): CanonicalAmount {
  const byLine = new Map<number, number>()
  for (const l of lines) {
    const n = l.amount === null ? NaN : Number(l.amount)
    if (Number.isFinite(n)) byLine.set(l.printNo, n)
  }
  if (byLine.size === 0) return null
  // In centavos, so long sums stay exact.
  return ([...byLine.values()].reduce((sum, n) => sum + Math.round(n * 100), 0) / 100).toFixed(2)
}
