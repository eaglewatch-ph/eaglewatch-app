// Tab + section registries for the Accessibility admin page. Server-safe,
// no 'use client', no server deps — importable from loaders, the client
// wrapper, and the export route alike.
import type { StatusTaxonomyEntry, QueryTab } from '@/components/admin/queue-page/types'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import type { AddressFixCategory } from './address-fix'
import type { OldSiteField } from './old-site-differences/types'
import { TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'

/** The Manila calendar day the accessibility login gate shipped (middleware: guards must confirm their profile after signing in). A guard with no
 *  sign-in on or after it has not logged in since the form started; one with a sign-in or app visit on or after it did log in and still did not file. */
export const LOGIN_GATE_SHIPPED_ON = '2026-04-27'

export type AccessibilityTab = 'overdue' | 'submissions' | 'travel' | 'form' | 'flags'

export const ACCESSIBILITY_TABS: QueryTab[] = [
  { id: 'overdue', label: 'Overdue guards' },
  { id: 'submissions', label: 'All submissions' },
  { id: 'travel', label: 'Travel grades' },
  { id: 'form', label: 'Form' },
  { id: 'flags', label: 'Address flags' },
]

/** Resolve raw ?tab= to a valid tab (default overdue — it's the action list). */
export function normalizeAccessibilityTab(raw: string | string[] | undefined): AccessibilityTab {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (v === 'submissions') return 'submissions'
  if (v === 'travel') return 'travel'
  if (v === 'form') return 'form'
  if (v === 'flags') return 'flags'
  return 'overdue'
}

/** Address flags tab views: `cases` = open flags (default); `needs-hr` = updates no supervisor handled in time (?view=needs-hr); `old-site` = guards whose contact number, civil status or address differs from the old site's, one row per detail (?view=old-site). */
export type FlagsView = 'cases' | 'needs-hr' | 'old-site'

/** Resolve raw ?view= to an Address flags view (default cases; any other value, e.g. the Travel tab's `addresses`, is the default). */
export function normalizeFlagsView(raw: string | string[] | undefined): FlagsView {
  const v = Array.isArray(raw) ? raw[0] : raw
  return v === 'needs-hr' || v === 'old-site' ? v : 'cases'
}

/** The ?field= value of each Old site differences field (the list's SQL value is the key; civil status reads kebab-case in the URL like the other params). */
export const OLD_SITE_FIELD_PARAMS: Record<OldSiteField, string> = { contact: 'contact', civil_status: 'civil-status', address: 'address' }

/** Resolve raw ?field= to the field the Old site differences list is cut to (the value the database takes); null = every field. Anything else is every field, so a stray value never reaches the database. */
export function parseOldSiteField(raw: string | string[] | undefined): OldSiteField | null {
  const v = Array.isArray(raw) ? raw[0] : raw
  const hit = (Object.keys(OLD_SITE_FIELD_PARAMS) as OldSiteField[]).find((k) => OLD_SITE_FIELD_PARAMS[k] === v)
  return hit ?? null
}

/** Overdue tab sections. The selectable ones take the bulk reminder. */
export const OVERDUE_TAXONOMY: StatusTaxonomyEntry[] = [
  {
    id: 'never', label: 'Never filed', tone: 'flagged', selectable: true,
    definition: 'Active logins that have never filed an accessibility report.',
  },
  {
    id: 'overdue', label: 'Overdue', tone: 'pending', selectable: true,
    definition: 'Last confirmation is older than the 15-day cycle.',
  },
  {
    id: 'no_account', label: 'No login yet', tone: 'needs_review', selectable: false,
    definition: 'Active roster staff (guards and on-duty supervisors) with no working login: none yet, or only deactivated ones. Nothing to remind: help them sign up.',
    emptyTitle: 'Every active roster member has a login',
    emptyBody: 'No active roster staff member is missing a working login.',
  },
  {
    id: 'unlinked', label: 'Login with no guard record', tone: 'withdrawn', selectable: true,
    definition: 'Overdue logins not linked to an active guard or supervisor.',
    emptyTitle: 'No logins without a guard record',
    emptyBody: 'Every overdue login belongs to active roster staff.',
  },
]

/** Submissions tab sections. Read-only history — never selectable. */
export const SUBMISSIONS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'changed', label: 'Updated their details', tone: 'info' },
  { id: 'no_changes', label: 'Confirmed nothing changed', tone: 'cancelled' },
]

/** Overdue tab views: `guards` = the per-guard sections (default); `detachments` = the chase table per detachment (?view=detachments). */
export const OVERDUE_VIEWS = ['guards', 'detachments'] as const
export type OverdueView = (typeof OVERDUE_VIEWS)[number]

/** Resolve raw ?view= to an Overdue view (default guards; an unknown value, or the Travel tab's `addresses`, is the default). */
export function normalizeOverdueView(raw: string | string[] | undefined): OverdueView {
  const v = Array.isArray(raw) ? raw[0] : raw
  return v === 'detachments' ? 'detachments' : 'guards'
}

export const SUBMISSIONS_PAGE_SIZE = 25

/** Overdue tab sections default page size (was unbounded — every overdue/never row
 *  rendered in one table; paginate-tables rule + audit Tier-2 item 10c). */
export const OVERDUE_PAGE_SIZE = 15

/** Rows-per-page choices for the Overdue tab's By guard sections (`?per_page=`). */
export const OVERDUE_PER_PAGE_OPTIONS = TABLE_PER_PAGE_OPTIONS

/** Resolve raw ?per_page= to an allowed size; missing / invalid / not in the choices → the default. */
export function parseOverduePerPage(raw: string | string[] | undefined): number {
  const v = Array.isArray(raw) ? raw[0] : raw
  const n = Number(v)
  return OVERDUE_PER_PAGE_OPTIONS.includes(n) ? n : OVERDUE_PAGE_SIZE
}

/** Travel-grade tab sections. Flagged sits on top; nothing is bulk-selectable
 *  except Flagged (bulk re-confirm) and Ungraded (bulk geocode). */
export const TRAVEL_TAXONOMY: StatusTaxonomyEntry[] = [
  {
    id: 'flagged', label: 'Travel time doubtful', tone: 'flagged', selectable: true,
    definition: 'What the guard says is at least two grades away from what the map works out, for a home the map found exactly.',
    emptyTitle: 'No doubtful travel times',
    emptyBody: 'Every travel time we can check is within one grade of what the map works out.',
  },
  {
    id: 'graded', label: 'Graded', tone: 'info', selectable: false,
    definition: 'Guards with a travel grade from an admin override, a self-report, or the coordinate estimate.',
  },
  {
    id: 'ungraded', label: 'No grade yet', tone: 'cancelled', selectable: true,
    definition: 'The guard gave no travel time and the map is missing the home location or the detachment location it needs to work one out. Finding the home on the map fixes a missing home; a missing detachment location is fixed on the detachment.',
    emptyTitle: 'Everyone has a grade',
    emptyBody: 'Every assigned guard has either a travel time of their own or a home the map can work from.',
  },
]

export const TRAVEL_PAGE_SIZE = 25

/** Sub-views of the Travel grades tab. `grades` = the A–F grading table;
 *  `addresses` = the address-fix worklist (?view=addresses). */
export type TravelView = 'grades' | 'addresses'

/** Resolve raw ?view= to a valid sub-view (default grades). */
export function normalizeTravelView(raw: string | string[] | undefined): TravelView {
  const v = Array.isArray(raw) ? raw[0] : raw
  return v === 'addresses' ? 'addresses' : 'grades'
}

/** Single source of truth for each address-fix category's semantic tone —
 *  the section header pill (via ADDRESS_FIX_TAXONOMY below) and the row
 *  chip (CategoryChip in address-fix-columns.tsx) both derive from this map
 *  so they can never drift out of sync. */
export const ADDRESS_FIX_TONE: Record<AddressFixCategory, StatusTone> = {
  never_geocoded: 'info',
  no_city: 'flagged',
  province_as_city: 'pending',
  unresolvable: 'needs_review',
  dismissed: 'withdrawn',
}

/** Address-fix worklist sections — one per classifier category, in fix-cost
 *  order. Nothing is bulk-selectable; the only bulk action (Geocode all)
 *  targets the free section as a whole via the header button. */
export const ADDRESS_FIX_TAXONOMY: StatusTaxonomyEntry[] = [
  {
    id: 'never_geocoded', label: 'Not looked up yet', tone: ADDRESS_FIX_TONE.never_geocoded, selectable: false,
    definition: 'Has a city on file but has not been looked up on the map yet. No HR work: "Find all missing homes on map" clears these.',
    emptyTitle: 'Nothing waiting for a map lookup',
    emptyBody: 'Every assigned guard with a city on file has been looked up on the map.',
  },
  {
    id: 'no_city', label: 'Incomplete address — no city', tone: ADDRESS_FIX_TONE.no_city, selectable: false,
    definition: 'The address has no city/municipality at all — the most broken addresses on the list. HR: complete the address with the guard.',
    emptyTitle: 'No city-less addresses',
    emptyBody: 'Every blocked home has at least a city on file.',
  },
  {
    id: 'province_as_city', label: 'Province typed as city', tone: ADDRESS_FIX_TONE.province_as_city, selectable: false,
    definition: 'The city field holds a province ("Cavite", "Bulacan", …), which guarantees a province-centroid pin. HR: enter the actual city/municipality.',
    emptyTitle: 'No province-as-city rows',
    emptyBody: 'No blocked home has a bare province in its city field.',
  },
  {
    id: 'unresolvable', label: "Address can't be found", tone: ADDRESS_FIX_TONE.unresolvable, selectable: false,
    definition: 'The map could not find this address beyond a centroid despite a complete-looking address. HR: re-take the address with the guard.',
    emptyTitle: 'No unresolvable addresses',
    emptyBody: 'Every remaining blocked home falls in a more specific category.',
  },
  {
    id: 'dismissed', label: "Can't be fixed", tone: ADDRESS_FIX_TONE.dismissed, selectable: false,
    definition: 'Marked unfixable by an admin (e.g. rural home with no street address). Kept out of HR chasing; Undo puts a row back.',
    emptyTitle: 'Nothing dismissed',
    emptyBody: 'No address has been marked unfixable.',
  },
]

export const ADDRESS_FIX_PAGE_SIZE = 25
