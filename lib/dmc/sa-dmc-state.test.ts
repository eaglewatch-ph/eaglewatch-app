import { describe, it, expect } from 'vitest'
import { saDmcButtons, saDmcRecordComplete, autoCloseDuePHT, isSaDmcPdfPath, type LiveDoc } from './sa-dmc-state'
import { toDmcSnapshot } from './snapshot'
import type { DmcPdfProps } from './pdf/DmcPdf'

const T = { clientId: 'c1', start: '2026-11-01', end: '2026-11-15', detachmentId: 'd1', periodCode: 'P1' }
const doc = (over: Partial<LiveDoc> = {}): LiveDoc => ({
  id: 'x', period_type: 'payroll', client_id: 'c1', period_start: '2026-11-01', period_end: '2026-11-15',
  pdf_path: 'd1/P1/payroll/unsigned-1700000000000.pdf', created_at: '2026-11-16T01:00:00Z', prepared_by_name: 'Ana', ...over,
})
const kinds = (b: ReturnType<typeof saDmcButtons>) => b.map((x) => `${x.type}:${x.actions.join('+')}${x.problem ? `!${x.problem}` : ''}`)

describe('saDmcButtons', () => {
  it('open period, no saved copy: preview only (a final saved early is the failure)', () => {
    expect(kinds(saDmcButtons({ periodStatus: 'open', target: T, liveDocs: [] }))).toEqual(['payroll:preview', 'billing:preview'])
  })
  it('a reopened period with a saved payroll copy: reprint + preview for payroll, preview for billing', () => {
    expect(kinds(saDmcButtons({ periodStatus: 'open', target: T, liveDocs: [doc()] }))).toEqual(['payroll:reprint+preview', 'billing:preview'])
  })
  it('closed with nothing saved: print final for both', () => {
    expect(kinds(saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [] }))).toEqual(['payroll:print-final', 'billing:print-final'])
  })
  it('closed with a saved payroll copy: reprint, with who and when copied', () => {
    const b = saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [doc()] })
    expect(b[0]).toMatchObject({ actions: ['reprint'], saved: { at: '2026-11-16T01:00:00Z', by: 'Ana' } })
  })
  it('a saved copy for another client or other dates is a mismatch with no reprint (no URL for an old client\'s chart)', () => {
    expect(kinds(saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [doc({ client_id: 'c2' })] }))[0]).toBe('payroll:preview!mismatch')
    expect(kinds(saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [doc({ period_end: '2026-11-14' })] }))[0]).toBe('payroll:preview!mismatch')
  })
  it('a pdf_path with .. is bad-path with no reprint', () => {
    expect(kinds(saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [doc({ pdf_path: 'd1/P1/payroll/../unsigned-1.pdf' })] }))[0]).toBe('payroll:preview!bad-path')
  })
  it('a beyond_12h doc adds no button', () => {
    expect(saDmcButtons({ periodStatus: 'closed', target: T, liveDocs: [doc({ period_type: 'beyond_12h' })] })).toHaveLength(2)
  })
})

describe('autoCloseDuePHT', () => {
  it('grace 0 -> end + 1', () => expect(autoCloseDuePHT({ endDate: '2026-11-15', batchGraceOverride: null, defaultDays: 0, enabled: true })).toBe('2026-11-16'))
  it('a batch override of 3 over a default of 5 -> end + 4', () => expect(autoCloseDuePHT({ endDate: '2026-11-15', batchGraceOverride: 3, defaultDays: 5, enabled: true })).toBe('2026-11-19'))
  it('switch off or unreadable -> no date', () => {
    expect(autoCloseDuePHT({ endDate: '2026-11-15', batchGraceOverride: null, defaultDays: 5, enabled: false })).toBeNull()
    expect(autoCloseDuePHT({ endDate: '2026-11-15', batchGraceOverride: null, defaultDays: 5, enabled: null })).toBeNull()
  })
  it('global grace unreadable with a batch override -> no date (the nightly run closes nothing then)', () => {
    expect(autoCloseDuePHT({ endDate: '2026-11-15', batchGraceOverride: 3, defaultDays: null, enabled: true })).toBeNull()
  })
})

const snap = (byDate: Record<string, number | null>[]) => toDmcSnapshot({
  title: 't', storeGroup: '1', dates: [], dailyTotals: {},
  guards: byDate.map((b, i) => ({ guardId: `g${i}`, guardCode: '', last: '', first: '', mi: '', shift: 'DS', byDate: b, reg: 0, ot: 0, total: 0 })),
} as unknown as DmcPdfProps)

describe('saDmcRecordComplete', () => {
  it('a payroll day at 13 h with no compatible supplement is incomplete', () => {
    expect(saDmcRecordComplete({ type: 'payroll', renderProps: snap([{ '2026-11-02': 13 }]), lineItemCount: 1, hasCompatibleSupplement: false })).toBe(false)
  })
  it('the same with a compatible supplement is complete', () => {
    expect(saDmcRecordComplete({ type: 'payroll', renderProps: snap([{ '2026-11-02': 13 }]), lineItemCount: 1, hasCompatibleSupplement: true })).toBe(true)
  })
  it('0 guards and 0 line items is a genuinely empty chart: complete', () => {
    expect(saDmcRecordComplete({ type: 'payroll', renderProps: snap([]), lineItemCount: 0, hasCompatibleSupplement: false })).toBe(true)
  })
  it('line items fewer than guards (an old partial admin save) is incomplete; an unreadable snapshot too', () => {
    expect(saDmcRecordComplete({ type: 'billing', renderProps: snap([{ '2026-11-02': 8 }, {}]), lineItemCount: 1, hasCompatibleSupplement: false })).toBe(false)
    expect(saDmcRecordComplete({ type: 'billing', renderProps: null, lineItemCount: 0, hasCompatibleSupplement: false })).toBe(false)
  })
})

describe('isSaDmcPdfPath', () => {
  const a = { detachmentId: 'd1', periodCode: 'P1', type: 'payroll' }
  it('accepts the unsigned shapes (new and admin-made)', () => {
    expect(isSaDmcPdfPath('d1/P1/payroll/unsigned-1700000000000-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf', a)).toBe(true)
    expect(isSaDmcPdfPath('d1/P1/payroll/unsigned-1700000000000.pdf', a)).toBe(true)
  })
  it('rejects another store, a signed scan and ..', () => {
    expect(isSaDmcPdfPath('d2/P1/payroll/unsigned-1.pdf', a)).toBe(false)
    expect(isSaDmcPdfPath('d1/P1/payroll/signed-1.pdf', a)).toBe(false)
    expect(isSaDmcPdfPath('d1/P1/payroll/unsigned-../x.pdf', a)).toBe(false)
  })
})
