import type { EmployeeStatus, EmployeeType, EmploymentType } from '@/types/master-lists'
import { POSITION_ORDER, positionRank, type Position } from '@/lib/allowance/types'

export const STATUS_LABELS: Record<EmployeeStatus, string> = {
  new_guard: 'New Guard',
  for_interview: 'For Interview',
  for_ojt: 'For OJT',
  issued_assignment_order: 'Issued Assignment Order',
  on_duty: 'On Duty',
  borrowed: 'Borrowed',
  on_sick_leave: 'On Sick Leave',
  on_emergency_leave: 'On Emergency Leave',
  on_vacation_leave: 'On Vacation Leave',
  on_maternity_leave: 'On Maternity Leave',
  on_paternity_leave: 'On Paternity Leave',
  on_201_completion_leave: 'On 201 Completion Leave',
  on_training_leave: 'On Training Leave',
  on_educational_leave: 'On Educational Leave',
  under_investigation: 'Under Investigation',
  suspended: 'Suspended',
  awol_unverified: 'AWOL (Unverified)',
  awol_confirmed: 'AWOL — Confirmed',
  awol_notice_sent: 'AWOL — Notice Sent',
  reserve: 'Reserve',
  floating: 'Floating',
  quarantine: 'Quarantine',
  on_lockdown: 'On Lockdown',
  no_transportation: 'No Transportation',
  deceased: 'Deceased',
  dismissed: 'Dismissed',
  awol_permanent: 'AWOL — Permanent',
  resigned: 'Resigned',
  backout: 'Backout',
}

// office_staff is a training-only status outside EmployeeStatus (see types/master-lists.ts), so
// STATUS_LABELS can't carry it; this lookup is the one place that names it.
const EXTRA_STATUS_LABELS: Record<string, string> = { office_staff: 'Office staff' }

/** Person-facing label for any employees.status value; an unknown key falls back to itself. */
export function employeeStatusText(status: string): string {
  return EXTRA_STATUS_LABELS[status] ?? STATUS_LABELS[status as EmployeeStatus] ?? status
}

// Groupings for the dashboard left panel (matches Glide app)
export const STATUS_GROUPS: {
  title: string
  subgroups: { label?: string; statuses: EmployeeStatus[] }[]
}[] = [
  {
    title: 'I. In Process',
    subgroups: [{ statuses: ['new_guard', 'for_interview', 'for_ojt'] }],
  },
  {
    title: 'II. Active',
    subgroups: [{ statuses: ['issued_assignment_order', 'on_duty', 'borrowed'] }],
  },
  {
    title: 'III. Temporarily Inactive',
    subgroups: [
      {
        label: 'A. On Leave',
        statuses: [
          'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
          'on_maternity_leave', 'on_paternity_leave', 'on_201_completion_leave',
          'on_training_leave', 'on_educational_leave',
        ],
      },
      {
        label: 'B. Discipline',
        statuses: ['under_investigation', 'suspended', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent'],
      },
      {
        label: 'C. Miscellaneous',
        statuses: ['reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation'],
      },
    ],
  },
  {
    title: 'IV. Permanently Inactive',
    subgroups: [{ statuses: ['deceased', 'dismissed', 'awol_permanent', 'resigned', 'backout'] }],
  },
]

// Typed as an exhaustive Record so adding a member to EmployeeType fails the
// typecheck here rather than at the four call sites that index this map.
export const EMPLOYEE_TYPE_LABELS: Record<EmployeeType, string> = {
  guard: 'Guard',
  supervisor: 'Supervisor',
  sa: 'Security Assistant',
  office: 'Office Staff',
}

// ---------------------------------------------------------------------------
// The position vocabulary
//
// There used to be two of these, and they disagreed. `detachment_supervisors.
// position` speaks the `Position` union in lib/allowance/types.ts (mirrored by
// a DB CHECK on training_curriculum_assignments), while this module spoke a
// near-copy that wrote "Asst. Detachment Commander", omitted "Supervisor
// Reliever" entirely, and had no office titles at all. The mismatch is why an
// admin's profile save demoted them to guard and why a supervisor's specific
// title could not survive a round trip through the employee form.
//
// The canonical supervisory vocabulary is now `Position` — imported, not
// restated — so the detachment-roster title IS the employee position and the
// mapping between the two tables is the identity function. `employees.position`
// extends it with the guard-level and office titles that never appear on a
// detachment roster.
// ---------------------------------------------------------------------------

/** Guard-level titles. Not on a detachment roster, so not in `Position`. */
export const GUARD_POSITIONS = ['Security Guard', 'Reliever'] as const

/**
 * Head-office titles. Minted by `buildOfficeStaffInsert`
 * (lib/training/office-staff-pure.ts) from the admin's highest role — these three
 * strings are the entire office vocabulary, and they are the reason this map
 * needs an 'office' leg: without one every Administrator / Department Manager
 * / Super Admin fell through to the 'guard' fallback on save.
 */
export const OFFICE_POSITIONS = ['Administrator', 'Department Manager', 'Super Admin'] as const

/**
 * Synthetic non-person rows (load/perf test fixtures). Kept out of the roster,
 * the office-staff cohort and every headcount — see `isFixturePosition`.
 */
export const FIXTURE_POSITIONS = ['Perf Test Fixture'] as const

/**
 * Retired spellings that still map, so a row written before the vocabularies
 * were reconciled is classified correctly instead of silently falling through
 * to the 'guard' fallback. Nothing writes these any more.
 */
const LEGACY_POSITION_ALIASES: Record<string, Position> = {
  'Asst. Detachment Commander': 'Assistant Detachment Commander',
  'Detachment Head': 'Detachment Commander',
}

// The support roles (Safety Marshal / CCTV) are GUARDS. They are guard-level
// staff who happen to hold a named post, so they belong in guard headcounts,
// guard rosters and guard reporting — not the supervisor bucket.
//
// That has one consequence worth knowing: the detachment assignment picker
// cannot simply filter `employee_type in ('supervisor','sa')` any more, or a
// support role would be unassignable. It widens by JOB TITLE instead — see
// SUPPORT_JOB_TITLES / fetchAssignableEmployees in
// lib/detachments/assignable-employees.ts. The widening is deliberately narrow
// (these two titles, not all guards) because that filter also exists to keep
// the picker under PostgREST's 1000-row cap.
//
// Position is the source of truth on the form; employee_type is derived so
// app-level checks (e.g. employee_type = 'sa' for SA reports) stay consistent
// with what the admin actually picked for Position.
export const POSITION_TO_TYPE: Record<string, EmployeeType> = {
  // Guard-level
  'Security Guard': 'guard',
  'Reliever': 'guard',
  // Chain of command (the `Position` union)
  'Detachment Commander': 'supervisor',
  'Assistant Detachment Commander': 'supervisor',
  'Supervisor': 'supervisor',
  'Supervisor Reliever': 'supervisor',
  // Support roles — assigned to a detachment, but guard-level (see above)
  'Safety Marshal': 'guard',
  'CCTV': 'guard',
  // Office-side
  'Security Assistant': 'sa',
  ...Object.fromEntries(OFFICE_POSITIONS.map((p) => [p, 'office' as const])),
  ...Object.fromEntries(FIXTURE_POSITIONS.map((p) => [p, 'office' as const])),
}
// A legacy alias resolves to a canonical POSITION, not to a type, so map it one
// hop through the table above rather than restating the type twice.
for (const [legacy, canonical] of Object.entries(LEGACY_POSITION_ALIASES)) {
  POSITION_TO_TYPE[legacy] = POSITION_TO_TYPE[canonical]
}

/** Canonicalize a stored position, collapsing retired spellings. */
export function canonicalPosition(position: string | null | undefined): string | null {
  const p = (position ?? '').trim()
  if (!p) return null
  return LEGACY_POSITION_ALIASES[p] ?? p
}

export function employeeTypeFromPosition(
  position: string | null | undefined,
  fallback: EmployeeType = 'guard'
): EmployeeType {
  if (!position) return fallback
  return POSITION_TO_TYPE[position] ?? fallback
}

/**
 * True for the chain-of-command positions that map to the 'supervisor' type
 * (Detachment Commander, Assistant Detachment Commander, Supervisor, Supervisor
 * Reliever). Unknown or blank positions are not supervisors. Reads POSITION_TO_TYPE,
 * so the table stays the single source.
 */
export function isSupervisorPosition(position: string | null | undefined): boolean {
  return employeeTypeFromPosition(canonicalPosition(position), 'guard') === 'supervisor'
}

/**
 * The employment type a position implies. Office titles are office staff;
 * everyone who holds a post is a field employee. Used to default the field at
 * account-link time and on the roster import, so a new record can no longer
 * arrive blank (both fields are `required` on the form, and a blank one fails
 * validation invisibly from a collapsed tab).
 */
export function employmentTypeFromPosition(
  position: string | null | undefined,
  fallback: EmploymentType = 'field_employee'
): EmploymentType {
  if (!position) return fallback
  return employeeTypeFromPosition(position, 'guard') === 'office'
    ? 'office_employee'
    : 'field_employee'
}

/**
 * True for a position the app knows how to classify — i.e. a key of
 * POSITION_TO_TYPE, which is every offered option plus the fixture titles and
 * the retired spellings. Anything else hits `employeeTypeFromPosition`'s
 * fallback, and the fallback is 'guard'.
 */
export function isKnownPosition(position: string | null | undefined): boolean {
  const p = (position ?? '').trim()
  return p !== '' && Object.prototype.hasOwnProperty.call(POSITION_TO_TYPE, p)
}

/**
 * Server-side guard on a position write. Returns a user-facing message, or
 * `null` when the save may proceed.
 *
 * Position is `required` in the BROWSER on create only (`enforceRequired =
 * !isEditMode` in EmployeeForm) and nothing re-checked it on the server, so a
 * programmatic POST to either action — a server action is its own POST
 * endpoint — could blank or corrupt the single field that drives
 * `employee_type`, and therefore which portal, picker and headcount a person
 * appears in. The two shapes that matter:
 *
 *  - **blanking a stored title.** `str()` maps `position=""` to null and
 *    `pickPresent` carries it, so the row loses its title while
 *    `employee_type` (which pickPresent correctly declines to recompute from
 *    an empty position) keeps its old value. The row is then internally
 *    inconsistent and invisible to the vocabulary test.
 *  - **an unrecognised title.** `employeeTypeFromPosition` falls back to
 *    'guard', so `position=Janitor` does not merely mislabel the row — it
 *    demotes the person. That is exactly the #1147 bug, reachable by POST.
 *
 * Two deliberate escapes, both of which the real form relies on:
 *  - a record with NO stored position may still be saved with the field blank,
 *    because the edit form renders an empty option for exactly that case and an
 *    untouched save must preserve null rather than fabricate 'Security Guard';
 *  - re-posting the value already stored is always allowed, because
 *    `PreservedOption` injects a non-canonical stored title back into the
 *    `<select>` so an unrelated edit does not silently drop it.
 */
export function positionSaveError(args: {
  /** Did the submitted form carry a `position` field at all? A partial save
   *  that never rendered the Assignment tab must not be judged. */
  present: boolean
  /** The parsed value — trimmed, empty string already mapped to null. */
  submitted: string | null
  /** What the row holds today. */
  stored: string | null
}): string | null {
  if (!args.present) return null
  const submitted = (args.submitted ?? '').trim()
  const stored = (args.stored ?? '').trim()
  if (submitted === '') {
    if (stored === '') return null
    return `Position can't be cleared — it decides which portal and headcount "${stored}" belongs to. Pick a position, or leave the field as it is.`
  }
  if (submitted === stored) return null
  if (!isKnownPosition(submitted)) {
    return `"${submitted}" isn't a position this app recognises. Pick one from the Position list — an unrecognised title is filed as a guard.`
  }
  return null
}

/** True for a synthetic non-person row that must stay out of every roster. */
export function isFixturePosition(position: string | null | undefined): boolean {
  return (FIXTURE_POSITIONS as readonly string[]).includes((position ?? '').trim())
}

/**
 * Pick the one title to store on `employees.position` for someone who holds
 * several detachment-roster assignments. Highest rank in the canonical command
 * hierarchy wins (`POSITION_ORDER`), so a Detachment Commander who also covers
 * an SA post is recorded as the commander rather than by whichever row sorted
 * first. Unknown titles rank last and are only chosen if nothing else matched.
 */
export function pickSupervisoryTitle(
  titles: readonly (string | null | undefined)[]
): string | null {
  const known = titles
    .map((t) => canonicalPosition(t))
    .filter((t): t is string => t !== null)
  if (known.length === 0) return null
  return known.reduce((best, t) => (positionRank(t) < positionRank(best) ? t : best))
}

/** Every position the app may write, in canonical display order. */
export const ALL_POSITIONS: readonly string[] = [
  ...GUARD_POSITIONS,
  ...POSITION_ORDER,
  ...OFFICE_POSITIONS,
]

// "No value" tokens operators sometimes type into a name part (most often the
// Suffix field) instead of leaving it blank — these leak into the displayed
// name (e.g. "Ernie C. Alcantara N/A"). Matched case-insensitively as a WHOLE
// token only, so real values like "Jr", "Sr", "V." or roman numerals (III/IV)
// are never swallowed.
const NAME_PLACEHOLDER_TOKENS = new Set(['n/a', 'na', 'n.a.', 'none', '-', '–', '—', '.'])

function isPlaceholderNamePart(v: string): boolean {
  return NAME_PLACEHOLDER_TOKENS.has(v.trim().toLowerCase())
}

// Canonical spelling for the common generational suffixes, so "jr"/"JR"/"Jr."
// all normalize to one form. Roman numerals (II/III/IV/V) and anything else
// pass through unchanged (only trimmed).
const SUFFIX_CANONICAL: Record<string, string> = { jr: 'Jr.', 'jr.': 'Jr.', sr: 'Sr.', 'sr.': 'Sr.' }

/**
 * Normalize a suffix value: trim it, treat "no value" placeholders
 * ("N/A", "None", "-", ".", …) as null so they never get stored or displayed,
 * and canonicalize generational suffixes ("jr" → "Jr."). Roman numerals and
 * other values pass through unchanged.
 */
export function normalizeSuffix(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim()
  if (!v || isPlaceholderNamePart(v)) return null
  return SUFFIX_CANONICAL[v.toLowerCase()] ?? v
}

// Collapse internal whitespace and strip leading/trailing spaces + commas; null
// if nothing's left. Mirrors the inline cleaning in the DB function
// employee_canonical_full_name().
function cleanNamePart(v?: string | null): string | null {
  const t = (v ?? '').replace(/\s+/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '')
  return t === '' ? null : t
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Canonical employee display name: "Last, First M.[ Suffix]" — the format ~99.5%
 * of the roster uses and what the DB trigger (employee_canonical_full_name)
 * enforces on every write. The middle name is rendered as a single initial; a
 * recognised suffix is appended only when it isn't already part of the last name.
 * Returns '' when there's no last name, so callers keep the stored full_name
 * (some legacy rows have only a full_name and empty parts).
 */
export function buildFullName(parts: {
  first_name?: string | null
  middle_name?: string | null
  last_name?: string | null
  suffix?: string | null
}): string {
  const last = cleanNamePart(parts.last_name)
  if (!last) return ''

  const first = cleanNamePart(parts.first_name)
  const middleRaw = cleanNamePart(parts.middle_name)
  const middle = middleRaw && !isPlaceholderNamePart(middleRaw) ? middleRaw : null
  const suffix = normalizeSuffix(parts.suffix)

  let out = last
  if (first) out += `, ${first}`
  if (middle) out += ` ${middle.charAt(0).toUpperCase()}.`
  if (suffix) {
    const bare = escapeRegExp(suffix.replace(/\./g, ''))
    if (!new RegExp(`(^|\\s)${bare}\\.?$`, 'i').test(last)) out += ` ${suffix}`
  }
  return out
}

// Tokens that are unambiguously generational suffixes (multi-char roman numerals
// or Jr/Sr variants). A lone single letter — including "V" — is NEVER in this set;
// it is always a middle initial (the V-bug guard).
export const SUFFIX_TOKENS = /^(jr\.?|sr\.?|ii|iii|iv|vi|vii|viii|ix|xi|xii)$/i

/**
 * A generational suffix at the END of a surname ("Vorisa Jr." → "Vorisa" +
 * "Jr."), or null when there is none. Never empties the surname: a surname that
 * is only a suffix token ("Jr") is left alone. Shared by parseFullName and the
 * scripts that repair rows stored before it learned this shape.
 */
export function liftSurnameSuffix(
  lastName: string | null | undefined,
): { last_name: string; suffix: string } | null {
  const tokens = (lastName ?? '').replace(/\s+/g, ' ').trim().split(' ')
  if (tokens.length < 2 || !SUFFIX_TOKENS.test(tokens[tokens.length - 1])) return null
  const suffix = normalizeSuffix(tokens[tokens.length - 1])
  return suffix ? { last_name: tokens.slice(0, -1).join(' '), suffix } : null
}

/**
 * Inverse of buildFullName: parse a canonical "Last, First [M.] [Suffix]" string
 * (also the roster's "Last Jr., First" shape — the suffix is lifted off the surname)
 * back into its constituent parts. For non-comma input, falls back to
 * last-token-as-last-name (best effort; compound last names need the comma).
 */
export function parseFullName(raw: string | null | undefined): {
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
} {
  const nullResult = { first_name: null, middle_name: null, last_name: null, suffix: null }
  const trimmed = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!trimmed) return nullResult

  const commaIdx = trimmed.indexOf(',')

  if (commaIdx === -1) {
    // Non-comma: last whitespace token = last_name, rest = first_name
    const spaceIdx = trimmed.lastIndexOf(' ')
    if (spaceIdx === -1) {
      return { ...nullResult, last_name: cleanNamePart(trimmed) }
    }
    return {
      ...nullResult,
      first_name: cleanNamePart(trimmed.slice(0, spaceIdx)),
      last_name: cleanNamePart(trimmed.slice(spaceIdx + 1)),
    }
  }

  const lastRaw = trimmed.slice(0, commaIdx)
  const rest = trimmed.slice(commaIdx + 1).trim()

  const last = cleanNamePart(lastRaw)

  if (!rest) {
    return { ...nullResult, last_name: last }
  }

  // Tokenize the "First [Middle] [Suffix]" portion
  let tokens = rest.split(/\s+/).filter(Boolean)

  let suffix: string | null = null
  let middle: string | null = null

  // Right to left: check for suffix first
  if (tokens.length > 0 && SUFFIX_TOKENS.test(tokens[tokens.length - 1])) {
    suffix = normalizeSuffix(tokens[tokens.length - 1])
    tokens = tokens.slice(0, -1)
  }

  // Then check for single-letter middle initial (with optional trailing period)
  if (tokens.length > 0) {
    const last_token = tokens[tokens.length - 1]
    if (/^[A-Za-z]\.?$/.test(last_token)) {
      middle = last_token.charAt(0).toUpperCase() + '.'
      tokens = tokens.slice(0, -1)
    }
  }

  const first = cleanNamePart(tokens.join(' '))

  // The Glide roster often writes the suffix BEFORE the comma ("Zunose Jr.,
  // Kazuce L."). Lift it off the surname — but only when the name carries no
  // trailing suffix already.
  let lastName = last
  if (!suffix) {
    const lifted = liftSurnameSuffix(lastName)
    if (lifted) ({ last_name: lastName, suffix } = lifted)
  }

  return {
    first_name: first && !isPlaceholderNamePart(first) ? first : null,
    middle_name: middle,
    last_name: lastName,
    suffix,
  }
}
