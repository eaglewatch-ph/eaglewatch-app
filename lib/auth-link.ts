// lib/auth-link.ts
//
// Auth ↔ employee linking via guard_code + name similarity. Replaces
// the email-based auto-link (deleted alongside this file). Pure
// pieces unit-tested; the DB-aware orchestration lives in the
// profile-setup server action.

import { SUFFIX_TOKENS } from '@/lib/employees'
import { nameSimilarity, AUTO_LINK_NAME_SIMILARITY_THRESHOLD } from '@/lib/email-link-safety'

export interface ProfileNameParts {
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
}

/** Build "Last Suffix, First Middle" to match the employees.full_name convention. */
export function composeProfileName(p: ProfileNameParts): string {
  const last = (p.last_name ?? '').trim()
  const suffix = (p.suffix ?? '').trim()
  const first = (p.first_name ?? '').trim()
  const middle = (p.middle_name ?? '').trim()
  const lastWithSuffix = suffix ? `${last} ${suffix}` : last
  const givenName = [first, middle].filter(Boolean).join(' ')
  return [lastWithSuffix, givenName].filter(Boolean).join(', ')
}

// Lower-case, as compared. "de la" / "de los" are two entries here ("la", "los") because the walk below takes one word at a time.
const SURNAME_PARTICLES = new Set([
  'de', 'del', 'dela', 'della', 'la', 'delos', 'los', 'las', 'san', 'sta', 'sta.', 'santa', 'santo', 'van', 'von', 'der', 'da', 'di', 'y',
])

// A suffix we are sure of: Jr / Sr in any case, roman numerals only upper-case ("Xi" is a surname, "XI" is not worth the risk either way).
const isJrSr = (t: string) => /^[js]r\.?$/i.test(t)
const isSuffixToken = (t: string) => SUFFIX_TOKENS.test(t) && (isJrSr(t) || t === t.toUpperCase())
// Drops a trailing suffix word, but only while more than `keep` words would remain (Jr/Sr are certain, so they only need one word left).
function dropSuffixWord(part: string, keep: number): string {
  const w = part.split(' ')
  const tail = w[w.length - 1]
  return w.length > (isJrSr(tail) ? 1 : keep) && isSuffixToken(tail) ? w.slice(0, -1).join(' ') : part
}

/**
 * Suggest first / last name from a single display name (the Google name on a fresh sign-in). A default for the sign-up form only:
 * middle name and suffix are never guessed (a generational suffix is dropped, not pre-filled). "Last, First" is split at the comma;
 * otherwise the last word plus any surname particles right before it is the surname ("Juan Dela Cruz" -> Juan / Dela Cruz), and the
 * first word always stays in the first name.
 */
export function suggestNameParts(fullName: string | null | undefined): { first: string; last: string } {
  const full = (fullName ?? '').trim().replace(/\s+/g, ' ')
  if (!full) return { first: '', last: '' }
  const lastComma = full.lastIndexOf(',')
  const beforeLastComma = lastComma > 0 ? full.slice(0, lastComma).trim() : ''
  const base = beforeLastComma && isSuffixToken(full.slice(lastComma + 1).trim()) ? beforeLastComma : full
  const comma = base.indexOf(',')
  if (comma >= 0) return { last: dropSuffixWord(base.slice(0, comma).trim(), 1), first: dropSuffixWord(base.slice(comma + 1).trim(), 1) }
  const name = dropSuffixWord(base, 2)
  const words = name.split(' ')
  if (words.length === 1) return { first: name, last: '' }
  let lastStart = words.length - 1
  while (lastStart > 1 && SURNAME_PARTICLES.has(words[lastStart - 1].toLowerCase())) lastStart--
  return { first: words.slice(0, lastStart).join(' '), last: words.slice(lastStart).join(' ') }
}

/**
 * PostgREST `.or()` filter matching an employees row whose auth account is
 * EITHER the primary `user_id` OR any uuid in the `linked_user_ids[]` alias
 * array. A guard / SA can sign in with several Google accounts (multi-account
 * support), so every "resolve the caller's own employee record" query must
 * match both — otherwise an alias-account login resolves to nothing and the
 * report form shows "No record found for your account. Ask an admin to link
 * your account." Mirrors the inline pattern in `lib/dtr-scope.ts`,
 * `lib/guard-requests/actions.ts`, etc.
 *
 * Use as:  query.or(aliasMatchOr(user.id))
 *
 * `userId` is a Supabase auth uuid (no PostgREST metacharacters), so direct
 * interpolation is safe.
 */
export function aliasMatchOr(userId: string): string {
  return `user_id.eq.${userId},linked_user_ids.cs.{${userId}}`
}

export type AutoLinkClassification =
  | { linked: true; employee_id: string }
  | { linked: false; reason: 'no_match' }
  | { linked: false; reason: 'name_mismatch'; employee_id: string }

export function classifyGuardCodeAutoLink(input: {
  employee: { id: string; full_name: string | null } | null
  composedProfileName: string
}): AutoLinkClassification {
  if (!input.employee) return { linked: false, reason: 'no_match' }
  const sim = nameSimilarity(input.employee.full_name, input.composedProfileName)
  if (sim >= AUTO_LINK_NAME_SIMILARITY_THRESHOLD) {
    return { linked: true, employee_id: input.employee.id }
  }
  return { linked: false, reason: 'name_mismatch', employee_id: input.employee.id }
}
