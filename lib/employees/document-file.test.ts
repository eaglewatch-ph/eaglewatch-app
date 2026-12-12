import { describe, it, expect } from 'vitest'
import {
  guessDocumentTypeKey,
  sanitizeDocumentFileName,
  validateDocumentFile,
  isCompressibleScan,
  DOCUMENT_TYPE_KEYS,
  DOCUMENT_MAX_FILE_BYTES,
} from './document-file'

describe('guessDocumentTypeKey', () => {
  it('matches every seeded document type from a plausible filename', () => {
    const cases: Array<[string, string]> = [
      ['NBI Clearance 2026.pdf', 'nbi_clearance'],
      ['police-clearance-santos.jpg', 'police_clearance'],
      ['LESC_2027.pdf', 'security_license'],
      ['Barangay Clearance.png', 'barangay_clearance'],
      ['drug test result.pdf', 'drug_test'],
      ['neuro psych exam.pdf', 'neuro_psych'],
      ['APE 2026.jpg', 'medical_cert'],
      ['chest xray PA.jpg', 'chest_xray'],
      ['firearms license.pdf', 'firearms_license'],
      ['SBR certificate.pdf', 'training_sbr'],
    ]
    for (const [name, key] of cases) {
      expect(guessDocumentTypeKey(name), name).toBe(key)
    }
    // Every seeded key is reachable — a rule can't silently rot out.
    expect(new Set(cases.map(([, k]) => k)).size).toBe(DOCUMENT_TYPE_KEYS.length)
  })

  it('tolerates the guard-code / date noise real filenames carry', () => {
    expect(guessDocumentTypeKey('EW-1234_NBI_2026-08-24.jpeg')).toBe('nbi_clearance')
    expect(guessDocumentTypeKey('IMG_20260824_brgy.jpg')).toBe('barangay_clearance')
    expect(guessDocumentTypeKey('scan (1) - Neuropsych.PDF')).toBe('neuro_psych')
    expect(guessDocumentTypeKey('SECURITY LICENSE - DELA CRUZ.pdf')).toBe('security_license')
  })

  it('returns null rather than guessing wrong on an unrecognisable name', () => {
    expect(guessDocumentTypeKey('IMG_4821.jpg')).toBeNull()
    expect(guessDocumentTypeKey('scan.pdf')).toBeNull()
    expect(guessDocumentTypeKey('')).toBeNull()
    expect(guessDocumentTypeKey('.pdf')).toBeNull()
  })

  it('does not let a short acronym match inside an unrelated word', () => {
    // "ape" inside "tape"/"shape", "nbi" inside "unbiased" — whole-word only.
    expect(guessDocumentTypeKey('tape shape.jpg')).toBeNull()
    expect(guessDocumentTypeKey('unbiased notes.pdf')).toBeNull()
  })

  it('prefers the more specific type when two could match', () => {
    // chest_xray is checked before medical_cert
    expect(guessDocumentTypeKey('chest xray medical.jpg')).toBe('chest_xray')
    // "security guard" must not read as "security license"
    expect(guessDocumentTypeKey('NBI security guard copy.pdf')).toBe('nbi_clearance')
  })
})

describe('sanitizeDocumentFileName', () => {
  it('strips path-illegal characters and collapses separators', () => {
    expect(sanitizeDocumentFileName('NBI Clearance (1).pdf')).toBe('NBI_Clearance_1_.pdf')
    expect(sanitizeDocumentFileName('../../etc/passwd')).toBe('.._.._etc_passwd')
  })

  it('never returns an empty key segment', () => {
    expect(sanitizeDocumentFileName('')).toBe('file')
    expect(sanitizeDocumentFileName('///')).toBe('file')
  })
})

describe('validateDocumentFile', () => {
  it('accepts a compressed scan', () => {
    expect(validateDocumentFile({ type: 'image/jpeg', size: 900_000 })).toEqual({ ok: true })
    expect(validateDocumentFile({ type: 'application/pdf', size: 2_000_000 })).toEqual({ ok: true })
  })

  it('rejects oversized files and unsupported types', () => {
    expect(validateDocumentFile({ type: 'image/jpeg', size: DOCUMENT_MAX_FILE_BYTES + 1 }).ok).toBe(false)
    expect(validateDocumentFile({ type: 'application/msword', size: 1000 }).ok).toBe(false)
    expect(validateDocumentFile({ type: '', size: 1000 }).ok).toBe(false)
  })
})

describe('isCompressibleScan', () => {
  it('catches HEIC by extension when the browser leaves type empty', () => {
    expect(isCompressibleScan({ type: '', name: 'IMG_0001.HEIC' })).toBe(true)
    expect(isCompressibleScan({ type: 'image/jpeg', name: 'a.jpg' })).toBe(true)
    expect(isCompressibleScan({ type: 'application/pdf', name: 'a.pdf' })).toBe(false)
  })
})
