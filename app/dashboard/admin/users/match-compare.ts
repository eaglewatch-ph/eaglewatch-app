import { digitsOnly, isValidPhPhone, normalizePhPhone } from '@/lib/detachments/phone'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { diffDaysPHT, formatShortDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { formatTenure } from '@/lib/tenure'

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

/** A name as separate fields, with the full name as the fallback when first or last is missing. */
export type NameParts = {
  first_name?: string | null
  middle_name?: string | null
  last_name?: string | null
  suffix?: string | null
  full_name?: string | null
}
/** 'same-first-last' = first and last name match, only the middle name or suffix differs: a note, not a warning. */
export type NameComparison = Comparison | 'same-first-last'

const SUFFIX_WORDS = new Set(['jr', 'sr', 'ii', 'iii', 'iv'])
const sameTokens = (a: string[], b: string[]) => a.join(' ') === b.join(' ')
const without = (a: string[], b: string[]) => a.filter((t) => !b.includes(t))

function splitName(value: string | NameParts | null | undefined) {
  const p: NameParts = typeof value === 'string' ? { full_name: value } : (value ?? {})
  // A suffix typed inside the first or last name box is still a suffix.
  const firstAll = nameTokens(p.first_name)
  const lastAll = nameTokens(p.last_name)
  const first = firstAll.filter((t) => !SUFFIX_WORDS.has(t))
  const last = lastAll.filter((t) => !SUFFIX_WORDS.has(t))
  const middle = nameTokens(p.middle_name)
  const suffix = [...nameTokens(p.suffix), ...firstAll, ...lastAll].filter((t) => SUFFIX_WORDS.has(t)).sort()
  const hasParts = first.length > 0 && last.length > 0
  const all = hasParts ? [...first, ...middle, ...last, ...suffix].sort() : nameTokens(p.full_name || [p.first_name, p.middle_name, p.last_name, p.suffix].filter(Boolean).join(' '))
  return { hasParts, first, middle, last, suffix, all }
}
type SplitName = ReturnType<typeof splitName>

// A second given name may sit in the first-name box on one side and in the middle-name box on the other.
function firstNamesMatch(a: SplitName, b: SplitName): boolean {
  if (sameTokens(a.first, b.first)) return true
  const covers = (long: SplitName, short: SplitName) =>
    without(short.first, long.first).length === 0 && without(long.first, short.first).every((t) => short.middle.includes(t))
  return covers(a, b) || covers(b, a)
}

export function compareNames(typed: string | NameParts | null | undefined, record: string | NameParts | null | undefined): NameComparison {
  const a = splitName(typed)
  const b = splitName(record)
  if (a.all.length === 0 || b.all.length === 0) return 'unknown'
  // The same words in other boxes is not a match: with separate fields on both sides, the surname and given-name rules hold first.
  const fieldsAgree = !(a.hasParts && b.hasParts) || (sameTokens(a.last, b.last) && firstNamesMatch(a, b))
  if (sameTokens(a.all, b.all) && fieldsAgree) return 'same'
  if (a.hasParts && b.hasParts) {
    // A middle INITIAL stands for the whole middle name ("S" = "Santos").
    const initial = (x: string[], y: string[]) => x.length === 1 && x[0].length === 1 && y.join(' ').startsWith(x[0])
    if (!sameTokens(a.last, b.last) || !firstNamesMatch(a, b)) return 'differs'
    const sameMiddle = sameTokens(a.middle, b.middle) || initial(a.middle, b.middle) || initial(b.middle, a.middle)
    return sameMiddle && sameTokens(a.first, b.first) && sameTokens(a.suffix, b.suffix) ? 'same' : 'same-first-last'
  }
  if (!a.hasParts && !b.hasParts) return 'differs'
  // Only one side has separate fields: the other's full name must hold its first and last name, with nothing extra but a middle name, initial or suffix.
  const [parts, full] = a.hasParts ? [a, b.all] : [b, a.all]
  const required = [...parts.first, ...parts.last]
  if (without(required, full).length > 0) return 'differs'
  const extra = without(full, required)
  return extra.every((t) => t.length === 1 || SUFFIX_WORDS.has(t) || parts.middle.includes(t) || parts.suffix.includes(t)) ? 'same-first-last' : 'differs'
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

/** "2y 3m, started Sep 14, 2024" for a Manila `today`; says so when there is no start date or it is still ahead. */
export function tenureText(startDate: string | null | undefined, today: string): string {
  if (!startDate) return 'No start date on record'
  const date = formatShortDatePHT(startDate, { year: true })
  if (startDate > today) return `Starts ${date}`
  const tenure = formatTenure(startDate, today)
  return tenure ? `${tenure}, started ${date}` : `Started ${date}`
}

/** Whether a login was used on the Manila `today` or one of the 6 days before: the amber line beside "Turn off this old login" (#603). */
export function usedInLastWeek(lastSeenAt: string | null | undefined, today: string): boolean {
  return !!lastSeenAt && diffDaysPHT(phtDateOf(lastSeenAt), today) < 7
}

// The sign-up rule behind `needs_admin_link` (_link_profile_to_employee / link_profile_via_guard_code: `v_emp_type in ('sa', 'supervisor')`,
// on the STORED employee_type): these people are never linked automatically.
const NEEDS_ADMIN_TYPES = new Set(['sa', 'supervisor'])

export type LinkReason = 'supervisor_or_sa' | 'has_login' | 'name_differs' | 'code_not_found' | 'has_left'

/** Why this account is waiting for an admin: one reason, the first that applies. `match` undefined = no employee was found. */
export function linkReason(
  match: (NameParts & { employee_type?: string | null; linked_login_count?: number; status?: string | null }) | undefined,
  typed: string | NameParts,
  hasCode: boolean,
): LinkReason | null {
  if (!match) return hasCode ? 'code_not_found' : null
  if (NEEDS_ADMIN_TYPES.has(match.employee_type ?? '')) return 'supervisor_or_sa'
  if ((match.linked_login_count ?? 0) > 0) return 'has_login'
  if (compareNames(typed, match) === 'differs') return 'name_differs'
  return isPermanentOutStatus(match.status) ? 'has_left' : null
}
