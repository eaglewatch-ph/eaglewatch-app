// lib/allowance/tier-draft.ts
//
// Pure, client-safe helpers for the tier schedule editor: the checks on a typed draft, the list of what a
// save changes, and where a saved version stands against today.
import type { TierRow } from './types'

export type TierField = 'threshold' | 'amount' | 'per_guard_addl'
export type TierDraftRow = Record<TierField, string>
export type TierValues = Record<TierField, number>

export const TIER_FIELDS: ReadonlyArray<{ key: TierField; label: string }> = [
  { key: 'threshold', label: 'Guards' },
  { key: 'amount', label: 'Amount' },
  { key: 'per_guard_addl', label: 'Extra per guard' },
]

export interface TierDraftCheck {
  rowErrors: Array<Partial<Record<TierField, string>>>
  dateError?: string
  formError?: string
  /** The values to save; null while anything above is wrong. */
  parsed: TierValues[] | null
}

export function checkTierDraft({ rows, effectiveFrom, currentStart, previousEnd }: {
  rows: TierDraftRow[]
  effectiveFrom: string
  currentStart: string | null
  previousEnd?: string
}): TierDraftCheck {
  const values: TierValues[] = []
  const rowErrors = rows.map((row) => {
    const errors: Partial<Record<TierField, string>> = {}
    const value: TierValues = { threshold: NaN, amount: NaN, per_guard_addl: NaN }
    for (const { key, label } of TIER_FIELDS) {
      // A blank box must not become 0 (Number('') === 0).
      const text = row[key].trim()
      const n = text === '' ? NaN : Number(text)
      // Number() also reads "1e3" and "0x10"; only digits with an optional point are accepted.
      const plain = /^(\d+(\.\d*)?|\.\d+)$/.test(text)
      if (!Number.isFinite(n)) errors[key] = `${label}: enter a number.`
      else if (n < 0) errors[key] = `${label}: cannot be negative.`
      else if (key === 'threshold' && !/^\d+$/.test(text)) {
        errors[key] = plain || !Number.isInteger(n) ? `${label}: use a whole number.` : `${label}: enter a number.`
      } else if (!plain) errors[key] = `${label}: enter a number.`
      // The column keeps every decimal while the screen shows two, and a saved version cannot be edited.
      else if (key !== 'threshold' && !/^\d*(\.\d{0,2}0*)?$/.test(text)) errors[key] = `${label}: use at most two decimal places.`
      else value[key] = n
    }
    values.push(value)
    return errors
  })
  values.forEach((value, i) => {
    if (values.some((other, j) => j !== i && other.threshold === value.threshold)) {
      rowErrors[i].threshold = 'Guards: another tier has the same guard count.'
    }
  })

  const dateError = !effectiveFrom
    ? 'Choose the date the new tiers start.'
    : currentStart && effectiveFrom < currentStart
      ? 'The start date cannot be before the date the current tiers start.'
      : previousEnd && effectiveFrom < previousEnd
        ? 'The start date cannot be before the date the previous tiers ended.'
        : undefined
  const formError = rows.length === 0 ? 'Add at least one tier.' : undefined
  const ok = !dateError && !formError && rowErrors.every((e) => Object.keys(e).length === 0)
  return { rowErrors, dateError, formError, parsed: ok ? values : null }
}

/** A peso amount with its decimals kept (₱600.50); `numeric` columns can arrive as strings. */
export function tierPeso(value: number | string): string {
  const n = Number(value)
  const digits = Number.isInteger(n) ? 0 : 2
  return `₱${n.toLocaleString('en-PH', { minimumFractionDigits: digits, maximumFractionDigits: 2 })}`
}

type Comparable = Pick<TierRow, TierField>

/** One plain line per difference, by guard count. */
export function tierChanges(base: Comparable[], next: Comparable[]): string[] {
  const byThreshold = (rows: Comparable[]) => new Map(rows.map((r) => [Number(r.threshold), r]))
  const before = byThreshold(base)
  const after = byThreshold(next)
  const thresholds = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b)
  return thresholds.flatMap((threshold) => {
    const guards = `${threshold} ${threshold === 1 ? 'guard' : 'guards'}`
    const was = before.get(threshold)
    const now = after.get(threshold)
    if (!was) return [`New: ${guards}, ${tierPeso(now!.amount)}, extra per guard ${tierPeso(now!.per_guard_addl)}`]
    if (!now) return [`Removed: ${guards} (${tierPeso(was.amount)}, extra per guard ${tierPeso(was.per_guard_addl)})`]
    const lines: string[] = []
    if (Number(was.amount) !== Number(now.amount)) lines.push(`${guards}: ${tierPeso(was.amount)} → ${tierPeso(now.amount)}`)
    if (Number(was.per_guard_addl) !== Number(now.per_guard_addl)) {
      lines.push(`${guards}: extra per guard ${tierPeso(was.per_guard_addl)} → ${tierPeso(now.per_guard_addl)}`)
    }
    return lines
  })
}

export type TierVersionState = 'in-use' | 'scheduled' | 'past' | 'never-used'

/** Start date included, end date excluded (both YYYY-MM-DD keys). Replaced on its own start date = never used. */
export function tierVersionState(
  { effective_from, effective_to }: Pick<TierRow, 'effective_from' | 'effective_to'>,
  today: string,
): TierVersionState {
  if (effective_to && effective_to <= effective_from) return 'never-used'
  if (effective_from > today) return 'scheduled'
  if (effective_to && effective_to <= today) return 'past'
  return 'in-use'
}

export interface TierVersionStart {
  version: number
  /** YYYY-MM-DD */
  start: string
}

export interface TierTimeline {
  /** The version in use today: a new version cannot start before it does. null = none is in use. */
  inForce: TierVersionStart | null
  /** The versions set to start after today, earliest first. */
  upcoming: TierVersionStart[]
  /** Only when none is in use: the latest end of a finished version, before which a new one cannot start. */
  previousEnd?: string
}

/** Where the saved versions stand against `today`, from the tier rows (several per version). */
export function tierTimeline(
  rows: Array<Pick<TierRow, 'version' | 'effective_from' | 'effective_to'>>,
  today: string,
): TierTimeline {
  const versions = [...new Map(rows.map((r) => [r.version, r])).values()]
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from))
  const starts = (state: TierVersionState) => versions
    .filter((v) => tierVersionState(v, today) === state)
    .map((v) => ({ version: v.version, start: v.effective_from }))
  const inForce = starts('in-use').at(-1) ?? null
  const previousEnd = inForce ? undefined
    : versions.filter((v) => tierVersionState(v, today) === 'past').map((v) => v.effective_to as string).sort().at(-1)
  return { inForce, upcoming: starts('scheduled'), previousEnd }
}
