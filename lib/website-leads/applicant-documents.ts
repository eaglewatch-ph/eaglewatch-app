// lib/website-leads/applicant-documents.ts
// Pure helpers for applicant self-service document uploads (PR6d-4). No IO.

export const MAX_DOC_BYTES = 5 * 1024 * 1024 // 5 MB — must match the bucket file_size_limit

export const ALLOWED_DOC_MIME = new Set<string>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
])

/**
 * The fixed set of applicant document slots a Selected applicant can upload.
 * Single-file slots (max 1) plus the multi-file Training slot (max 5).
 * `en`/`fil` are the slot labels for the bilingual status page.
 */
export const APPLICANT_DOC_TYPES = [
  { key: 'security_license',   max: 1, en: 'Security License',   fil: 'Security License' },
  { key: 'nbi_clearance',      max: 1, en: 'NBI Clearance',      fil: 'NBI Clearance' },
  { key: 'police_clearance',   max: 1, en: 'Police Clearance',   fil: 'Police Clearance' },
  { key: 'barangay_clearance', max: 1, en: 'Barangay Clearance', fil: 'Barangay Clearance' },
  { key: 'neuro',              max: 1, en: 'Neuro Exam',         fil: 'Neuro Exam' },
  { key: 'drugtest',           max: 1, en: 'Drug Test',          fil: 'Drug Test' },
  { key: 'training',           max: 5, en: 'Training Files',     fil: 'Training Files' },
] as const

export type ApplicantDocType = (typeof APPLICANT_DOC_TYPES)[number]['key']

const DOC_TYPE_MAX: Record<string, number> = Object.fromEntries(
  APPLICANT_DOC_TYPES.map((t) => [t.key, t.max]),
)

/** Total cap across all slots (defence-in-depth): 6×1 + 5 = 11. */
export const MAX_TOTAL_DOCS = APPLICANT_DOC_TYPES.reduce((n, t) => n + t.max, 0)

export function isApplicantDocType(v: unknown): v is ApplicantDocType {
  return typeof v === 'string' && v in DOC_TYPE_MAX
}

export function maxForDocType(type: ApplicantDocType): number {
  return DOC_TYPE_MAX[type] ?? 1
}

/** Label for a slot in the chosen language; falls back to the key. */
export function docTypeLabel(type: string, lang: 'en' | 'fil'): string {
  const t = APPLICANT_DOC_TYPES.find((x) => x.key === type)
  return t ? t[lang] : type
}

export type UploadValidationInput = {
  type: string
  name: string
  contentType: string
  size: number
  existingCountForType: number
}

export type UploadValidationResult =
  | { ok: true }
  | {
      ok: false
      error: 'invalid_type' | 'unsupported_type' | 'too_large' | 'too_many' | 'empty_file'
    }

export function validateUploadRequest(input: UploadValidationInput): UploadValidationResult {
  if (!isApplicantDocType(input.type)) return { ok: false, error: 'invalid_type' }
  if (input.existingCountForType >= maxForDocType(input.type)) return { ok: false, error: 'too_many' }
  if (!ALLOWED_DOC_MIME.has(input.contentType)) return { ok: false, error: 'unsupported_type' }
  if (!Number.isFinite(input.size) || input.size <= 0) return { ok: false, error: 'empty_file' }
  if (input.size > MAX_DOC_BYTES) return { ok: false, error: 'too_large' }
  return { ok: true }
}

/** Lowercase, accent-stripped, hyphen-slugged base name + preserved extension. Never path-traverses. */
export function safeDocFilename(raw: string): string {
  const cleaned = (raw ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '') // strip accents
  // Detect a real file extension: dot + 1-8 alphanumeric chars at the very end of the string.
  // This avoids treating path-traversal dots (../../) as an extension separator.
  const extMatch = cleaned.match(/\.([a-zA-Z0-9]{1,8})$/)
  const rawExt = extMatch ? extMatch[1] : ''
  const rawName = extMatch ? cleaned.slice(0, cleaned.length - extMatch[0].length) : cleaned
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const name = slug(rawName) || 'file'
  const ext = slug(rawExt)
  return ext ? `${name}.${ext}` : name
}

/** `<applicationId>/<type>/<rand>-<safeName>` — always under the application's own prefix. */
export function buildDocPath(
  applicationId: string,
  type: ApplicantDocType,
  rawName: string,
  rand: string,
): string {
  return `${applicationId}/${type}/${rand}-${safeDocFilename(rawName)}`
}

/** Count documents grouped by their slot type (unknown/legacy types bucket under 'other'). */
export function countDocsByType(
  documents: { type?: unknown }[] | null | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const d of documents ?? []) {
    const t = isApplicantDocType(d?.type) ? (d.type as string) : 'other'
    counts[t] = (counts[t] ?? 0) + 1
  }
  return counts
}
