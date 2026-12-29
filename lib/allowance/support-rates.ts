// lib/allowance/support-rates.ts
//
// Default allowance rate per SUPPORT role (Safety Marshal / CCTV).
//
// Support roles are not tier-paid — they hold a fixed post, so there is no
// headcount to look up (see SUPPORT_POSITIONS in ./types). Their Standard is a
// flat amount, and in practice most sites pay the same figure. These settings
// supply that house rate so the office doesn't retype it at every detachment;
// a site that negotiated something different still overrides it per detachment
// via `detachment_supervisor_allowance.standard_override`, which always wins.
//
// Stored in `app_settings` (key/value text) — no dedicated table, same pattern
// as the experience-drain thresholds.
import type { Position } from './types'
import { SUPPORT_POSITIONS } from './types'

export const SUPPORT_RATE_KEYS: Record<string, string> = {
  'Safety Marshal': 'allowance.support_rate.safety_marshal',
  'CCTV': 'allowance.support_rate.cctv',
}

/** Resolved house rate per support position. Absent/blank = no default set. */
export type SupportRates = Partial<Record<Position, string>>

/** Pure resolver over raw app_settings rows. Blank/whitespace values are
 *  treated as "not set" so clearing the field in the UI removes the default
 *  rather than making every row read ₱0.00. */
export function resolveSupportRates(rows: { key: string; value: string | null }[]): SupportRates {
  const byKey = new Map(rows.map((r) => [r.key, r.value]))
  const out: SupportRates = {}
  for (const position of SUPPORT_POSITIONS) {
    const raw = byKey.get(SUPPORT_RATE_KEYS[position])
    const trimmed = (raw ?? '').trim()
    if (trimmed !== '') out[position] = trimmed
  }
  return out
}

/** An amount as typed. Blank = null (clears the default). Stripping the odd characters instead turned
 *  "abc" into 0, so anything that is not a plain amount (₱ / PHP, spaces, thousands commas allowed) is refused.
 *  Centavos and nine peso digits at most: past that String() can write an exponent, which this refuses on the next load. */
export function parseSupportRate(raw: string): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  const amount = trimmed.replace(/^(₱|PHP)/i, '').replace(/\s/g, '')
  if (!/^(\d{1,3}(,\d{3})+(\.\d{0,2})?|\d+(\.\d{0,2})?|\.\d{1,2})$/.test(amount)) return { ok: false }
  const n = Number(amount.replace(/,/g, ''))
  return n < 1_000_000_000 ? { ok: true, value: String(n) } : { ok: false }
}
