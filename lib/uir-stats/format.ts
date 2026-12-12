import type { UirStatus } from './types'

export const NBSP = ' '

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-PH')
}

export function fmtPct(num: number, den: number): string {
  if (!den) return '—'
  return `${((num / den) * 100).toFixed(1)}${NBSP}%`
}

export function fmtHours(h: number | null | undefined): string {
  if (h === null || h === undefined || Number.isNaN(h)) return '—'
  if (h >= 48) return `${(h / 24).toFixed(1)}${NBSP}d`
  return `${h.toFixed(1)}${NBSP}h`
}

export type DeltaTone = 'good' | 'bad' | 'flat'
export type Delta = { text: string; tone: DeltaTone }

/**
 * `word` is [wordWhenGood, wordWhenBad], keyed on the computed tone — not on the
 * arrow direction (the arrow always follows the raw sign of current - previous).
 * E.g. with goodWhen:'down', a drop in hours is good: ['faster','slower'] -> 'faster'.
 * The default 'more'/'fewer' tuple flips order with goodWhen so it still reads naturally.
 */
export function fmtDelta(
  current: number,
  previous: number | null | undefined,
  opts: { goodWhen: 'up' | 'down'; unit: string; word?: [string, string]; decimals?: number },
): Delta | null {
  if (previous === null || previous === undefined) return null
  const diff = current - previous
  if (Math.abs(diff) < 1e-9) return { text: '— no change', tone: 'flat' }
  const up = diff > 0
  const good = opts.goodWhen === 'up' ? up : !up
  const defaultWord: [string, string] = opts.goodWhen === 'up' ? ['more', 'fewer'] : ['fewer', 'more']
  const [goodWord, badWord] = opts.word ?? defaultWord
  const abs = Math.abs(diff)
  const num = opts.decimals !== undefined ? abs.toFixed(opts.decimals) : (Number.isInteger(abs) ? fmtInt(abs) : abs.toFixed(1))
  const unit = opts.unit ? `${NBSP}${opts.unit}` : ''
  return { text: `${up ? '▲' : '▼'} ${num}${unit} ${good ? goodWord : badWord}`, tone: good ? 'good' : 'bad' }
}

/**
 * Lowercases a label for use mid-sentence WITHOUT destroying the first word.
 *
 * A plain toLowerCase() turned "UIRs per guard-day" into "uirs per guard-day" on
 * the live summary card, and "McDonald's sites with no store record" into
 * "mcdonald's ...". The rule: if the first word carries any capital beyond its
 * first letter it is an acronym or a proper noun, so leave the label alone;
 * otherwise drop just the leading letter. Capitals later in the label are never
 * touched, so "No GPS" becomes "no GPS".
 */
export function sentenceCase(label: string): string {
  const firstWord = label.split(' ', 1)[0] ?? ''
  if (/[A-Z]/.test(firstWord.slice(1))) return label
  return label.charAt(0).toLowerCase() + label.slice(1)
}

/**
 * What one review status is called wherever it is named: the filter bar, a filter
 * chip, a drawer row, a stacked segment's legend entry and its announcement.
 *
 * It lives here rather than beside the StatusStack that used to own it because
 * lib/uir-stats/period-bars.ts names the segments of the status split and cannot
 * import a component — the same reason CI keeps STAGE_LABEL in lib/ci-stats/format.ts.
 */
export const STATUS_LABEL: Record<UirStatus, string> = {
  pending: 'Pending', for_revision: 'For revision', approved: 'Approved', rejected: 'Rejected',
}
