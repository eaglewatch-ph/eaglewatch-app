// Strict-enough email check for McDo store contacts. Rejects whitespace and
// commas (the 3 known malformed seed addresses) and requires a dotted domain.
const EMAIL_RE = /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/

export function isValidEmail(value: string | null | undefined): boolean {
  if (!value) return false
  return EMAIL_RE.test(value.trim())
}

// Expected email domains for McDo org-chart contacts. Store RGMs use the
// franchise domain; OMs/OCs use the corporate domain.
export const RGM_EMAIL_DOMAIN = 'mcd.com.ph'
export const OM_OC_EMAIL_DOMAIN = 'ph.mcd.com'

/** True when `value` is a valid email whose domain (case-insensitive) equals `domain`. */
export function emailHasDomain(value: string | null | undefined, domain: string): boolean {
  if (!isValidEmail(value)) return false
  const v = value!.trim().toLowerCase()
  return v.slice(v.lastIndexOf('@') + 1) === domain.toLowerCase()
}
