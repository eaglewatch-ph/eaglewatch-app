import { describe, it, expect } from 'vitest'
import { fileKindOf, validateUpload, autoTagFromFilename, dmcTypeLabel } from '@/lib/manhour/documents'

describe('fileKindOf', () => {
  it('maps extensions', () => {
    expect(fileKindOf('Jan DMC.pdf')).toBe('pdf')
    expect(fileKindOf('inoza.XLS')).toBe('xls')
    expect(fileKindOf('roster.xlsx')).toBe('xlsx')
    expect(fileKindOf('scan.png')).toBe('other')
  })
})

describe('validateUpload', () => {
  const ok = { name: 'a.pdf', size: 1_000_000, type: 'application/pdf' }
  it('accepts pdf/xls/xlsx under the cap', () => { expect(validateUpload(ok).ok).toBe(true) })
  it('rejects wrong type', () => { expect(validateUpload({ ...ok, name: 'a.exe', type: 'application/x-msdownload' }).ok).toBe(false) })
  it('rejects oversize', () => { expect(validateUpload({ ...ok, size: 50 * 1024 * 1024 }).ok).toBe(false) })
})

describe('autoTagFromFilename (OOS⑦ — best-effort, always admin-confirmable)', () => {
  it('extracts a doc_type hint from the name', () => {
    expect(autoTagFromFilename('Inoza DMC Feb 2026.pdf').docType).toBe('dmc')
    expect(autoTagFromFilename('DAR-2026-01.xls').docType).toBe('dar')
    expect(autoTagFromFilename('random.pdf').docType).toBe('other')
  })
  it('extracts a period_label hint when a month/year is present', () => {
    expect(autoTagFromFilename('Inoza DMC Feb 2026.pdf').periodLabel).toMatch(/Feb.*2026/i)
  })
})

describe('dmcTypeLabel', () => {
  it('maps dmc period_type codes to human labels', () => {
    expect(dmcTypeLabel('payroll')).toBe('Payroll')
    expect(dmcTypeLabel('billing')).toBe('Billing')
    expect(dmcTypeLabel('beyond_12h')).toBe('Beyond-12h')
  })
  it('falls back to the raw value for unknown types and null for empty', () => {
    expect(dmcTypeLabel('weird')).toBe('weird')
    expect(dmcTypeLabel(null)).toBe(null)
  })
})
