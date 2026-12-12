import { digitsOnly, isValidPhPhone, normalizePhPhone } from '@/lib/detachments/phone'

// How the details a sign-up typed compare with the possible match's employee record (the "Possible match" panel).
// 'unknown' = one side is blank, so nothing can be said either way (shown as "—", no marker).
export type Comparison = 'same' | 'differs' | 'unknown'
export type CodeComparison = Comparison | 'same-other-case'

// Letters and digits of any script only, lowercased and accent-stripped (the fold the repo uses for names), order-free: "Dela Cruz, Juan" = "juan  DELA-cruz".
function nameTokens(raw: string | null | undefined): string[] {
  return (raw ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
    .sort()
}

export function compareNames(typed: string | null | undefined, record: string | null | undefined): Comparison {
  const a = nameTokens(typed)
  const b = nameTokens(record)
  if (a.length === 0 || b.length === 0) return 'unknown'
  return a.join(' ') === b.join(' ') ? 'same' : 'differs'
}

export function compareCodes(typed: string | null | undefined, record: string | null | undefined): CodeComparison {
  const a = (typed ?? '').trim()
  const b = (record ?? '').trim()
  if (!a || !b) return 'unknown'
  if (a === b) return 'same'
  return a.toLowerCase() === b.toLowerCase() ? 'same-other-case' : 'differs'
}

// Digits only after the shared PH normaliser, so 09171234567, +639171234567 and 0917 123 4567 are the same number.
export function comparePhones(typed: string | null | undefined, record: string | null | undefined): Comparison {
  const a = digitsOnly(normalizePhPhone(typed))
  const b = digitsOnly(normalizePhPhone(record))
  if (!a || !b) return 'unknown'
  return a === b ? 'same' : 'differs'
}

// What a stored contact number may be made of: digits, spaces and + - ( . (the dot is a separator lib/detachments/phone.ts supports).
const PHONE_CHARS = /^[0-9\s+\-().]+$/

/** The two full numbers behind a "differs" phone comparison: what the sign-up typed and what the employee record holds (both trimmed). */
export type ContactUpdate = { typed: string; onFile: string }

/**
 * The contact-number replace the link may offer: non-null only when both numbers are present, the typed one is a plausible PH number
 * (profile-setup accepts any non-blank text, so a junk "1" must not replace a working number; isValidPhPhone strips non-digits, so the stored text
 * itself must be only digits and phone punctuation, never a phrase such as "employee ID 1234567") and comparePhones says they differ.
 * The preview shows it and the link re-derives it on the server, so a client flag alone never replaces a number.
 */
export function contactNumberUpdate(typed: string | null | undefined, onFile: string | null | undefined): ContactUpdate | null {
  if (!PHONE_CHARS.test((typed ?? '').trim()) || !isValidPhPhone(typed) || comparePhones(typed, onFile) !== 'differs') return null
  return { typed: (typed ?? '').trim(), onFile: (onFile ?? '').trim() }
}
