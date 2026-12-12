// Officer signature images: the slots, the stored-ref grammar and the maps between
// app_settings keys / DDO signatory fields and slots.
//
// ISOMORPHIC on purpose (no server imports): client print views use it to look up
// the data URLs the server resolved. The resolver itself is `./resolve.ts`.
//
// A signature image lives in the PRIVATE `signatures` storage bucket, never under
// public/. Object keys are by ROLE (slot), never by person. What app_settings (and
// a frozen DDO snapshot) store is a "ref":
//   sig:<object path>      an upload in the bucket (App Settings upload)
//   /ddo/<file> | /signatures/<file>
//                          a LEGACY path from when the images were bundled in public/;
//                          resolves to the bucket object `legacy/<slot>.png`
//   data:image/(png|jpeg|webp);base64,… | https://…
//                          decoded in place / fetched from our own storage only; either
//                          way capped at 2 MB, flattened to JPEG and fitted like an upload
//   '' (blank)             no signature

import type { DdoSignatoryVisibility } from '@/lib/ddo/print-groups'
import type { DdoSignatories } from '@/lib/ddo/types'

export const SIGNATURE_SLOTS = [
  'ddo-president',
  'ddo-ops-manager',
  'ddo-custodian',
  'ddo-admin-officer',
  'ao-approver',
  'ao-preparer',
] as const

export type SignatureSlot = (typeof SIGNATURE_SLOTS)[number]

export const SIGNATURE_BUCKET = 'signatures'
export const SIGNATURE_REF_PREFIX = 'sig:'

/** app_settings key → slot. */
export const SIGNATURE_SETTING_SLOTS = {
  ddo_president_signature_url: 'ddo-president',
  ddo_ops_manager_signature_url: 'ddo-ops-manager',
  ddo_custodian_signature_url: 'ddo-custodian',
  ddo_admin_officer_signature_url: 'ddo-admin-officer',
  assignment_order_approver_signature_url: 'ao-approver',
  assignment_order_preparer_signature_url: 'ao-preparer',
} as const satisfies Record<string, SignatureSlot>

export type SignatureSettingKey = keyof typeof SIGNATURE_SETTING_SLOTS

/** slot → app_settings key (the inverse of SIGNATURE_SETTING_SLOTS). */
export const SIGNATURE_SLOT_SETTING_KEYS = {
  'ddo-president': 'ddo_president_signature_url',
  'ddo-ops-manager': 'ddo_ops_manager_signature_url',
  'ddo-custodian': 'ddo_custodian_signature_url',
  'ddo-admin-officer': 'ddo_admin_officer_signature_url',
  'ao-approver': 'assignment_order_approver_signature_url',
  'ao-preparer': 'assignment_order_preparer_signature_url',
} as const satisfies Record<SignatureSlot, SignatureSettingKey>

/** DDO snapshot signatory field → slot. */
export const DDO_SIGNATORY_FIELD_SLOTS = {
  presidentSignatureUrl: 'ddo-president',
  opsManagerSignatureUrl: 'ddo-ops-manager',
  custodianSignatureUrl: 'ddo-custodian',
  adminOfficerSignatureUrl: 'ddo-admin-officer',
} as const satisfies Record<string, SignatureSlot>

export type DdoSignatoryField = keyof typeof DDO_SIGNATORY_FIELD_SLOTS

/** A stored ref plus the role it signs for. */
export type SignatureEntry = { ref: string; slot: SignatureSlot }

/** Resolved images for a page, keyed by `signatureKey(slot, ref)`; values are data URLs. */
export type SignatureImages = Record<string, string>

/** Is `ref` an upload reference (`sig:<object path>`)? */
export function isSignatureRef(ref: string): boolean {
  return (ref ?? '').trim().startsWith(SIGNATURE_REF_PREFIX)
}

/** The bucket object path inside a `sig:` ref (no validation — see `isSafeSignaturePath`). */
export function signatureRefPath(ref: string): string {
  return (ref ?? '').trim().slice(SIGNATURE_REF_PREFIX.length)
}

/** `sig:<path>` for a bucket object path. */
export function toSignatureRef(objectPath: string): string {
  return `${SIGNATURE_REF_PREFIX}${objectPath}`
}

// One path segment: ASCII letters, digits, '.', '_' and '-', starting with a letter or digit
// (so neither '.' nor '..' can match, and a '%' or any look-alike character never does).
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SIGNATURE_FILE_RE = /\.(?:png|jpe?g|webp)$/i
const MAX_SIGNATURE_PATH_LENGTH = 200

/**
 * An object path we are willing to read from the bucket — a strict ALLOWLIST, because the
 * resolver reads with the service role (every bucket) and a ref is a stored string, never
 * trusted: one or more segments joined by single '/', each segment ASCII
 * [A-Za-z0-9][A-Za-z0-9._-]* (no '%', so no percent-encoded '.' or '/'; no backslash, space,
 * control or look-alike character; no empty segment, so no leading / trailing / doubled
 * slash), no '..' anywhere, <= 200 chars, ending in .png / .jpg / .jpeg / .webp.
 * `<slot>/<uuid>.<ext>` and `legacy/<slot>.png` pass. The path is NEVER decoded here or
 * by the caller: what is checked is exactly what is downloaded.
 */
export function isSafeSignaturePath(objectPath: string): boolean {
  if (typeof objectPath !== 'string') return false
  if (objectPath.length === 0 || objectPath.length > MAX_SIGNATURE_PATH_LENGTH) return false
  if (objectPath.includes('..')) return false
  const segments = objectPath.split('/')
  if (!segments.every((seg) => PATH_SEGMENT_RE.test(seg))) return false
  return SIGNATURE_FILE_RE.test(segments[segments.length - 1])
}

/** Is `value` one of the known slots? (A slot reaches storage through `legacyObjectPath`.) */
export function isSignatureSlot(value: unknown): value is SignatureSlot {
  return typeof value === 'string' && (SIGNATURE_SLOTS as readonly string[]).includes(value)
}

// The folders the images used to be bundled in (public/ddo, public/signatures); one
// image file directly inside.
const LEGACY_PUBLIC_RE = /^\/?(?:ddo|signatures)\/[^/]+\.(?:png|jpe?g|webp)$/i
// public/ddo/banner.png is the letterhead, not a signature: it stays bundled.
const BANNER_RE = /^\/?ddo\/banner\.[a-z]+$/i

/** A path that used to point at a bundled signature image (`/ddo/x.png`,
 *  `ddo/x.png`, `/signatures/x.png`, `signatures/x.png`), banner excluded. */
export function isLegacyPublicSignaturePath(ref: string): boolean {
  const r = (ref ?? '').trim()
  if (!LEGACY_PUBLIC_RE.test(r)) return false
  return !BANNER_RE.test(r)
}

/** The bucket object a slot's legacy paths resolve to (uploaded by the owner). */
export function legacyObjectPath(slot: SignatureSlot): string {
  return `legacy/${slot}.png`
}

/** Key of a resolved image in a `SignatureImages` map. */
export function signatureKey(slot: SignatureSlot, ref: string): string {
  return `${slot}|${ref}`
}

/** The resolved data URL for a stored ref, or null when blank / unresolved. */
export function lookupSignatureImage(
  images: SignatureImages | null | undefined,
  slot: SignatureSlot,
  ref: string | null | undefined,
): string | null {
  const r = (ref ?? '').trim()
  if (!r) return null
  return images?.[signatureKey(slot, r)] ?? null
}

/** The non-blank signature refs of a DDO's four signatories, tagged with their slots.
 *  Hidden additional signatories are left out — they never print. */
export function ddoSignatoryEntries(
  s: Pick<DdoSignatories, DdoSignatoryField>,
  visibility?: DdoSignatoryVisibility,
): SignatureEntry[] {
  const out: SignatureEntry[] = []
  for (const field of Object.keys(DDO_SIGNATORY_FIELD_SLOTS) as DdoSignatoryField[]) {
    if (field === 'custodianSignatureUrl' && visibility?.showCustodian === false) continue
    if (field === 'adminOfficerSignatureUrl' && visibility?.showAdminOfficer === false) continue
    const ref = (s[field] ?? '').trim()
    if (ref) out.push({ ref, slot: DDO_SIGNATORY_FIELD_SLOTS[field] })
  }
  return out
}
