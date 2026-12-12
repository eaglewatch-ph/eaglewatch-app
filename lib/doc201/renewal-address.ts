// Address check on a renewal (NBI, barangay and police clearances, and the LESP licence): the pure half.
// The uploader says whether the new document shows the address on file; when it does not, the proposal is kept in the closed side table
// doc201_renewal_address and the approver decides (20270108100200_doc201_renewal_address.sql). Everything here is import-safe for client
// components; the service-role reads and the stale-snapshot hash live in renewal-address-server.ts (same split as renewal.ts / renewal-server.ts).
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { gridKeyForTypeKey } from '@/lib/doc201/missing-selection'

export type HomeAddress = {
  street: string | null
  barangay: string | null
  city: string | null
  province: string | null
}

/** The document keys whose renewal carries the address check. `lesc` is the LESP licence upload key (stored as document type security_license). */
export const ADDRESS_DOC_KEYS = ['nbi_clearance', 'barangay_clearance', 'police_clearance', DOC201_LESC_KEY] as const
export type AddressDocKey = (typeof ADDRESS_DOC_KEYS)[number]

export function isAddressDoc(docKey: string): docKey is AddressDocKey {
  return (ADDRESS_DOC_KEYS as readonly string[]).includes(docKey)
}

/** Field limits. HR's own employee form sets none; the database repeats them (doc201_renewal_decide_address / the table CHECKs). */
export const ADDRESS_MAX_STREET = 200
export const ADDRESS_MAX_OTHER = 100

type AddressInput = { [K in keyof HomeAddress]?: string | null }

/** One field: trim, collapse every run of whitespace to one space, blank → null. The SAME form feeds the stale-snapshot hash and what is stored. */
function normalizeField(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.replace(/\s+/g, ' ').trim()
  return t === '' ? null : t
}

export function normalizeAddress(a: AddressInput | null | undefined): HomeAddress {
  return {
    street: normalizeField(a?.street),
    barangay: normalizeField(a?.barangay),
    city: normalizeField(a?.city),
    province: normalizeField(a?.province),
  }
}

export const ADDRESS_CITY_REQUIRED = 'Enter the city shown on the document.'
export const ADDRESS_BAD_CHARS = 'The address contains characters that are not allowed.'
export const ADDRESS_TOO_LONG = 'One of the address lines is too long.'

// C0/C1 control characters (whitespace is collapsed to a space before this runs, so tab/newline never reach it).
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

/** The proposed address as the uploader or approver typed it: city required, bounded lengths, no control characters. Returns the normalized value to store. */
export function validateProposedAddress(input: AddressInput | null | undefined): { ok: true; value: HomeAddress } | { error: string } {
  for (const v of [input?.street, input?.barangay, input?.city, input?.province]) {
    if (v != null && typeof v !== 'string') return { error: ADDRESS_BAD_CHARS }
    if (typeof v === 'string' && CONTROL_CHARS.test(v.replace(/\s+/g, ' '))) return { error: ADDRESS_BAD_CHARS }
  }
  const value = normalizeAddress(input)
  if (!value.city) return { error: ADDRESS_CITY_REQUIRED }
  // Code points, not UTF-16 units: the SQL (char_length) and the table CHECKs count code points.
  const len = (s: string | null | undefined) => (s == null ? 0 : [...s].length)
  if (len(value.street) > ADDRESS_MAX_STREET) return { error: ADDRESS_TOO_LONG }
  for (const f of [value.barangay, value.city, value.province]) {
    if (len(f) > ADDRESS_MAX_OTHER) return { error: ADDRESS_TOO_LONG }
  }
  return { ok: true, value }
}

// ---- the uploader's answer (the upload dialog -> performRenewalSubmit) -------------------------------------------------------------

/** What the upload loader returns and the dialog shows: the address on file (null = none) and the server snapshot of exactly that value. */
export type RenewalAddressInfo = {
  address: HomeAddress | null
  snapshot: string
  /** The managed city labels (suggestions for the proposal's city input; free text stays allowed). Absent / empty when the list could not be read. */
  cities?: string[]
}

/** The uploader's answer. `seenSnapshot` = the snapshot of the address the dialog DISPLAYED; the server recomputes it and refuses a mismatch. */
export type RenewalSubmitAddress = { check: 'same' | 'different'; proposed?: HomeAddress | null; seenSnapshot: string }

/** What every submit action returns (the dialog reads `code` / `freshAddress` for an address that changed under the uploader). */
export type RenewalSubmitActionResult =
  | { ok: true; submissionId: string }
  | { error: string; submissionMayExist?: true; scanInUse?: true; code?: 'address_changed'; freshAddress?: RenewalAddressInfo }

export const ADDRESS_CONFIRM = 'Please confirm the address.'
export const ADDRESS_NONE_ON_FILE = 'No address is on file — enter the address shown on the document.'
export const ADDRESS_SAME_AS_ON_FILE = 'That is the address already on file — answer Yes, or change what is different.'
export const ADDRESS_CHANGED_AT_UPLOAD = 'The address on file changed while you were filling this in. Check it again and answer once more.'
export const ADDRESS_LOAD_FAILED = 'Could not load the address on file. Try again.'

export function hasAnyAddressText(a: HomeAddress | null | undefined): boolean {
  return !!a && !!(a.street || a.barangay || a.city || a.province)
}

// ---- the approver's decision (shared by the approve action, the Decide action and the review dialog) -----------------------------

export type AddressDecisionInput = {
  decision: 'applied' | 'kept_old'
  /** The address to write (applied only): the four inputs of the review dialog. */
  value?: AddressInput
  /** What the reviewer saw on file (applied only), from loadRenewalAddressDetail. The database compares it cleaned, as normalizeAddress does. */
  expected?: HomeAddress
  /** The reviewer opened this submission's scan and ticked "The scan shows this address" (required to apply). */
  scanChecked?: boolean
}

/** What happened to the address after the approval committed. `waiting` = the decision could not be saved: it stays decidable from the Decided list.
 *  `already_decided` = a decision was already on the row (nothing of this call's was saved). */
export type AddressOutcome = 'applied' | 'kept_old' | 'waiting' | 'changed' | 'city_not_listed' | 'not_decidable' | 'already_decided'

export const ADDRESS_CHOOSE = 'Choose what to do with the new address.'
export const ADDRESS_NEEDS_SCAN_CHECK = 'Open the scan and tick “The scan shows this address” before applying the new address.'
export const ADDRESS_CHECK_UNAVAILABLE = 'Address check unavailable — try again in a minute.'
export const ADDRESS_CHANGED = 'The guard’s address changed — reload and decide again.'
export const ADDRESS_NOT_DECIDABLE = 'This address cannot be decided right now.'
export const ADDRESS_ALREADY_DECIDED = 'This address was already decided — reload to see the saved decision.'
export const ADDRESS_RELOAD = 'Reload the row and try again.'

export type ParsedAddressDecision =
  | { decision: 'kept_old' }
  | { decision: 'applied'; value: HomeAddress; expected: HomeAddress; scanChecked: true }

function isAddressShape(v: unknown): v is HomeAddress {
  if (typeof v !== 'object' || v === null) return false
  return (['street', 'barangay', 'city', 'province'] as const).every((k) => {
    const f = (v as Record<string, unknown>)[k]
    return f === null || typeof f === 'string'
  })
}

/** Validate the decision input a server action received (never trust the dialog): a missing / unknown decision, applying without the scan check,
 *  a city-less or over-long value, or a malformed expected baseline are each refused with a fixed sentence (never the typed text). */
export function parseAddressDecision(input: AddressDecisionInput | null | undefined): { ok: true; value: ParsedAddressDecision } | { error: string } {
  if (!input || (input.decision !== 'applied' && input.decision !== 'kept_old')) return { error: ADDRESS_CHOOSE }
  if (input.decision === 'kept_old') return { ok: true, value: { decision: 'kept_old' } }
  if (input.scanChecked !== true) return { error: ADDRESS_NEEDS_SCAN_CHECK }
  const v = validateProposedAddress(input.value)
  if ('error' in v) return { error: v.error }
  if (!isAddressShape(input.expected)) return { error: ADDRESS_RELOAD }
  return { ok: true, value: { decision: 'applied', value: v.value, expected: normalizeAddress(input.expected), scanChecked: true } }
}

/** The compare-and-swap rule of doc201_renewal_decide_address, mirrored for the fast pre-write check: both sides cleaned first (whitespace collapsed,
 *  blank = null), so a stored '' or double space never reads as a change, while a real change still does. */
export function sameAddress(a: AddressInput, b: AddressInput): boolean {
  const x = normalizeAddress(a); const y = normalizeAddress(b)
  return x.street === y.street && x.barangay === y.barangay && x.city === y.city && x.province === y.province
}

// ---- the approver's own check (F5): an address document is not approved until the approver says what the document shows ------------

/** Whether a document-type key (document_types.key, so `security_license` for the licence) carries the approver's address check. */
export function isAddressDocType(typeKey: string): boolean {
  const grid = gridKeyForTypeKey(typeKey)
  return grid !== null && isAddressDoc(grid)
}

/** What the approver sends: ticked "the address on the document matches", or typed the address shown. `expected` = the on-file address they saw. */
export type ApproverCheckInput =
  | { kind: 'matches'; expected: HomeAddress; scanChecked?: boolean }
  | { kind: 'corrected'; value: AddressInput; expected: HomeAddress; scanChecked?: boolean }

export type ParsedApproverCheck =
  | { kind: 'matches'; expected: HomeAddress }
  | { kind: 'corrected'; value: HomeAddress; expected: HomeAddress }

export const ADDRESS_CHECK_REQUIRED = 'Check the address on the document: tick that it matches, or type the address shown.'
export const ADDRESS_CHECK_NEEDS_SCAN = 'Open the scan and check the address before approving.'
export const ADDRESS_SAME_AS_ON_FILE_APPROVER = 'That is the address already on file — tick that it matches'
export const ADDRESS_BULK_CONFIRM = 'Tick “I checked the address on every selected document” to approve these.'
export const ADDRESS_CHECK_NOT_RECORDED = 'The address check could not be recorded. Reload the row and try again.'
export const ADDRESS_MATCHES_LABEL = 'The address on the document matches'
export const ADDRESS_BULK_CHECK_LABEL = 'I checked the address on every selected document'
export const SCAN_LOAD_FAILED_TEXT = 'This scan could not be loaded.'

/** Validate the approver's check a server action received (never trust the dialog). Each refusal is a fixed sentence, never the typed text. */
export function parseApproverCheck(input: ApproverCheckInput | null | undefined): { ok: true; value: ParsedApproverCheck } | { error: string } {
  if (!input || (input.kind !== 'matches' && input.kind !== 'corrected')) return { error: ADDRESS_CHECK_REQUIRED }
  if (input.scanChecked !== true) return { error: ADDRESS_CHECK_NEEDS_SCAN }
  if (!isAddressShape(input.expected)) return { error: ADDRESS_RELOAD }
  const expected = normalizeAddress(input.expected)
  if (input.kind === 'matches') {
    if (!hasAnyAddressText(expected)) return { error: ADDRESS_NONE_ON_FILE }
    return { ok: true, value: { kind: 'matches', expected } }
  }
  const v = validateProposedAddress(input.value)
  if ('error' in v) return { error: v.error }
  if (sameAddress(v.value, expected)) return { error: ADDRESS_SAME_AS_ON_FILE_APPROVER }
  return { ok: true, value: { kind: 'corrected', value: v.value, expected } }
}

/** The History line of an approver's check. A null name (the checker's profile is gone) reads `(unknown)`. */
export function approverCheckLabel(kind: 'matches' | 'corrected', byName: string | null, dateText: string): string {
  return `Address ${kind === 'matches' ? 'checked' : 'corrected'} by ${byName ?? '(unknown)'} · ${dateText}`
}

/** The bulk tick's binding: the sorted, comma-joined ids it was given for, so it reads as ticked only while the effective selection is unchanged. */
export function selectionKey(ids: readonly string[]): string {
  return [...ids].sort().join(',')
}
