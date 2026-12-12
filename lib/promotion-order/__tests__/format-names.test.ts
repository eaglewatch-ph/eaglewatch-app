import { describe, it, expect } from 'vitest'
import { isValidPromotionOrderDate, promotionOrderNames, emptyOrderReason } from '../format-pure'

describe('isValidPromotionOrderDate', () => {
  it('accepts a real date with a year in 2000-2100', () => {
    for (const d of ['2000-01-01', '2026-11-06', '2100-12-31', '2024-02-29']) expect(isValidPromotionOrderDate(d)).toBe(true)
  })
  it('rejects the partial years a date input emits while typing', () => {
    for (const d of ['0002-11-06', '0020-11-06', '0202-11-06', '1999-12-31', '2101-01-01']) expect(isValidPromotionOrderDate(d)).toBe(false)
  })
  it('rejects malformed, impossible and empty values', () => {
    for (const d of ['', null, undefined, '2026-1-6', '2026-13-01', '2026-02-30', '2025-02-29', 'abc', '2026-11-06T00:00']) {
      expect(isValidPromotionOrderDate(d as string | null | undefined)).toBe(false)
    }
  })
})

describe('promotionOrderNames', () => {
  it('builds "Promotion Order – <site> – <date>" and a matching ASCII .pdf filename for one site', () => {
    expect(promotionOrderNames({ siteNames: ['SM Mall of Asia'], asOfDate: '2026-11-06' })).toEqual({
      title: 'Promotion Order – SM Mall of Asia – 2026-11-06',
      filename: 'Promotion Order - SM Mall of Asia - 2026-11-06.pdf',
    })
  })
  it('joins two sites and caps a cluster at two names plus "+N more"', () => {
    const two = promotionOrderNames({ siteNames: ['A', 'B'], asOfDate: '2026-11-06' })
    expect(two.title).toBe('Promotion Order – A / B – 2026-11-06')
    const many = promotionOrderNames({ siteNames: ['A', 'B', 'C', 'D', 'E'], asOfDate: '2026-11-06' })
    expect(many.title).toBe('Promotion Order – A / B +3 more – 2026-11-06')
    expect(many.filename).toBe('Promotion Order - A - B +3 more - 2026-11-06.pdf')
  })
  it('caps the total length of the site part for both title and filename', () => {
    const long = 'X'.repeat(200)
    const { title, filename } = promotionOrderNames({ siteNames: [long], asOfDate: '2026-11-06' })
    expect(title.length).toBeLessThan(140)
    expect(filename.length).toBeLessThan(140)
    expect(title).toContain('...')
  })
  it('keeps the subject (employee name) before the sites', () => {
    const { title, filename } = promotionOrderNames({ siteNames: ['Site'], asOfDate: '2026-11-06', subject: 'Cruz, Juan' })
    expect(title).toBe('Promotion Order – Cruz, Juan – Site – 2026-11-06')
    expect(filename).toBe('Promotion Order - Cruz, Juan - Site - 2026-11-06.pdf')
  })
  it('neutralises path separators and keeps the filename a legal header value', () => {
    const { filename } = promotionOrderNames({ siteNames: ['A/B\\C "Q"; Peña – Ünit'], asOfDate: '2026-11-06' })
    expect(filename).toBe('Promotion Order - A-B-C Q Pena Unit - 2026-11-06.pdf')
    expect(() => new Headers({ 'Content-Disposition': `inline; filename="${filename}"` })).not.toThrow()
  })
  it('formats the date from asOfDate', () => {
    expect(promotionOrderNames({ siteNames: ['S'], asOfDate: '2026-06-06' }).title.endsWith('2026-06-06')).toBe(true)
  })
})

describe('emptyOrderReason', () => {
  it('tells nobody-assigned from everyone-permanently-out', () => {
    expect(emptyOrderReason({ permanentOutCount: 0 })).toBe('No one is assigned to this site yet.')
    expect(emptyOrderReason({ permanentOutCount: 2 })).toBe('Everyone assigned here is marked permanently out.')
  })
})
