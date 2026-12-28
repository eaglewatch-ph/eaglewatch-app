// lib/employees/document-file.ts
//
// Client-safe (no server imports) constants + pure helpers shared by every
// surface that attaches a scanned file to an `employee_document_records` row:
// the single-record dialog, the bulk-attach dialog, and the server-side
// validation in `lib/employees/documents.ts`.
//
// The limits deliberately MIRROR the guard/supervisor renewal path
// (`lib/doc201/renewal-submit.ts`) — the same admin reviews both, the same
// bucket stores both, and the `employee-documents` bucket now enforces the
// same ceiling in Postgres (migration `..._document_bucket_limits.sql`), so a
// third set of numbers here would just be a way for the three to drift apart.

export const DOCUMENT_MAX_FILE_BYTES = 10 * 1024 * 1024 // 10 MB

/** Most scans one "download selected as one PDF" may hold (201 Files tab + its route). */
export const COMBINED_PDF_MAX_FILES = 40

export const DOCUMENT_ALLOWED_MIME: ReadonlySet<string> = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
])

/** `accept` attribute for a document-scan file input — same list as the bucket. */
export const DOCUMENT_FILE_ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp,image/heic,image/heif'

/** True when this pick should go through client-side image compression.
 *  Checks the extension too: iOS in-app webviews often leave `type` empty on HEIC. */
export function isCompressibleScan(file: { type: string; name: string }): boolean {
  return file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name)
}

/** Strip path-illegal characters from an uploaded filename. */
export function sanitizeDocumentFileName(name: string): string {
  return (
    name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '') || 'file'
  )
}

/**
 * Storage object key for a document scan. The `${employeeId}/` prefix is not
 * cosmetic — `upsertDocumentRecord` / `attachDocumentFile` reject any path that
 * doesn't start with it, so one employee's record can never be pointed at
 * another employee's scan.
 */
export function buildDocumentObjectKey(
  employeeId: string, documentTypeId: string, fileName: string,
): string {
  return `${employeeId}/${documentTypeId}/${crypto.randomUUID()}-${sanitizeDocumentFileName(fileName)}`
}

/** Client-side pre-flight, mirroring the server checks so the user learns at
 *  pick time instead of after a wasted upload. */
export function validateDocumentFile(
  file: { type: string; size: number },
): { ok: true } | { ok: false; error: string } {
  if (file.size > DOCUMENT_MAX_FILE_BYTES) {
    return { ok: false, error: 'File is larger than 10 MB. Try a photo instead of a PDF, or a smaller file.' }
  }
  if (!DOCUMENT_ALLOWED_MIME.has(file.type)) {
    return { ok: false, error: 'Only PDF or image files (JPG, PNG, WebP, HEIC) are accepted.' }
  }
  return { ok: true }
}

// ---------------------------------------------------------------- type guess

/** The ten seeded `document_types.key` values (see the seed block in
 *  `20260605211001_document_register.sql`). A guess only ever returns one of
 *  these; the caller maps the key to the type row's id. */
export const DOCUMENT_TYPE_KEYS = [
  'security_license', 'firearms_license', 'nbi_clearance', 'police_clearance',
  'barangay_clearance', 'drug_test', 'neuro_psych', 'chest_xray',
  'medical_cert', 'training_sbr',
] as const

export type DocumentTypeKey = (typeof DOCUMENT_TYPE_KEYS)[number]

/** Normalize a filename to ` token token ` form: extension dropped, everything
 *  non-alphanumeric collapsed to single spaces, padded so whole-word matching
 *  is a plain `includes`. */
function normalizeFileName(name: string): string {
  const base = name.replace(/\.[^/.]+$/, '')
  const flat = base.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()
  return ` ${flat} `
}

// Ordered most-specific-first: the FIRST rule that matches wins, so a scan
// named "chest xray medical.jpg" lands on chest_xray rather than medical_cert.
// `words` match as whole tokens (short acronyms like "ape" would otherwise hit
// "tape"/"shape"); `contains` match as raw substrings (so "neuropsych" written
// as one word still resolves).
const GUESS_RULES: ReadonlyArray<{ key: DocumentTypeKey; words?: string[]; contains?: string[] }> = [
  { key: 'security_license', words: ['sg license'], contains: ['lesc', 'sosia', 'security license', 'security lic', 'license to exercise'] },
  { key: 'firearms_license', words: ['fal', 'ltopf'], contains: ['firearm', 'gun license'] },
  { key: 'nbi_clearance', words: ['nbi'] },
  { key: 'barangay_clearance', words: ['brgy'], contains: ['barangay'] },
  { key: 'police_clearance', words: ['pnp'], contains: ['police'] },
  { key: 'drug_test', contains: ['drug'] },
  { key: 'neuro_psych', words: ['npe'], contains: ['neuro', 'psych'] },
  { key: 'chest_xray', words: ['cxr', 'x ray'], contains: ['xray', 'chest'] },
  { key: 'medical_cert', words: ['ape'], contains: ['medical', 'med cert', 'physical exam', 'annual physical', 'fit to work'] },
  { key: 'training_sbr', contains: ['sbr', 'training', 'basic security', 'refresher'] },
]

/**
 * Best-effort `document_types.key` for an uploaded filename, or null when
 * nothing matches. Only ever a PRE-SELECTION — every bulk-attach row still
 * shows an editable document-type dropdown, because the cost of a wrong guess
 * (a scan filed under the wrong type) is much higher than the cost of picking
 * from a dropdown.
 */
export function guessDocumentTypeKey(fileName: string): DocumentTypeKey | null {
  const norm = normalizeFileName(fileName)
  if (norm.trim() === '') return null
  for (const rule of GUESS_RULES) {
    for (const w of rule.words ?? []) {
      if (norm.includes(` ${w} `)) return rule.key
    }
    for (const c of rule.contains ?? []) {
      if (norm.includes(c)) return rule.key
    }
  }
  return null
}
