// lib/detachments/phone.ts
// Pure PH phone-number helpers for detachment contact fields. Mobiles are
// canonicalized to the local 11-digit form (09XXXXXXXXX); landlines are accepted
// but only trimmed — never coerced to mobile shape. No I/O.
//
// Accepted MOBILE inputs (all canonicalize to 09XXXXXXXXX):
//   09171234567 · +639171234567 · 639171234567 · 9171234567
//   …and the same with spaces / dashes / parentheses / dots.
// Landlines (e.g. "(02) 8888-0000", "8888 0000") are valid and returned trimmed.

const MOBILE_NSN_RE = /^9\d{9}$/ // 9XXXXXXXXX — the 10-digit PH mobile NSN

/** Keep digits only. */
export function digitsOnly(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '')
}

/** The 10-digit mobile NSN ('9XXXXXXXXX') for any accepted mobile form, else null. */
export function toMobileNsn(raw: string | null | undefined): string | null {
  const d = digitsOnly(raw)
  let nsn: string | null = null
  if (d.length === 11 && d.startsWith('0')) nsn = d.slice(1)        // 09XXXXXXXXX
  else if (d.length === 12 && d.startsWith('63')) nsn = d.slice(2)  // 639… / +639…
  else if (d.length === 10) nsn = d                                  // 9XXXXXXXXX (bare NSN)
  return nsn && MOBILE_NSN_RE.test(nsn) ? nsn : null
}

/** True for any accepted PH mobile form. */
export function isValidPhMobile(raw: string | null | undefined): boolean {
  return toMobileNsn(raw) !== null
}

/** Mobiles → '09XXXXXXXXX'; everything else → input trimmed (landlines kept as typed). */
export function normalizePhPhone(raw: string | null | undefined): string {
  const nsn = toMobileNsn(raw)
  if (nsn) return '0' + nsn
  return (raw ?? '').trim()
}

/**
 * Permissive contact-number validator. Blank passes (optional; "missing" handled
 * elsewhere), valid mobiles pass, plausible landlines (7–10 national digits) pass.
 * Input that *looks like* a mobile attempt (09-/639-/9-led) but fails mobile
 * validation is rejected — catches truncated/typo'd mobiles without false-rejecting
 * landlines.
 */
export function isValidPhPhone(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return true
  if (isValidPhMobile(trimmed)) return true
  const d = digitsOnly(trimmed)
  const looksMobile = d.startsWith('09') || d.startsWith('639') || (d.length === 10 && d.startsWith('9'))
  if (looksMobile) return false
  return d.length >= 7 && d.length <= 10 // plausible landline (with/without area code)
}
