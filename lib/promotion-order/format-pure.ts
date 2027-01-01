// Client-safe pure helpers of the Promotion Order pages: no server-only dependency.

/**
 * Map the `detachment_supervisors.position` enum down to the shorthand
 * used on the printable Promotion Order sheet. When a row has
 * `promotion_order_label` set, that override wins — this is only the
 * fallback.
 */
export function getPromotionOrderPosition(position: string | null): string {
  switch (position) {
    case 'Detachment Commander':            return 'DC'
    case 'Assistant Detachment Commander':  return 'ADC'
    case 'Supervisor':                      return 'SPV'
    case 'Supervisor Reliever':             return 'SIC Reliever'
    case 'Safety Marshal':                  return 'SM'
    case 'CCTV':                            return 'CCTV'
    case 'Security Assistant':              return 'SA'
    default:                                return position ?? '—'
  }
}

/**
 * Display order on the Promotion Order sheet. DC top, then ADC, then
 * shift posts (T1/T2/Retail × DS/NS), then relievers, then the Safety
 * Marshal, then CCTV. Unknown labels sort to the end alphabetically.
 */
const ORDER: string[] = [
  'DC',
  'ADC', 'ADC/T2', 'ADC/Retail',
  'SPV',
  'T1 - DS', 'T1-DS',
  'T2 - DS', 'T2-DS',
  'Retail - DS', 'Retail-DS',
  'T1 - NS', 'T1-NS',
  'T2 - NS', 'T2-NS',
  'Retail - NS', 'Retail-NS',
  'SIC Reliever',
  'SM',
  'CCTV',
  'CCTV Reliever',
]

/**
 * Rows sharing a label (two "Complex", two "Mall") then sort by the roster
 * name — "Last, First", so alphabetical by surname.
 */
export function sortByPromotionOrder<T extends { label: string; name?: string }>(rows: T[]): T[] {
  const rank = (label: string) => {
    const i = ORDER.indexOf(label)
    return i === -1 ? Number.MAX_SAFE_INTEGER : i
  }
  return [...rows].sort((a, b) => {
    const ra = rank(a.label), rb = rank(b.label)
    if (ra !== rb) return ra - rb
    const byLabel = a.label.localeCompare(b.label)
    if (byLabel !== 0) return byLabel
    return (a.name ?? '').localeCompare(b.name ?? '', 'en', { sensitivity: 'base' })
  })
}

/**
 * Format a personnel name for the Promotion Order roster as sortable
 * "Last, First M.". Prefers `full_name`, which employee records already store
 * in that form (with the middle initial the first/last columns lack); falls
 * back to the first/last columns, then flips a natural "First Last"
 * full_name. Empty in → empty out (the caller renders its own "—"
 * placeholder). Signature lines stay natural "First Last" — see
 * `formatSignatoryName` in `lib/movements/format`.
 */
export function formatRosterName(p: {
  first_name?: string | null
  last_name?: string | null
  full_name?: string | null
}): string {
  const full = (p.full_name ?? '').trim().replace(/\s+/g, ' ')
  if (full.includes(',')) return full
  const first = (p.first_name ?? '').trim()
  const last = (p.last_name ?? '').trim()
  if (first && last) return `${last}, ${first}`
  const i = full.lastIndexOf(' ')
  return i === -1 ? full : `${full.slice(i + 1)}, ${full.slice(0, i)}`
}

/**
 * Join one detachment's address parts for the Location line. Detachment
 * records often repeat themselves — `address_1` already carrying the full
 * street + city, `address_2` restating it, `city` restating the tail — so a
 * part already contained in what has been printed is skipped (whitespace-,
 * comma- and case-insensitive), and stray " ," spacing is tidied.
 */
export function formatDetachmentLocation(parts: Array<string | null | undefined>): string {
  const norm = (v: string) => v.toLowerCase().replace(/[\s,]+/g, ' ').trim()
  const kept: string[] = []
  for (const raw of parts) {
    const part = (raw ?? '')
      .replace(/\s+/g, ' ')
      .replace(/\s+,/g, ',')
      .replace(/^[\s,]+|[\s,]+$/g, '')
    if (!part) continue
    if (norm(kept.join(', ')).includes(norm(part))) continue
    kept.push(part)
  }
  return kept.join(', ')
}

/** Render a raw allowance string. Numeric → PHP-formatted; literal text passes through. */
export function formatAllowance(raw: string | null): string {
  if (!raw) return '—'
  // Strip pesos / commas / whitespace before parsing.
  const cleaned = raw.replace(/[₱,\s]/g, '')
  const n = Number(cleaned)
  if (Number.isFinite(n) && cleaned !== '') {
    return new Intl.NumberFormat('en-PH', {
      style: 'currency', currency: 'PHP', minimumFractionDigits: 2,
    }).format(n)
  }
  return raw
}

/** "2026-10-10" → "October 10, 2026". */
export function formatLongDate(d: string): string {
  const date = new Date(`${d}T12:00:00Z`)
  return date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
    timeZone: 'Asia/Manila',
  })
}

/** Compact date for table cells: "2026-06-06" → "Jun 06, 2026". Empty → "—". */
export function formatShortDate(d: string | null): string {
  if (!d || !d.trim()) return '—'
  const date = new Date(`${d}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'short', day: '2-digit',
    timeZone: 'Asia/Manila',
  })
}

/** Earliest / latest year an order date may carry. A date input emits 0002-…, 0020-… while a year is being typed. */
const PROMOTION_ORDER_MIN_YEAR = 2000
const PROMOTION_ORDER_MAX_YEAR = 2100

/** True for a real calendar date "YYYY-MM-DD" whose year is within 2000–2100. Gate for every order-date write / read. */
export function isValidPromotionOrderDate(d: string | null | undefined): d is string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d ?? '')
  if (!m) return false
  const y = Number(m[1])
  if (y < PROMOTION_ORDER_MIN_YEAR || y > PROMOTION_ORDER_MAX_YEAR) return false
  const probe = new Date(`${d}T12:00:00Z`)
  return !Number.isNaN(probe.getTime()) && probe.toISOString().slice(0, 10) === d
}
