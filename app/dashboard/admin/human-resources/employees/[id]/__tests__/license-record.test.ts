import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loadLicenseRecordFact } from '../license-record'

const calls: { eq: [string, unknown][]; select?: string; table?: string } = { eq: [] }

function client(result: { data: unknown; error: unknown }) {
  const q: any = {
    select: (s: string) => { calls.select = s; return q },
    eq: (c: string, v: unknown) => { calls.eq.push([c, v]); return q },
    maybeSingle: async () => result,
  }
  return { from: (t: string) => { calls.table = t; return q } }
}

beforeEach(() => { calls.eq = []; calls.select = undefined; calls.table = undefined })

describe('loadLicenseRecordFact', () => {
  it('reads the employee\'s security_license record', async () => {
    const out = await loadLicenseRecordFact(client({ data: { id: 'r1', issue_date: '2026-03-01', expiry_date: '2031-03-01' }, error: null }), 'emp-1')
    expect(out).toEqual({ known: true, record: { issueDate: '2026-03-01', expiryDate: '2031-03-01' } })
    expect(calls.table).toBe('employee_document_records')
    expect(calls.eq).toEqual([['employee_id', 'emp-1'], ['document_types.key', 'security_license']])
    expect(calls.select).toContain('document_types!inner(key)')
  })

  it('a record with null dates keeps them null', async () => {
    const out = await loadLicenseRecordFact(client({ data: { id: 'r1', issue_date: null, expiry_date: null }, error: null }), 'emp-1')
    expect(out).toEqual({ known: true, record: { issueDate: null, expiryDate: null } })
  })

  it('no row is "known, no record"', async () => {
    expect(await loadLicenseRecordFact(client({ data: null, error: null }), 'emp-1')).toEqual({ known: true, record: null })
  })

  it('a read error is unknown (never "no record") and is logged with ids only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await loadLicenseRecordFact(client({ data: null, error: { code: '42501', message: 'secret detail' } }), 'emp-1')
    expect(out).toEqual({ known: false })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['[employee-profile] security licence record read failed', { employeeId: 'emp-1', code: '42501' }])
    spy.mockRestore()
  })
})
