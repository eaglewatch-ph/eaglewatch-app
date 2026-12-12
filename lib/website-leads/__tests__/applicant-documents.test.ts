import { describe, it, expect } from 'vitest'
import {
  ALLOWED_DOC_MIME,
  MAX_DOC_BYTES,
  MAX_TOTAL_DOCS,
  APPLICANT_DOC_TYPES,
  isApplicantDocType,
  maxForDocType,
  docTypeLabel,
  validateUploadRequest,
  safeDocFilename,
  buildDocPath,
  countDocsByType,
} from '../applicant-documents'

describe('applicant-documents pure helpers', () => {
  it('exposes the seven document slots with Training allowing five', () => {
    const keys = APPLICANT_DOC_TYPES.map((t) => t.key)
    expect(keys).toEqual([
      'security_license', 'nbi_clearance', 'police_clearance',
      'barangay_clearance', 'neuro', 'drugtest', 'training',
    ])
    expect(maxForDocType('training')).toBe(5)
    expect(maxForDocType('security_license')).toBe(1)
    expect(MAX_TOTAL_DOCS).toBe(11) // 6 single + 5 training
  })

  it('validates document type membership', () => {
    expect(isApplicantDocType('nbi_clearance')).toBe(true)
    expect(isApplicantDocType('training')).toBe(true)
    expect(isApplicantDocType('passport')).toBe(false)
    expect(isApplicantDocType(123)).toBe(false)
  })

  it('accepts a valid pdf for a single slot when empty', () => {
    const r = validateUploadRequest({ type: 'security_license', name: 'lic.pdf', contentType: 'application/pdf', size: 1024, existingCountForType: 0 })
    expect(r.ok).toBe(true)
  })

  it('rejects an unknown document type', () => {
    const r = validateUploadRequest({ type: 'passport', name: 'p.pdf', contentType: 'application/pdf', size: 10, existingCountForType: 0 })
    expect(r).toEqual({ ok: false, error: 'invalid_type' })
  })

  it('rejects a disallowed mime type', () => {
    const r = validateUploadRequest({ type: 'neuro', name: 'x.exe', contentType: 'application/x-msdownload', size: 10, existingCountForType: 0 })
    expect(r).toEqual({ ok: false, error: 'unsupported_type' })
  })

  it('rejects a file over the size cap', () => {
    const r = validateUploadRequest({ type: 'drugtest', name: 'big.pdf', contentType: 'application/pdf', size: MAX_DOC_BYTES + 1, existingCountForType: 0 })
    expect(r).toEqual({ ok: false, error: 'too_large' })
  })

  it('enforces the per-type cap: a single slot rejects a second file', () => {
    const r = validateUploadRequest({ type: 'police_clearance', name: 'a.pdf', contentType: 'application/pdf', size: 10, existingCountForType: 1 })
    expect(r).toEqual({ ok: false, error: 'too_many' })
  })

  it('allows up to five Training files but rejects the sixth', () => {
    expect(validateUploadRequest({ type: 'training', name: 't.pdf', contentType: 'application/pdf', size: 10, existingCountForType: 4 }).ok).toBe(true)
    expect(validateUploadRequest({ type: 'training', name: 't.pdf', contentType: 'application/pdf', size: 10, existingCountForType: 5 }))
      .toEqual({ ok: false, error: 'too_many' })
  })

  it('rejects empty/zero-byte files', () => {
    expect(validateUploadRequest({ type: 'neuro', name: 'a.pdf', contentType: 'application/pdf', size: 0, existingCountForType: 0 }))
      .toEqual({ ok: false, error: 'empty_file' })
  })

  it('sanitizes filenames to a safe slug with extension preserved', () => {
    expect(safeDocFilename('My CV (final)!.pdf')).toBe('my-cv-final.pdf')
    expect(safeDocFilename('../../etc/passwd')).toBe('etc-passwd')
    expect(safeDocFilename('résumé.PNG')).toBe('resume.png')
    expect(safeDocFilename('')).toBe('file')
  })

  it('builds a path under the application id + type prefix with the injected random token', () => {
    const p = buildDocPath('app-123', 'nbi_clearance', 'My Clearance.pdf', 'rand9')
    expect(p).toBe('app-123/nbi_clearance/rand9-my-clearance.pdf')
  })

  it('counts documents grouped by type', () => {
    const docs = [
      { type: 'training' }, { type: 'training' }, { type: 'nbi_clearance' }, { type: 'mystery' },
    ]
    expect(countDocsByType(docs)).toEqual({ training: 2, nbi_clearance: 1, other: 1 })
    expect(countDocsByType(undefined)).toEqual({})
  })

  it('provides bilingual slot labels', () => {
    expect(docTypeLabel('training', 'en')).toBe('Training Files')
    expect(docTypeLabel('security_license', 'fil')).toBe('Security License')
    expect(docTypeLabel('unknown', 'en')).toBe('unknown')
  })

  it('exposes the allowlist + cap constants', () => {
    expect(ALLOWED_DOC_MIME.has('application/pdf')).toBe(true)
    expect(ALLOWED_DOC_MIME.has('image/jpeg')).toBe(true)
    expect(MAX_DOC_BYTES).toBe(5 * 1024 * 1024)
  })
})
