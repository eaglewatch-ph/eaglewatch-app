import { describe, it, expect, vi, beforeEach } from 'vitest'

// The address step of the renewal approval (plan F4a, A3). Each test names the production failure it would catch.
const m = vi.hoisted(() => ({
  gate: { ok: true as boolean },
  sub: { current: null as any },
  rec: { current: null as any },
  event: { current: null as any },
  addrRow: { current: null as any, error: null as any, status: undefined as number | undefined },
  waitingStatus: { current: undefined as number | undefined },
  addrRows: { current: new Map() as Map<string, any> | null },
  waiting: { current: { ids: [] as string[], total: 0 } },
  onFile: { current: null as any, throws: false },
  copyError: { current: null as any },
  rpc: vi.fn(),
  calls: [] as string[],
  subUpdates: [] as any[],
  geocode: vi.fn(async (..._a: any[]) => true),
  rate: vi.fn(async (..._a: any[]) => ({ allowed: true })),
  audit: vi.fn(async (..._a: any[]) => {}),
  stampRead: { current: null as any },
  priorAudit: { current: null as any },
  approvalRow: { current: null as any },
  bulkSubs: { current: [] as any[] },
  limited: { n: 0 },
  // the managed city list the recovery re-reads (labels + old spellings); `error` fails the read
  cityList: { values: [{ id: 'c1', label: 'Sample City' }] as any[], aliases: [] as any[], error: null as any },
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => (m.gate.ok ? { ok: true, access: { userId: 'u1' } } : { ok: false, error: 'Not allowed.' })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => { m.limited.n += 1; return fn({ id: 'u1' }, ...a) },
  gate: (...a: any[]) => m.rate(...a),
}))
vi.mock('@/lib/supabase/chunked-in', () => ({
  // the bulk submissions read pages by 'id'; the address rows by 'submission_id'
  selectAllInChunks: async (_ids: unknown, _run: unknown, opts?: { tiebreak?: string }) => {
    if (opts?.tiebreak === 'id') { if (!m.bulkSubs.current) throw new Error('read failed'); return m.bulkSubs.current }
    if (!m.addrRows.current) throw new Error('read failed')
    return [...m.addrRows.current.values()]
  },
}))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: async () => { if (m.onFile.throws) throw new Error('x'); return new Map(m.onFile.current ? [['emp-1', m.onFile.current]] : []) },
}))
vi.mock('@/lib/geo/geocode-employee', () => ({ geocodeEmployeeIfUnchanged: m.geocode }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: m.audit }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-server', () => ({ clearMarkerAndStub: vi.fn(async () => {}), stampPendingMarker: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/supabase/admin', () => { const mod = {
  createAdminClient: () => ({
    storage: { from: () => ({ copy: async () => { m.calls.push('copy'); return { error: m.copyError.current } }, remove: async () => ({ error: null }) }) },
    rpc: async (name: string, args: any) => { m.calls.push(name); return m.rpc(name, args) },
    from: (table: string) => {
      let updated = false
      const q: any = {
        select: () => q, eq: () => q, in: () => q, limit: () => q, order: () => q,
        range: async () => ({ data: table === 'option_list_values' ? m.cityList.values : table === 'option_list_aliases' ? m.cityList.aliases : [], error: m.cityList.error }),
        update: (patch: unknown) => { updated = true; if (table === 'doc201_renewal_submissions') { m.subUpdates.push(patch); m.calls.push('claim-or-revert') } return q },
        maybeSingle: async () => {
          if (table === 'doc201_renewal_submissions') return { data: updated ? { id: '5ab00000-0000-4000-8000-0000000000a1' } : m.sub.current, error: null }
          if (table === 'employee_document_records') return { data: m.rec.current, error: null }
          if (table === 'employee_document_events') return { data: m.event.current, error: null }
          if (table === 'doc201_renewal_address') {
            m.calls.push('read-address')
            // the stamp re-read after a lost response asks only for address_decision
            return { data: m.addrRow.error ? null : m.addrRow.current, error: m.addrRow.error, status: m.addrRow.status }
          }
          if (table === 'audit_log') return { data: m.priorAudit.current, error: null }
          if (table === 'doc201_renewal_address_approval') return { data: m.approvalRow.current, error: null }
          return { data: null, error: null }
        },
        then: (res: (v: unknown) => void) => res({ error: null }),
      }
      return q
    },
  }),
}; return { ...mod, createAdminClientAs: (id: string) => Object.assign(mod.createAdminClient(), { actedAs: id }) } })

import { approveRenewal, bulkApproveRenewals } from '../actions'
import { decideRenewalAddress, loadRenewalAddressDetail } from '../address-actions'
import {
  ADDRESS_ALREADY_DECIDED, ADDRESS_CHANGED, ADDRESS_CHECK_UNAVAILABLE, ADDRESS_CHOOSE, ADDRESS_NEEDS_SCAN_CHECK, ADDRESS_NOT_DECIDABLE,
  ADDRESS_CHECK_REQUIRED, ADDRESS_NONE_ON_FILE, ADDRESS_SAME_AS_ON_FILE_APPROVER, ADDRESS_BULK_CONFIRM, ADDRESS_CHECK_NOT_RECORDED,
} from '@/lib/doc201/renewal-address'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { addressSnapshot } from '@/lib/doc201/renewal-address-server'

const ON_FILE = { street: 'Old Sample St', barangay: 'Old Brgy', city: 'Sample City', province: null }
const VALUE = { street: 'New Sample Ave', barangay: 'New Brgy', city: 'Sample City', province: 'Sample Prov' }
const APPLY = { decision: 'applied' as const, value: VALUE, expected: ON_FILE, scanChecked: true }
const PROPOSED = addDaysPHT(todayPHT(), 400)

beforeEach(() => {
  vi.clearAllMocks()
  m.gate.ok = true
  m.calls.length = 0
  m.subUpdates.length = 0
  m.sub.current = {
    id: '5ab00000-0000-4000-8000-0000000000a1', status: 'pending', rev: 4, employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: null, submitted_by: 'u2',
    submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: PROPOSED, issue_date: null, document_number: null,
    file_path: 'renewals/emp-1/x.pdf', file_name: 'x.pdf', file_size: 1, mime_type: 'application/pdf',
    document_types: { key: 'nbi', label: 'NBI', reminder_days: [60, 30, 7] }, employees: { full_name: 'Juan', user_id: null, linked_user_ids: [] },
  }
  m.rec.current = { id: 'rec-1', expiry_date: '2020-01-01', file_path: null, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a1' }
  m.event.current = null
  m.addrRow.current = { address_check: 'different', address_decision: null, address_on_file_hash: 'h' }
  m.addrRow.error = null
  m.addrRow.status = undefined
  m.priorAudit.current = null
  m.waitingStatus.current = undefined
  m.addrRows.current = new Map()
  m.waiting.current = { ids: [], total: 0 }
  m.onFile.current = ON_FILE
  m.onFile.throws = false
  m.copyError.current = null
  m.stampRead.current = null
  m.approvalRow.current = null
  m.bulkSubs.current = []
  m.limited.n = 0
  m.cityList.values = [{ id: 'c1', label: 'Sample City' }]
  m.cityList.aliases = []
  m.cityList.error = null
  m.rpc.mockImplementation(async (name: string, args?: any) => {
    if (name === 'doc201_apply_renewal') return { data: null, error: null }
    if (name === 'doc201_close_submission_already_current') return { data: { status: 'ok', outcome: 'already_current' }, error: null }
    if (name === 'doc201_renewal_decide_address') return { data: { status: 'applied', saved: VALUE }, error: null }
    if (name === 'doc201_renewal_address_waiting_among') {
      // one atomic read of the given ids: the waiting subset (the function filters the same rule)
      const given: string[] = args?.p_ids ?? []
      return { data: m.waiting.current.ids.filter((id) => given.includes(id)).map((id) => ({ submission_id: id })), error: null, status: m.waitingStatus.current }
    }
    if (name === 'doc201_renewal_address_waiting') {
      // like PostgREST: the function's own order, a page by p_limit / p_offset, never more than 1,000 rows in one answer
      const cap = Math.min(args?.p_limit ?? 1000, 1000), from = args?.p_offset ?? 0
      return { data: m.waiting.current.ids.slice(from, from + cap).map((id) => ({ submission_id: id, total_count: m.waiting.current.total })), error: null, status: m.waitingStatus.current }
    }
    return { data: null, error: null }
  })
})

const decideCalls = () => m.rpc.mock.calls.filter((c) => c[0] === 'doc201_renewal_decide_address')

describe('approveRenewal: the address check before anything is claimed', () => {
  it('refuses a row that proposes a different address when no decision is sent (the approval cannot go around the address)', async () => {
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(res).toEqual({ error: ADDRESS_CHOOSE })
    expect(m.subUpdates).toEqual([])
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('approves nothing when the address row cannot be read (a missing table must not let proposals through)', async () => {
    m.addrRow.error = { code: '42P01' }
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(res).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(m.subUpdates).toEqual([])
  })

  it('an error-less status-0 read (a network failure) is a failed read, not "no address row": nothing is approved', async () => {
    m.addrRow.current = null; m.addrRow.status = 0
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(m.subUpdates).toEqual([])
    log.mockRestore()
  })

  it('refuses to apply without the scan check, and with a stale on-file baseline, before any claim', async () => {
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...APPLY, scanChecked: false } })).toEqual({ error: ADDRESS_NEEDS_SCAN_CHECK })
    m.onFile.current = { ...ON_FILE, street: 'Changed St' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })).toEqual({ error: ADDRESS_CHANGED })
    expect(m.subUpdates).toEqual([])
  })

  it('compares the on-file address cleaned, like the database: a stored blank or double space is not a change, a real change still is', async () => {
    m.onFile.current = { street: 'Old  Sample St ', barangay: '', city: 'Sample City', province: null }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...APPLY, expected: { ...ON_FILE, barangay: null } } })).toMatchObject({ ok: true, address: 'applied' })
    m.onFile.current = { ...ON_FILE, street: 'Other St' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })).toEqual({ error: ADDRESS_CHANGED })
  })

  it('a same / missing address row leaves the approval exactly as before (no address step, no address key in the result)', async () => {
    m.addrRow.current = { address_check: 'same', address_decision: null, address_on_file_hash: 'h' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
    m.addrRow.current = null
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
    expect(decideCalls()).toHaveLength(0)
  })
})

describe('approveRenewal: the address step after each success exit', () => {
  it('(a) write path: applied saves after doc201_apply_renewal, re-geocodes the SAVED address behind the rate gate, audits without address text', async () => {
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })
    expect(res).toEqual({ ok: true, outcome: 'approved', address: 'applied' })
    const order = m.rpc.mock.calls.map((c) => c[0])
    expect(order.indexOf('doc201_renewal_decide_address')).toBeGreaterThan(order.indexOf('doc201_apply_renewal'))
    expect(decideCalls()[0][1]).toMatchObject({
      p_submission: '5ab00000-0000-4000-8000-0000000000a1', p_actor: 'u1', p_decision: 'applied', p_street: 'New Sample Ave', p_city: 'Sample City',
      p_expected_street: 'Old Sample St', p_expected_province: null,
    })
    expect(m.rate).toHaveBeenCalledWith('geocode_single', 'user:u1', expect.anything())
    expect(m.geocode).toHaveBeenCalledWith(expect.objectContaining({ actedAs: 'u1' }), { id: 'emp-1', ...VALUE })
    const meta = JSON.stringify(m.audit.mock.calls.find((c) => c[0].action === 'doc201_renewal.address_decision')![0])
    expect(meta).toContain('"scanChecked":true')
    expect(meta).not.toMatch(/Sample St|Sample Ave|Sample Prov|Old Brgy/)
  })

  it('kept_old writes no coordinates and records the decision', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: { status: 'kept_old' }, error: null } : { data: null, error: null }))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toEqual({ ok: true, outcome: 'approved', address: 'kept_old' })
    expect(m.geocode).not.toHaveBeenCalled()
  })

  it('a copy failure reverts the claim and never reaches the address step (the employee stays untouched)', async () => {
    m.copyError.current = { message: 'x' }
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })
    expect('error' in res).toBe(true)
    expect(decideCalls()).toHaveLength(0)
  })

  it('(b) the already-current close runs the address step', async () => {
    m.rec.current = { ...m.rec.current, expiry_date: addDaysPHT(todayPHT(), 900) }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, outcome: 'already_current', address: expect.any(String) })
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual(['doc201_close_submission_already_current', 'doc201_renewal_decide_address'])
  })

  it('(c) the lost-response recovery exit runs the address step', async () => {
    m.rec.current = null
    m.event.current = { id: 'ev-1', new_expiry: PROPOSED }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, outcome: 'approved', address: expect.any(String) })
    expect(decideCalls()).toHaveLength(1)
  })

  it('a stale compare-and-swap leaves the approval committed and reports `changed`; a city outside the list reports city_not_listed', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: { status: 'changed' }, error: null } : { data: null, error: null }))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })).toEqual({ ok: true, outcome: 'approved', address: 'changed' })
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: { status: 'city_not_listed' }, error: null } : { data: null, error: null }))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })).toMatchObject({ ok: true, address: 'city_not_listed' })
    expect(m.geocode).not.toHaveBeenCalled()
  })

  it('a failed decision RPC never fails the approval: the stamp is re-read, `waiting` only when nothing was stamped; the error object is never logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address'
      ? { data: null, error: { code: '57014', message: 'Failing row contains (secret street)' } } : { data: null, error: null }))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: APPLY })).toEqual({ ok: true, outcome: 'approved', address: 'waiting' })
    // lost response, but the decision DID commit: the re-read finds it
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'kept_old', address_decided_by: 'u1', address_on_file_hash: 'h' }
    const second = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })
    expect(second).toMatchObject({ ok: true, address: 'kept_old' })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret street|Failing row/)
    log.mockRestore()
  })
})

describe('bulkApproveRenewals and the address check', () => {
  it('skips (and counts) rows that need a single approval instead of failing or approving them; the others still approve', async () => {
    m.addrRows.current = new Map([
      ['5ab00000-0000-4000-8000-0000000000a1', { submission_id: '5ab00000-0000-4000-8000-0000000000a1', address_check: 'different', address_decision: null, address_on_file_hash: 'h' }],
    ])
    m.addrRow.current = null // sub-2 has no address row
    m.sub.current = { ...m.sub.current, id: '5ab00000-0000-4000-8000-0000000000a2' }
    m.rec.current = { ...m.rec.current, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a2' }
    const res = await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'] })
    expect(res).toMatchObject({ ok: true, approved: 1, needSingleApproval: 1, failed: [] })
    expect(decideCalls()).toHaveLength(0)
  })

  it('approves nothing when the address rows cannot be read', async () => {
    m.addrRows.current = null
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'] })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(m.subUpdates).toEqual([])
  })
})

describe('decideRenewalAddress and loadRenewalAddressDetail', () => {
  it('refuses a pending row (decided on Approve, never here) and anything outside the waiting list, without calling the decision function', async () => {
    m.sub.current = { id: '5ab00000-0000-4000-8000-0000000000a1', employee_id: 'emp-1', status: 'pending' }
    m.waiting.current = { ids: [], total: 0 }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
    expect(decideCalls()).toHaveLength(0)
  })

  it('decides a waiting row: calls the function once and re-geocodes the saved address', async () => {
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ ok: true, address: 'applied' })
    expect(decideCalls()).toHaveLength(1)
    expect(m.geocode).toHaveBeenCalledTimes(1)
  })

  it('maps a refusal of the decision function (not_decidable, no_address_row, nothing_to_decide) to "not decidable", never to "save failed, retry"', async () => {
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    m.rpc.mockImplementation(async (name: string) => {
      if (name === 'doc201_renewal_address_waiting_among') return { data: [{ submission_id: '5ab00000-0000-4000-8000-0000000000a1' }], error: null }
      return { data: { status: 'not_decidable' }, error: null }
    })
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
    expect(m.geocode).not.toHaveBeenCalled()
  })

  it('denies a caller without deployment edit for both the Decide action and the detail loader, reading nothing', async () => {
    m.gate.ok = false
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: 'Not allowed.' })
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Not allowed.' })
    expect(m.calls).toEqual([])
  })

  it('the detail loader returns the proposal and the cleaned on-file baseline for a pending row, and no address for a row that cannot be decided', async () => {
    m.addrRow.current = { address_check: 'different', address_decision: null, address_on_file_hash: 'h', proposed_street: 'New Sample Ave', proposed_barangay: null, proposed_city: 'Sample City', proposed_province: null }
    const ok = await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(ok).toMatchObject({ ok: true, data: { state: 'pending', onFile: ON_FILE, proposed: { street: 'New Sample Ave', city: 'Sample City' }, changedSinceUpload: true } })
    // approved but not waiting (a copy-failed claim): refused, and nothing of the address is in the answer
    m.sub.current = { ...m.sub.current, status: 'approved' }
    m.waiting.current = { ids: [], total: 0 }
    const denied = await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(denied).toEqual({ error: ADDRESS_NOT_DECIDABLE })
    expect(JSON.stringify(denied)).not.toMatch(/Sample/)
  })
})

describe('the waiting-list membership check and decisions that someone else already took', () => {
  it('finds a waiting row among 1,100 waiting ones with ONE membership read of the given id (no paging through the list, no 1,000-row cap)', async () => {
    m.sub.current = { id: '5ab00000-0000-4000-8000-0000000000a1', employee_id: 'emp-1', status: 'approved' }
    m.waiting.current = { ids: [...Array.from({ length: 1100 }, (_, i) => `other-${i}`), '5ab00000-0000-4000-8000-0000000000a1'], total: 1101 }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ ok: true, address: 'applied' })
    expect(m.rpc.mock.calls.filter((c) => c[0] === 'doc201_renewal_address_waiting_among')).toEqual([['doc201_renewal_address_waiting_among', { p_ids: ['5ab00000-0000-4000-8000-0000000000a1'] }]])
    expect(m.rpc.mock.calls.some((c) => c[0] === 'doc201_renewal_address_waiting')).toBe(false)
  })

  it('a status-0 answer from the waiting list is "unavailable", not "not decidable" (an empty list would wrongly refuse a real row)', async () => {
    m.sub.current = { id: '5ab00000-0000-4000-8000-0000000000a1', employee_id: 'emp-1', status: 'approved' }
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    m.waitingStatus.current = 0
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(decideCalls()).toHaveLength(0)
    log.mockRestore()
  })

  it('a decision the database reports as already taken is never audited or reported as this reviewer\'s (Decide and Approve)', async () => {
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    const taken = async (name: string) => {
      if (name === 'doc201_renewal_address_waiting_among') return { data: [{ submission_id: '5ab00000-0000-4000-8000-0000000000a1' }], error: null }
      return { data: { status: 'already_decided_other', decision: 'applied' }, error: null }
    }
    m.rpc.mockImplementation(taken)
    m.sub.current = { id: '5ab00000-0000-4000-8000-0000000000a1', employee_id: 'emp-1', status: 'approved' }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', decision: 'kept_old' })).toEqual({ error: ADDRESS_ALREADY_DECIDED })
    m.sub.current = { ...m.sub.current, status: 'pending', employee_id: 'emp-1' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')).toHaveLength(0)
    expect(m.geocode).not.toHaveBeenCalled()
  })

  it('after a lost response, a stamp made by another reviewer is not this reviewer\'s decision (no audit under their name)', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'kept_old', address_decided_by: 'u-other', address_on_file_hash: 'h' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')).toHaveLength(0)
  })

  it('after a lost response, the same user\'s OTHER decision (stamped from another tab) is not audited as this call\'s decision', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'applied', address_decided_by: 'u1', address_on_file_hash: 'h' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')).toHaveLength(0)
    expect(m.geocode).not.toHaveBeenCalled()
  })

  it('after a lost response, the same user\'s Apply of DIFFERENT text from another tab is not reported applied or audited as this call\'s; the same text is', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'applied', address_decided_by: 'u1', address_on_file_hash: 'h' }
    const audits = () => m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')
    // the address on file is read twice (the pre-write check, then the recovery): both see what is on file now
    m.onFile.current = { ...VALUE, street: 'Other Tab Ave' } // what the other tab saved
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...APPLY, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(audits()).toHaveLength(0)
    m.onFile.current = { ...VALUE, city: VALUE.city.toUpperCase() } // this call's text (city case aside): it did commit
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...APPLY, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'applied' })
    expect(audits()).toHaveLength(1)
  })

  it('after a lost response, an Apply sent with an OLD SPELLING of the city is this call\'s when the list\'s label for it is on file (applied and audited); a different city on file, or an unreadable list, is not', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'applied', address_decided_by: 'u1', address_on_file_hash: 'h' }
    m.cityList.aliases = [{ option_id: 'c1', alias_norm: 'old sample town' }]
    const sent = { ...APPLY, value: { ...VALUE, city: ' Old  Sample Town ' }, expected: { ...VALUE } }
    const audits = () => m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')
    m.onFile.current = { ...VALUE, city: 'Other City' } // someone saved another city
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...sent, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(audits()).toHaveLength(0)
    m.onFile.current = { ...VALUE } // the database saved the canonical label for the old spelling
    m.cityList.error = { code: '57014' } // the list cannot be read: today's conservative answer
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...sent, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'already_decided' })
    expect(audits()).toHaveLength(0)
    log.mockRestore()
    m.cityList.error = null
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...sent, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'applied' })
    expect(audits()).toHaveLength(1)
  })

  it('after a lost response, an Apply whose city is already the saved spelling is recovered as applied even when the city list cannot be read', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'applied', address_decided_by: 'u1', address_on_file_hash: 'h' }
    m.cityList.error = { code: '57014' }
    m.onFile.current = { ...VALUE }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { ...APPLY, expected: m.onFile.current } })).toMatchObject({ ok: true, address: 'applied' })
    expect(auditDecisions()).toHaveLength(1)
    log.mockRestore()
  })

  it('after a lost response, a decision the other tab already audited is not audited a second time (one decision, one audit row)', async () => {
    m.rpc.mockImplementation(async (name: string) => (name === 'doc201_renewal_decide_address' ? { data: null, error: { code: '08006' } } : { data: null, error: null }))
    m.addrRow.current = { address_check: 'different', address_decision: 'kept_old', address_decided_by: 'u1', address_on_file_hash: 'h' }
    m.priorAudit.current = { id: 'audit-1' } // the same reviewer's other tab committed and logged it
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', address: { decision: 'kept_old' } })).toMatchObject({ ok: true, address: 'kept_old' })
    expect(m.audit.mock.calls.filter((c) => c[0].action === 'doc201_renewal.address_decision')).toHaveLength(0)
  })
})

// ---- F5: the approver's own address check -----------------------------------------------------------------------------------------------------
const CHECK = { kind: 'matches' as const, expected: ON_FILE, scanChecked: true }
const TYPED = { kind: 'corrected' as const, value: VALUE, expected: ON_FILE, scanChecked: true }
const OK = { data: { status: 'ok' }, error: null, status: 200 }
const RELOAD_TEXT = 'We could not confirm whether the renewal was applied. Reload the page and check the document before doing anything else.'
// per-test answers of the new rpcs (a value, or a function of the call's args)
const h: Record<string, unknown> = {}
const rpcNames = (n: string) => m.rpc.mock.calls.filter((c) => c[0] === n)
const claimCalls = () => rpcNames('doc201_renewal_claim_approve_checked')
const revertCalls = () => rpcNames('doc201_renewal_revert_claim_checked')
const auditDecisions = () => m.audit.mock.calls.filter((c) => (c[0] as any).action === 'doc201_renewal.address_decision')

describe('F5: approving an address document needs the approver check', () => {
  beforeEach(() => {
    for (const k of Object.keys(h)) delete h[k]
    m.sub.current = { ...m.sub.current, document_types: { key: 'nbi_clearance', label: 'NBI', reminder_days: [60, 30, 7] } }
    m.addrRow.current = null
    const base = m.rpc.getMockImplementation()!
    m.rpc.mockImplementation(async (name: string, args?: any) => {
      if (name in h) { const v = h[name]; return typeof v === 'function' ? (v as any)(args) : v }
      if (name === 'doc201_renewal_claim_approve_checked' || name === 'doc201_renewal_recover_approved_checked') return OK
      if (name === 'doc201_close_already_current_checked') return { data: { status: 'ok', outcome: 'already_current' }, error: null, status: 200 }
      if (name === 'doc201_renewal_revert_claim_checked') return { data: { status: 'reverted' }, error: null, status: 200 }
      if (name === 'doc201_renewal_decide_correction') return { data: { status: 'applied', saved: VALUE }, error: null, status: 200 }
      return base(name, args)
    })
  })

  it('an LESC renewal approves without the check: refused before any claim or rpc', async () => {
    // Without this an unchecked address document could be approved by the plain claim UPDATE, which records no check.
    m.sub.current = { ...m.sub.current, document_types: { key: 'security_license', label: 'LESC', reminder_days: [60, 30, 7] } }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_CHECK_REQUIRED })
    expect(m.subUpdates).toEqual([])
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a row with a same-answer address row and a legacy row without one both refuse an approve without a check', async () => {
    for (const row of [{ address_check: 'same', address_decision: null, address_on_file_hash: 'h' }, null]) {
      m.addrRow.current = row
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_CHECK_REQUIRED })
    }
    expect(m.subUpdates).toEqual([])
  })

  it('matches with nothing on file, and a typed address equal to the one on file, are refused with their own sentences', async () => {
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: { ...CHECK, expected: { street: null, barangay: null, city: null, province: null } } })).toEqual({ error: ADDRESS_NONE_ON_FILE })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: { kind: 'corrected', value: ON_FILE, expected: ON_FILE, scanChecked: true } })).toEqual({ error: ADDRESS_SAME_AS_ON_FILE_APPROVER })
    expect(m.subUpdates).toEqual([])
    expect(claimCalls()).toHaveLength(0)
  })

  it('a stale tick (the address on file changed since the approver saw it) is refused before the claim', async () => {
    m.onFile.current = { ...ON_FILE, street: 'Someone Else St' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: ADDRESS_CHANGED })
    expect(claimCalls()).toHaveLength(0)
  })

  it('a non-address document keeps today claim UPDATE and revert: no new rpc is called', async () => {
    m.sub.current = { ...m.sub.current, document_types: { key: 'medical_cert', label: 'Medical', reminder_days: [60, 30, 7] } }
    m.copyError.current = { message: 'boom' }
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(m.calls).toContain('claim-or-revert')
    expect(m.calls.filter((c) => c.startsWith('doc201_') && c.includes('checked'))).toEqual([])
  })

  it('write path: ONE rpc claims and records, carrying the claim id the apply rpc uses, before the copy', async () => {
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })
    expect(res).toEqual({ ok: true, outcome: 'approved' })
    const claim = claimCalls()[0][1]
    const apply = rpcNames('doc201_apply_renewal')[0][1]
    expect(claim.p_claim_id).toBe(apply.p.claim_id)
    expect(claim.p_check).toMatchObject({ check: 'matches', via_bulk: false, expected_city: 'Sample City' })
    expect(m.calls.indexOf('doc201_renewal_claim_approve_checked')).toBeLessThan(m.calls.indexOf('copy'))
    expect(m.calls.indexOf('copy')).toBeLessThan(m.calls.indexOf('doc201_apply_renewal'))
    expect(m.subUpdates).toEqual([]) // no plain claim UPDATE
  })

  // R3 residual (checked path): the claim carries the revision the approver loaded, and the database's distinct answer for a miss on a
  // still-pending row ("rev_changed") reads as "changed since you opened it", never as "already decided".
  it('the checked claim carries expected_rev = the loaded rev inside p_check', async () => {
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ ok: true, outcome: 'approved' })
    expect(claimCalls()[0][1].p_check).toMatchObject({ check: 'matches', expected_rev: 4 })
  })

  it('rev_changed from the checked claim: "changed since you opened it", no copy, no apply, no revert', async () => {
    h.doc201_renewal_claim_approve_checked = { data: { status: 'rev_changed' }, error: null, status: 200 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: 'This renewal changed since you opened it — refresh and try again.' })
    expect(m.calls).not.toContain('copy')
    expect(rpcNames('doc201_apply_renewal')).toHaveLength(0)
    expect(revertCalls()).toHaveLength(0)
  })

  it.each([
    ['already_decided', { data: { status: 'already_decided' }, error: null, status: 200 }, 'This submission was already decided.'],
    ['cancelled', { data: { status: 'cancelled' }, error: null, status: 200 }, ADDRESS_CHECK_UNAVAILABLE],
    ['the address changed', { data: null, error: { code: 'P0001', message: 'doc201_address_changed' }, status: 400 }, ADDRESS_CHANGED],
    ['a refused check', { data: null, error: { code: 'P0001', message: 'doc201_address_check_refused', hint: 'same_as_on_file' }, status: 400 }, ADDRESS_CHECK_NOT_RECORDED],
    ['an app/SQL disagreement on the document type', { data: null, error: { code: 'P0001', message: 'doc201_address_check_refused', hint: 'not_address_document' }, status: 400 }, ADDRESS_CHECK_NOT_RECORDED],
  ])('claim answer: %s reaches no copy and no apply, and needs no revert', async (_n, answer, error) => {
    h.doc201_renewal_claim_approve_checked = answer
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error })
    expect(m.calls).not.toContain('copy')
    expect(rpcNames('doc201_apply_renewal')).toHaveLength(0)
    expect(revertCalls()).toHaveLength(0)
  })

  it('before PR 1 applies (claim rpc answers PGRST202): unavailable, and the revert rpc is never called', async () => {
    // A missing function is a DEFINITE refusal: calling the revert would turn it into CHECK_ROW_ERROR.
    h.doc201_renewal_claim_approve_checked = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(revertCalls()).toHaveLength(0)
  })

  it('an uncertain claim reply (status 0) calls the revert with the same claim id: cancelled is unavailable, never success; a failing revert says reload', async () => {
    h.doc201_renewal_claim_approve_checked = { data: null, error: null, status: 0 }
    h.doc201_renewal_revert_claim_checked = { data: { status: 'cancelled' }, error: null, status: 200 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(revertCalls()[0][1].p_claim_id).toBe(claimCalls()[0][1].p_claim_id)
    h.doc201_renewal_revert_claim_checked = { data: null, error: { code: '57P01' }, status: 500 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: RELOAD_TEXT })
    expect(rpcNames('doc201_apply_renewal')).toHaveLength(0)
  })

  // Catches (R1-B1): the stale ADDRESS-claim take-over crediting a second reviewer when the checked revert answers `cancelled` (another
  // reviewer's take-over already cleared the claim), i.e. `cancelled` collapsed into `reverted` in revertClaimChecked.
  it.each([
    ['reverted', 1],
    ['cancelled', 0],
  ])('stale address claim take-over: the checked revert answering %s writes %i take-over audit event(s)', async (status, expected) => {
    const decidedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    m.sub.current = { ...m.sub.current, status: 'approved', claim_id: 'claim-old', decided_by: 'u9', decided_at: decidedAt }
    // the revert (ours or the other reviewer's) leaves the row pending for the reload
    h.doc201_renewal_revert_claim_checked = () => {
      m.sub.current = { ...m.sub.current, status: 'pending', claim_id: null, decided_by: null, decided_at: null }
      return { data: { status }, error: null, status: 200 }
    }
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })
    expect(revertCalls()[0][1].p_claim_id).toBe('claim-old')
    const takeOvers = m.audit.mock.calls.filter((c) => (c[0] as any).action === 'doc201_renewal.take_over_stale_claim')
    expect(takeOvers).toHaveLength(expected)
    if (expected) {
      expect(takeOvers[0][0]).toMatchObject({
        resourceId: '5ab00000-0000-4000-8000-0000000000a1', metadata: { claimId: 'claim-old', takenOverBy: 'u1', previousDecidedBy: 'u9', previousDecidedAt: decidedAt },
      })
    }
  })

  it('a pending row whose apply already committed (claim answers already_applied) goes through the recovery rpc, not an error', async () => {
    h.doc201_renewal_claim_approve_checked = { data: { status: 'already_applied' }, error: null, status: 200 }
    m.event.current = { id: 'ev-1', new_expiry: PROPOSED }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ ok: true, outcome: 'approved' })
    expect(rpcNames('doc201_renewal_recover_approved_checked')).toHaveLength(1)
    expect(m.calls).not.toContain('copy')
  })

  it('copy failure and apply failure revert through the checked revert with the claim id (no plain revert, no applied_claim_id read)', async () => {
    m.copyError.current = { message: 'boom' }
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })
    expect(revertCalls()).toHaveLength(1)
    expect(revertCalls()[0][1].p_claim_id).toBe(claimCalls()[0][1].p_claim_id)
    m.copyError.current = null
    m.rpc.mockClear()
    h.doc201_apply_renewal = { data: null, error: { code: 'P0001', message: 'doc201_address_changed_before_apply' }, status: 400 }
    // HR changed the address during the file copy: the publish trigger refused inside the apply
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ error: ADDRESS_CHANGED })
    expect(revertCalls()).toHaveLength(1)
    expect(m.calls).not.toContain('claim-or-revert')
  })

  it('a revert answering applied (the apply committed, only its reply was lost) finishes the success tail', async () => {
    h.doc201_apply_renewal = { data: null, error: { code: '08006', message: 'connection lost' }, status: 0 }
    h.doc201_renewal_revert_claim_checked = { data: { status: 'applied' }, error: null, status: 200 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ ok: true, outcome: 'approved' })
  })

  it('recovery exit: the recover rpc runs once and there is no compensating plain update', async () => {
    m.rec.current = { ...m.rec.current, pending_renewal_id: null }
    m.event.current = { id: 'ev-1', new_expiry: PROPOSED }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK })).toEqual({ ok: true, outcome: 'approved' })
    expect(rpcNames('doc201_renewal_recover_approved_checked')).toHaveLength(1)
    expect(m.subUpdates).toEqual([])
  })

  it('viaBulk is server-set: the public action ignores extra viaBulk / bulk / addressCheckedFor and sends via_bulk false', async () => {
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: CHECK, viaBulk: true, bulk: { addressChecked: true }, addressCheckedFor: ['5ab00000-0000-4000-8000-0000000000a1'] } as any)
    expect(claimCalls()[0][1].p_check.via_bulk).toBe(false)
  })

  it('corrected: the typed address is saved once after the approval through the correction function; a failed save leaves the approval ok with the address waiting', async () => {
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: TYPED })).toEqual({ ok: true, outcome: 'approved', address: 'applied' })
    expect(rpcNames('doc201_renewal_decide_correction')).toHaveLength(1)
    expect(rpcNames('doc201_renewal_decide_correction')[0][1]).toMatchObject({ p_decision: 'applied', p_city: 'Sample City', p_expected_street: 'Old Sample St' })
    expect(rpcNames('doc201_renewal_decide_address')).toHaveLength(0)
    expect(claimCalls()[0][1].p_check).toMatchObject({ check: 'corrected', street: 'New Sample Ave' })
    // the approval check itself is logged by the database, never by the action
    expect(m.audit.mock.calls.map((c) => (c[0] as any).action)).not.toContain('doc201_renewal.address_check')
    h.doc201_renewal_decide_correction = { data: null, error: { code: '57014' }, status: 500 }
    h.doc201_renewal_address_approval_recovery = { data: [{ owned: true, address_decision: null }], error: null, status: 200 }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck: TYPED })).toEqual({ ok: true, outcome: 'approved', address: 'waiting' })
  })
})

// The stamp the queue page carried for the address on file when it was loaded (what the reviewer's confirmation is bound to).
const STAMP = addressSnapshot('emp-1', ON_FILE)
const confirm = (...ids: string[]) => ids.map((id) => ({ id, stamp: STAMP }))

describe('F5: bulk approve of address documents', () => {
  beforeEach(() => {
    for (const k of Object.keys(h)) delete h[k]
    m.sub.current = { ...m.sub.current, document_types: { key: 'nbi_clearance', label: 'NBI', reminder_days: [60, 30, 7] } }
    m.addrRow.current = null
    m.bulkSubs.current = ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'].map((id) => ({ id, status: 'pending', document_types: { key: 'nbi_clearance' } }))
    const base = m.rpc.getMockImplementation()!
    m.rpc.mockImplementation(async (name: string, args?: any) => {
      if (name === 'doc201_renewal_claim_approve_checked') return OK
      return base(name, args)
    })
  })

  it('without the confirmation nothing is approved; a confirmation for a different id set (one extra hidden id) counts as none', async () => {
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'] })).toEqual({ error: ADDRESS_BULK_CONFIRM })
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'], addressCheckedFor: confirm('5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2', 'hidden') })).toEqual({ error: ADDRESS_BULK_CONFIRM })
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'], addressCheckedFor: confirm('5ab00000-0000-4000-8000-0000000000a1') })).toEqual({ error: ADDRESS_BULK_CONFIRM })
    expect(claimCalls()).toHaveLength(0)
  })

  it('reopen between the reads: a row the preflight saw as rejected but the core read as pending is refused by approveCore, no claim ran', async () => {
    m.bulkSubs.current = [{ id: '5ab00000-0000-4000-8000-0000000000a1', status: 'rejected', document_types: { key: 'nbi_clearance' } }]
    const res = await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'] })
    expect(res).toEqual({ ok: true, approved: 0, alreadyCurrent: 0, needSingleApproval: 0, failed: [{ submissionId: '5ab00000-0000-4000-8000-0000000000a1', error: ADDRESS_BULK_CONFIRM }] })
    expect(claimCalls()).toHaveLength(0)
  })

  it('with the exact confirmation it approves with via_bulk true, one rate-limit accounting per row (1 + N), and still skips different-address rows', async () => {
    m.addrRows.current = new Map([['5ab00000-0000-4000-8000-0000000000a2', { submission_id: '5ab00000-0000-4000-8000-0000000000a2', address_check: 'different', address_decision: null, address_on_file_hash: 'h' }]])
    const res = await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1', '5ab00000-0000-4000-8000-0000000000a2'], addressCheckedFor: confirm('5ab00000-0000-4000-8000-0000000000a2', '5ab00000-0000-4000-8000-0000000000a1') })
    expect(res).toEqual({ ok: true, approved: 1, alreadyCurrent: 0, needSingleApproval: 1, failed: [] })
    expect(claimCalls()).toHaveLength(1)
    expect(claimCalls()[0][1].p_check).toMatchObject({ check: 'matches', via_bulk: true })
    expect(m.limited.n).toBe(1 + 1) // the bulk call + the one approved row
  })

  // Catches: an HR edit between the reviewer's page load and the approval read being recorded as "the reviewer checked this address" (the row's
  // expected value would be the address read DURING approval, so the database compare would always pass).
  it('bulk: an address changed after the page loaded is refused, not recorded as checked', async () => {
    m.onFile.current = { ...ON_FILE, street: 'Edited After Load St' } // the address on file now differs from the one the page's stamp was taken from
    const res = await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'], addressCheckedFor: confirm('5ab00000-0000-4000-8000-0000000000a1') })
    expect(res).toEqual({ ok: true, approved: 0, alreadyCurrent: 0, needSingleApproval: 0, failed: [{ submissionId: '5ab00000-0000-4000-8000-0000000000a1', error: ADDRESS_CHANGED }] })
    expect(claimCalls()).toHaveLength(0)
  })

  it('bulk: a row sent without its stamp is refused with the confirmation message, no claim ran', async () => {
    const res = await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'], addressCheckedFor: [{ id: '5ab00000-0000-4000-8000-0000000000a1', stamp: null }] })
    expect(res).toEqual({ ok: true, approved: 0, alreadyCurrent: 0, needSingleApproval: 0, failed: [{ submissionId: '5ab00000-0000-4000-8000-0000000000a1', error: ADDRESS_BULK_CONFIRM }] })
    expect(claimCalls()).toHaveLength(0)
  })

  it('a failed submissions read approves nothing', async () => {
    m.bulkSubs.current = null as any
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'], addressCheckedFor: confirm('5ab00000-0000-4000-8000-0000000000a1') })).toEqual({ error: ADDRESS_CHECK_UNAVAILABLE })
    expect(claimCalls()).toHaveLength(0)
  })
})

describe('F5: the detail loader and Decide on a correction', () => {
  const CORRECTION = { approver_check: 'corrected', new_street: 'Typed Ave', new_barangay: null, new_city: 'Typed City', new_province: null }
  beforeEach(() => {
    for (const k of Object.keys(h)) delete h[k]
    m.addrRow.current = null
    m.sub.current = { ...m.sub.current, status: 'pending', document_types: { key: 'nbi_clearance', label: 'NBI', reminder_days: [60, 30, 7] } }
    const base = m.rpc.getMockImplementation()!
    m.rpc.mockImplementation(async (name: string, args?: any) => {
      if (name in h) { const v = h[name]; return typeof v === 'function' ? (v as any)(args) : v }
      if (name === 'doc201_renewal_decide_correction') return { data: { status: 'applied', saved: VALUE }, error: null, status: 200 }
      return base(name, args)
    })
  })

  it('check mode returns the on-file address only (no proposed text) for a pending same / legacy row, and refuses a non-address document', async () => {
    const res: any = await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(res.data).toMatchObject({ mode: 'check', state: 'pending', onFile: ON_FILE, proposed: { street: null, barangay: null, city: null, province: null } })
    m.sub.current = { ...m.sub.current, document_types: { key: 'medical_cert' } }
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
  })

  // Catches: a stuck-claim address renewal (queue shows it pending) answering ADDRESS_NOT_DECIDABLE, so the reviewer can never Approve it.
  it('a STALE claim (approved, claim set, older than the cutoff) loads as pending; a fresh claim is still not decidable', async () => {
    const stale = new Date(Date.now() - 10 * 60_000).toISOString()
    m.sub.current = { ...m.sub.current, status: 'approved', claim_id: 'claim-old', decided_at: stale }
    m.waiting.current = { ids: [], total: 0 }
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toMatchObject({ ok: true, data: { mode: 'check', state: 'pending', onFile: ON_FILE } })
    m.sub.current = { ...m.sub.current, decided_at: new Date(Date.now() - 60_000).toISOString() }
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
  })

  it('correction mode returns the typed address only for a waiting owned correction; a provisional one is not decidable; view-only gets nothing', async () => {
    m.sub.current = { ...m.sub.current, status: 'approved' }
    m.approvalRow.current = CORRECTION
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, data: { mode: 'correction', state: 'waiting', proposed: { street: 'Typed Ave', barangay: null, city: 'Typed City', province: null }, onFile: ON_FILE, changedSinceUpload: false } })
    m.waiting.current = { ids: [], total: 0 } // provisional or already decided: the one waiting rule does not name it
    m.waiting.current.ids = []
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
    m.gate.ok = false
    expect(await loadRenewalAddressDetail({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Not allowed.' })
  })

  it('Decide on a correction calls the correction function with a p_op (never the F4 function); a stale baseline is refused without calling it', async () => {
    m.sub.current = { ...m.sub.current, status: 'approved' }
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ ok: true, address: 'applied' })
    expect(rpcNames('doc201_renewal_decide_correction')[0][1].p_op).toMatch(/^[0-9a-f-]{36}$/)
    expect(rpcNames('doc201_renewal_decide_address')).toHaveLength(0)
    m.rpc.mockClear()
    m.onFile.current = { ...ON_FILE, street: 'Changed St' }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_CHANGED })
    expect(rpcNames('doc201_renewal_decide_correction')).toHaveLength(0)
  })

  it('no_approval_row is reported as not decidable, not as waiting', async () => {
    m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 }
    h.doc201_renewal_decide_correction = { data: { status: 'no_approval_row' }, error: null, status: 200 }
    expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_NOT_DECIDABLE })
  })

  describe('after a lost response (R-P2-6), the op identifies THIS call', () => {
    const lost = (decidedBy: string, opOf: (own: string) => string, decision = 'applied') => {
      let own = ''
      h.doc201_renewal_decide_correction = (a: any) => { own = a.p_op; return { data: null, error: { code: '08006' }, status: 0 } }
      h.doc201_renewal_address_approval_recovery = () => ({ data: [{ owned: true, approver_check: 'corrected', address_decision: decision, address_decided_by: decidedBy, address_decision_op: opOf(own) }], error: null, status: 200 })
    }
    beforeEach(() => { m.waiting.current = { ids: ['5ab00000-0000-4000-8000-0000000000a1'], total: 1 } })

    it('a decision stamped by ANOTHER reviewer is not this reviewer: already decided, no audit under their name', async () => {
      lost('u9', (own) => own)
      expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_ALREADY_DECIDED })
      expect(auditDecisions()).toHaveLength(0)
    })

    it('the same user other tab (a different op, the same decision) is not audited as this call', async () => {
      lost('u1', () => 'another-tab-op')
      expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_ALREADY_DECIDED })
      expect(auditDecisions()).toHaveLength(0)
    })

    it('this call Apply is reported applied and audited once, although the saved label (alias city) differs from the typed city', async () => {
      // the address now on file is the canonical label, not the typed city: the op alone attributes the decision to this call
      lost('u1', (own) => own)
      expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ ok: true, address: 'applied' })
      expect(auditDecisions()).toHaveLength(1)
      expect(JSON.stringify(auditDecisions()[0])).not.toMatch(/Sample Ave|Sample City|Old Sample/)
    })

    it('a decision the database reports as already taken is never audited', async () => {
      h.doc201_renewal_decide_correction = { data: { status: 'already_decided_other' }, error: null, status: 200 }
      expect(await decideRenewalAddress({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...APPLY })).toEqual({ error: ADDRESS_ALREADY_DECIDED })
      expect(auditDecisions()).toHaveLength(0)
    })
  })
})
