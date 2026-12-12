// The stored form of a movement attachment (PR #1533 part A, supabase/migrations/20261019122100_movement_documents_private.sql).
//
//   private  `movement-documents/<key>`   a file in the PRIVATE bucket; shown only through app/api/movements/attachment/route.ts
//   legacy   a public photos URL           rows written before part A and until the owner-run move script rewrites them
//
// A bare key is neither: it is never stored (the database trigger refuses it), so it parses as 'unknown'.
// Key layouts (the bucket's INSERT policy enforces them): guard-movements/<slot>/<uid>/<ts>-<id>.<ext> for movements and 3rd-day
// proofs, ias/<uid>/<ts>-<id>.<ext> for the IAS guard explanation.

export const MOVEMENT_DOCUMENTS_BUCKET = 'movement-documents'
export const PRIVATE_REF_PREFIX = `${MOVEMENT_DOCUMENTS_BUCKET}/`

/** Every column that can hold a movement-documents reference. Parity with the SQL registry: attachment-ref.test.ts. */
export const ATTACHMENT_COLUMNS = {
  guard_movement_reports: {
    scalar: [
      'ml_birth_cert_url', 'pl_marriage_cert_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'vl_proof_ticket_url',
      'awol_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'tl_attachment_url', 'rbtd_attachment_url',
      'scr_texted_attachment_url', 'scr_called_attachment_url', 'scr_proof_attachment_url',
      'rbtd_texted_attachment_url', 'rbtd_called_attachment_url', 'rbtd_proof_attachment_url',
      'rbtd_guard_explanation_url', 'rbtd_atd_attachment_url',
    ],
    array: ['photo_urls'],
  },
  leave_3rd_day_status: { scalar: ['attachment_url'], array: [] },
  ias_records: { scalar: ['guard_explanation_url'], array: [] },
} as const

export type MovementAttachmentColumn =
  | (typeof ATTACHMENT_COLUMNS.guard_movement_reports.scalar)[number]
  | (typeof ATTACHMENT_COLUMNS.guard_movement_reports.array)[number]

/** The columns of guard_movement_reports the viewing route accepts as ?col= (anything else is a 400). */
export const MOVEMENT_ATTACHMENT_COLS: readonly string[] = [
  ...ATTACHMENT_COLUMNS.guard_movement_reports.scalar,
  ...ATTACHMENT_COLUMNS.guard_movement_reports.array,
]

/** Scope of a column: 'movement' = guard_movement_reports + leave_3rd_day_status, 'ias' = ias_records (SQL: movement_document_ref_owned_by). */
export type AttachmentScope = 'movement' | 'ias'

export type AttachmentRef =
  | { kind: 'private'; key: string }                 // the RAW key, never decoded
  | { kind: 'legacy'; path: string; url: string }    // path = the RAW path after /photos/; the stored host is NEVER used
  | { kind: 'invalid'; value: string }

// MUST match movement_ref_parse() in 20261019122100 exactly; lib/movements/attachment-ref.fixture.json is run through both.
// Nothing is trimmed or decoded. Whole reference limited to URL-safe characters (no whitespace, control, non-ASCII, '?', '#', backslash);
// no empty / '.' / '..' path segment; a legacy path also carries no encoded dot, slash, backslash or NUL.
const SAFE_CHARS = /^[A-Za-z0-9._~%!$&'()*+,;=:@/-]+$/
const BAD_SEGMENT = /(^|\/)\.{0,2}(\/|$)/
const LEGACY_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/storage\/v1\/object\/(?:public\/)?photos\/(.+)$/
const ENCODED_SEPARATOR = /%(2e|2f|5c|00)/i

/** null for an empty value; otherwise which stored form it is ('invalid' = reject, never display, never redirect). */
export function parseAttachmentRef(value: string | null | undefined): AttachmentRef | null {
  if (typeof value !== 'string' || value === '') return null
  const invalid: AttachmentRef = { kind: 'invalid', value }
  if (!SAFE_CHARS.test(value)) return invalid
  if (value.startsWith(PRIVATE_REF_PREFIX) && value.length > PRIVATE_REF_PREFIX.length) {
    const key = value.slice(PRIVATE_REF_PREFIX.length)
    return BAD_SEGMENT.test(key) ? invalid : { kind: 'private', key }
  }
  const m = LEGACY_URL.exec(value)
  if (m) {
    const path = m[1]
    return BAD_SEGMENT.test(path) || ENCODED_SEPARATOR.test(path) ? invalid : { kind: 'legacy', path, url: value }
  }
  return invalid
}

/** A public photos URL (what the movement columns held before part A). */
export function isLegacyUrl(value: string | null | undefined): boolean {
  return parseAttachmentRef(value)?.kind === 'legacy'
}

/** Is a parsed reference inside its column's namespace? (SQL: the prefixes in movement_document_ref_owned_by; the route 404s a mismatch.)
 *  `moved` also admits the key a MOVED IAS object keeps (discipline/ias_guard_explanation/..., the move script copies names byte-for-byte). */
export function inScope(p: AttachmentRef | null, scope: AttachmentScope, moved = false): boolean {
  if (!p || p.kind === 'invalid') return false
  const starts = (v: string, prefixes: string[]) => prefixes.some((x) => v.startsWith(x))
  if (p.kind === 'private') {
    return scope === 'ias' ? starts(p.key, moved ? ['ias/', 'discipline/ias_guard_explanation/'] : ['ias/']) : p.key.startsWith('guard-movements/')
  }
  return scope === 'ias' ? p.path.startsWith('discipline/ias_guard_explanation/') : p.path.startsWith('guard-movements/')
}

/** The public photos URL of a legacy reference on the project's OWN origin (never the stored host: no open redirect). */
export function ownPublicPhotosUrl(ownOrigin: string, p: { path: string }): string {
  return `${ownOrigin.replace(/\/+$/, '')}/storage/v1/object/public/photos/${p.path}`
}

/** The stored reference of an object key of the private bucket. */
export function privateRef(key: string): string {
  return `${PRIVATE_REF_PREFIX}${key}`
}

export function isPrivateRef(value: string | null | undefined): boolean {
  return parseAttachmentRef(value)?.kind === 'private'
}

/** The object key inside the private bucket of an `ias/<uid>/…` upload made by `uid` (setIasGuardExplanation's ownership check). */
export function isOwnIasRef(value: string | null | undefined, uid: string): boolean {
  const p = parseAttachmentRef(value)
  if (p?.kind !== 'private') return false
  const parts = p.key.split('/')
  return parts.length === 3 && parts[0] === 'ias' && parts[1] === uid && parts[2].length > 0
}

// ---- viewing-route URLs (the readers' only way to a private file) ------------------------------------------------------------------

export const ATTACHMENT_ROUTE = '/api/movements/attachment'

/** A movement's attachment: a scalar column, or element `index` of photo_urls. Relative; pass `origin` for an absolute link (exports). */
export function movementAttachmentHref(movementId: string, col: string, index?: number, origin = ''): string {
  const q = new URLSearchParams({ m: movementId, col })
  if (index !== undefined) q.set('i', String(index))
  return `${origin}${ATTACHMENT_ROUTE}?${q.toString()}`
}

/** A persisted 3rd-day child's attachment (the route checks the child AND its parent movement). */
export function thirdDayAttachmentHref(thirdDayId: string, origin = ''): string {
  return `${origin}${ATTACHMENT_ROUTE}?${new URLSearchParams({ t: thirdDayId }).toString()}`
}

/** The IAS record's guard explanation. */
export function iasAttachmentHref(iasId: string, origin = ''): string {
  return `${origin}${ATTACHMENT_ROUTE}?${new URLSearchParams({ ias: iasId }).toString()}`
}

/** The file name of a stored reference, for "Attached: <name>" lines (private keys and legacy URLs alike). */
export function attachmentFileName(value: string | null | undefined): string {
  const p = parseAttachmentRef(value)
  const raw = p?.kind === 'private' ? p.key : p?.kind === 'legacy' ? p.url : (p?.value ?? '')
  const last = raw.split('?')[0].split('/').pop() || 'attachment'
  try { return decodeURIComponent(last) } catch { return last }
}

/** The viewing link of a stored column value, or null when the column is empty (or the row id is not known yet).
 *  What the forms' "existing attachment" links use: the stored value itself is never an href. */
export function storedAttachmentHref(movementId: string | null | undefined, col: string, stored: unknown, index?: number): string | null {
  if (typeof stored !== 'string' || stored === '' || !movementId) return null
  return movementAttachmentHref(movementId, col, index)
}
