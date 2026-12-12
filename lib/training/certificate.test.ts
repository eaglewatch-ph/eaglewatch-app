import { describe, it, expect } from 'vitest'
import {
  moduleCertSerial,
  curriculumCertSerial,
  certValidity,
  curriculumValidUntil,
  fmtCertDate,
  certFilename,
} from './certificate'

const DAY = 24 * 60 * 60 * 1000

describe('moduleCertSerial', () => {
  it('derives a stable serial from the completion id + cycle', () => {
    expect(moduleCertSerial('3f2a1b9c-1111-2222-3333-444455556666', 2)).toBe('EW-TC-3F2A1B9C-C2')
  })
  it('changes when the cycle changes (recert reissue)', () => {
    const id = '3f2a1b9c-1111-2222-3333-444455556666'
    expect(moduleCertSerial(id, 1)).not.toBe(moduleCertSerial(id, 2))
  })
  it('changes when the completion id changes (a recert creates a new row)', () => {
    expect(moduleCertSerial('aaaaaaaa-0000-0000-0000-000000000000', 2))
      .not.toBe(moduleCertSerial('bbbbbbbb-0000-0000-0000-000000000000', 2))
  })
})

describe('curriculumCertSerial', () => {
  it('derives a stable serial from the enrollment id', () => {
    expect(curriculumCertSerial('a1b2c3d4-9999-8888-7777-666655554444')).toBe('EW-TCC-A1B2C3D4')
  })
})

describe('certValidity', () => {
  const now = Date.parse('2026-06-23T00:00:00Z')
  it('non-recurring (null) → Valid · no expiry', () => {
    expect(certValidity(null, now)).toEqual({ state: 'none', label: 'Valid · no expiry', tone: 'emerald' })
  })
  it('comfortably in-window → Valid', () => {
    const v = certValidity(new Date(now + 60 * DAY).toISOString(), now)
    expect(v.state).toBe('up_to_date'); expect(v.label).toBe('Valid'); expect(v.tone).toBe('emerald')
  })
  it('within 14 days → Expiring soon', () => {
    const v = certValidity(new Date(now + 5 * DAY).toISOString(), now)
    expect(v.state).toBe('due_soon'); expect(v.label).toBe('Expiring soon'); expect(v.tone).toBe('amber')
  })
  it('past due → Expired', () => {
    const v = certValidity(new Date(now - 1 * DAY).toISOString(), now)
    expect(v.state).toBe('overdue'); expect(v.label).toBe('Expired'); expect(v.tone).toBe('red')
  })
})

describe('curriculumValidUntil', () => {
  it('returns the earliest non-null due date', () => {
    expect(curriculumValidUntil(['2026-12-01T00:00:00Z', '2026-09-01T00:00:00Z', null]))
      .toBe('2026-09-01T00:00:00Z')
  })
  it('returns null when no member recurs', () => {
    expect(curriculumValidUntil([null, null])).toBeNull()
    expect(curriculumValidUntil([])).toBeNull()
  })
})

describe('fmtCertDate', () => {
  it('formats a timestamp in Asia/Manila', () => {
    expect(fmtCertDate('2026-06-21T18:00:00Z')).toBe('Jun 22, 2026') // 02:00 PHT next day
  })
  it('null → em dash', () => {
    expect(fmtCertDate(null)).toBe('—')
  })
})

describe('certFilename', () => {
  it('builds a safe filename, stripping path separators', () => {
    expect(certFilename('Module 3 / Fire', 'Juan Dela Cruz', 'EW-TC-ABC-C1'))
      .toBe('Certificate - Juan Dela Cruz - Module 3 - Fire - EW-TC-ABC-C1.pdf')
  })
})
