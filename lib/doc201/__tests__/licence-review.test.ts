import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadLicenceRenewalInReview } from '../licence-review'

// The banner's "renewal in review" fact: a security_license record with pending_renewal_id set (the calendar's own marker).
function client(result: { data: unknown; error: unknown }) {
  const calls: Array<[string, ...unknown[]]> = []
  const q: any = {
    select: (...a: unknown[]) => { calls.push(['select', ...a]); return q },
    eq: (...a: unknown[]) => { calls.push(['eq', ...a]); return q },
    not: (...a: unknown[]) => { calls.push(['not', ...a]); return q },
    limit: (...a: unknown[]) => { calls.push(['limit', ...a]); return Promise.resolve(result) },
  }
  return { sb: { from: (t: string) => { calls.push(['from', t]); return q } }, calls }
}

afterEach(() => vi.restoreAllMocks())

describe('loadLicenceRenewalInReview', () => {
  it('true when a pending security_license record exists, reading only that guard and type', async () => {
    const { sb, calls } = client({ data: [{ id: 'r1' }], error: null })
    expect(await loadLicenceRenewalInReview(sb, 'g1')).toBe(true)
    expect(calls).toContainEqual(['eq', 'employee_id', 'g1'])
    expect(calls).toContainEqual(['eq', 'document_types.key', 'security_license'])
    expect(calls).toContainEqual(['not', 'pending_renewal_id', 'is', null])
  })
  it('false when none', async () => {
    expect(await loadLicenceRenewalInReview(client({ data: [], error: null }).sb, 'g1')).toBe(false)
  })
  it('a failed read is false and logs no personal data', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadLicenceRenewalInReview(client({ data: null, error: { code: 'X1', message: 'Guard, Test leaked' } }).sb, 'g1')).toBe(false)
    expect(JSON.stringify(log.mock.calls)).not.toContain('leaked')
  })
})
