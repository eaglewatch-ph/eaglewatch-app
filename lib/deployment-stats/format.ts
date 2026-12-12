// lib/deployment-stats/format.ts
// The ONE number formatter for Deployment Statistics (D8). Client-safe, pure.
//
// Precision and estimation are separate questions:
//   - EXACT values keep the formatting each surface already had — the caller picks
//     the style that matches its surface, so reliever ratios (2.25) and stock
//     averages keep their decimals:
//       'plain'  String(v)                          tiles, the dashboard card
//       'report' integer as is, otherwise 2 decimals  Daily Report cells
//       'locale' toLocaleString, up to N decimals     KPI table, chart tooltips
//   - ESTIMATED values (hasEstimate) show "≈" and ONE decimal with a trailing
//     ".0" dropped: ≈6.8, ≈7, ≈-3.2. Rounded half away from zero on the value's
//     4-decimal form (6.75 -> ≈6.8, never ≈6.7 through float noise); a result
//     that rounds to zero is "≈0", never "≈-0".
// `estimated` (the part) is accepted in the options so call sites can pass a whole
// StatValue; only `hasEstimate` changes the text — presence is a flag, not a sign.

export type StatNumberStyle = 'plain' | 'report' | 'locale'

export type FormatStatOpts = {
  /** The estimated part (informational here; the flag decides the text). */
  estimated?: number
  /** Render as ≈ with one decimal. */
  hasEstimate?: boolean
  /** Exact-value style — see the module header. Default 'plain'. */
  style?: StatNumberStyle
  /** 'locale' only: maximum decimals for exact values. Default 2. */
  maximumFractionDigits?: number
  /** 'locale' only: BCP-47 locale. Default: the runtime's. */
  locale?: string
  /** Text before / after the number, e.g. '₱' / '%'. The ≈ goes before the prefix. */
  prefix?: string
  suffix?: string
  /** What an absent value reads as. Default '—'. */
  nullText?: string
}

/** Round half away from zero to `dp` decimals, immune to float noise (1.005 -> 1.01). */
export function roundHalfUp(value: number, dp: number): number {
  const factor = 10 ** dp
  const scaled = Math.round(Math.abs(value) * 10000) / 10000 * factor
  const rounded = Math.round(scaled + 1e-9) / factor
  return value < 0 && rounded !== 0 ? -rounded : rounded
}

export function formatStatValue(value: number | null | undefined, opts: FormatStatOpts = {}): string {
  const { prefix = '', suffix = '', nullText = '—' } = opts
  if (value === null || value === undefined || Number.isNaN(value)) return nullText

  if (opts.hasEstimate) {
    const r = roundHalfUp(value, 1)
    const body =
      opts.style === 'locale'
        ? r.toLocaleString(opts.locale, { minimumFractionDigits: 0, maximumFractionDigits: 1 })
        : String(r)
    return `≈${prefix}${body}${suffix}`
  }

  let body: string
  switch (opts.style ?? 'plain') {
    case 'report':
      body = Number.isInteger(value) ? String(value) : value.toFixed(2)
      break
    case 'locale':
      body = value.toLocaleString(opts.locale, { maximumFractionDigits: opts.maximumFractionDigits ?? 2 })
      break
    default:
      body = String(value)
  }
  return `${prefix}${body}${suffix}`
}
