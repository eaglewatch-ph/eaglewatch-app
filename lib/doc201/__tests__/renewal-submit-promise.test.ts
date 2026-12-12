import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

// The hard-copy promise rides IN the submission INSERT (plan R9-1): minted server-side, validated against the PHT day of made_at,
// promiser derived by the wrapper, collected needs a real supervisor. Nothing is written when the promise is refused.
vi.mock('server-only', () => ({}))
const { stamp, audit } = vi.hoisted(() => ({ stamp: vi.fn(async () => ({ ok: true })), audit: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-server', () => ({ stampPendingMarker: stamp, clearMarkerAndStub: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))

import { performRenewalSubmit, type RenewalSubmitInput, type SubmissionPromiser } from '../renewal-submit'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const EMP = { id: 'emp-1', full_name: 'Juan', detachment_id: 'det-1', status: 'active' }
const base = (hardCopy?: RenewalSubmitInput['hardCopy']): RenewalSubmitInput => ({
  employeeId: 'emp-1', docKey: 'neuro_psych', proposedExpiry: addDaysPHT(todayPHT(), 200), issueDate: null, documentNumber: null,
  filePath: 'renewals/emp-1/neuro_psych/abc-scan.pdf', fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf',
  ...(hardCopy ? { hardCopy } : {}),
})

function fakeAdmin(supervisorOk: boolean | 'error' = true) {
  const inserts: Array<Record<string, unknown>> = []
  const rpcs: Array<[string, any]> = []
  const admin = {
    async rpc(name: string, args: any) {
      rpcs.push([name, args])
      if (name === 'renewal_scan_is_fresh') return { data: true, error: null }
      if (name === 'doc201_hard_copy_supervisor_ok') return supervisorOk === 'error' ? { data: null, error: { code: 'XX000' } } : { data: supervisorOk, error: null }
      return { data: null, error: null }
    },
    from(table: string) {
      const q: any = {}
      let op = 'select'
      q.select = () => q
      q.eq = () => q
      q.limit = () => q
      q.insert = (p: Record<string, unknown>) => { op = 'insert'; inserts.push(p); return q }
      q.delete = () => q
      q.single = async () => ({ data: { id: inserts[inserts.length - 1]?.id }, error: null })
      q.maybeSingle = async () => {
        if (table === 'employees') return { data: EMP, error: null }
        if (table === 'document_types') return { data: { id: 'type-1' }, error: null }
        return { data: null, error: null }   // no record yet, scan path free
      }
      void op
      return q
    },
  }
  return { admin, inserts, rpcs }
}

const GUARD: SubmissionPromiser = { role: 'guard', employeeId: 'emp-1' }
const SUP: SubmissionPromiser = { role: 'supervisor', userId: 'sup-user' }

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.useRealTimers() })

describe('performRenewalSubmit hard-copy promise', () => {
  it('no choice: the INSERT carries no promise columns', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, base(), { submittedBy: 'sup-user', authorize: () => ({ ok: true }) })
    expect('ok' in r).toBe(true)
    expect(Object.keys(f.inserts[0]).some((k) => k.startsWith('hard_copy_'))).toBe(false)
  })

  it('"guard will pass": promiser = the guard, recorded_by = the submitting supervisor, id minted server-side, in the INSERT', async () => {
    const f = fakeAdmin()
    const promisedBy = addDaysPHT(todayPHT(), 7)
    const r = await performRenewalSubmit(f.admin, base({ kind: 'guard_will_pass', promisedBy }), {
      submittedBy: 'sup-user', authorize: () => ({ ok: true }), promiserFor: (kind) => (kind === 'guard_will_pass' ? GUARD : SUP),
    })
    expect('ok' in r).toBe(true)
    expect(f.inserts).toHaveLength(1)
    expect(f.inserts[0]).toMatchObject({
      hard_copy_promised_by: promisedBy, hard_copy_promise_kind: 'will_submit', hard_copy_collected_on: null,
      hard_copy_promiser_role: 'guard', hard_copy_promiser_employee_id: 'emp-1', hard_copy_promiser_user_id: null,
      hard_copy_promise_recorded_by: 'sup-user',
    })
    expect(String(f.inserts[0].hard_copy_promise_id)).toMatch(/^[0-9a-f-]{36}$/)
    expect(typeof f.inserts[0].hard_copy_promise_made_at).toBe('string')
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.promised', resourceId: f.inserts[0].id }))
  })

  it('"original collected": promiser = the supervisor, collected_on = today PHT, supervisor standing checked by the SQL helper', async () => {
    const f = fakeAdmin(true)
    const promisedBy = addDaysPHT(todayPHT(), 3)
    const r = await performRenewalSubmit(f.admin, base({ kind: 'collected', promisedBy }), {
      submittedBy: 'sup-user', authorize: () => ({ ok: true }), promiserFor: () => SUP,
    })
    expect('ok' in r).toBe(true)
    expect(f.inserts[0]).toMatchObject({
      hard_copy_promise_kind: 'collected', hard_copy_collected_on: todayPHT(), hard_copy_promiser_role: 'supervisor',
      hard_copy_promiser_user_id: 'sup-user', hard_copy_promiser_employee_id: null,
    })
    expect(f.rpcs.find(([n]) => n === 'doc201_hard_copy_supervisor_ok')![1]).toEqual({
      p_user_id: 'sup-user', p_detachment_id: 'det-1', p_today: todayPHT(),
    })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.collected' }))
  })

  it.each([
    ['not a supervisor of the detachment', false],
    ['helper error', 'error' as const],
  ])('collected refused when %s: nothing inserted', async (_n, ok) => {
    const f = fakeAdmin(ok)
    const r = await performRenewalSubmit(f.admin, base({ kind: 'collected', promisedBy: addDaysPHT(todayPHT(), 3) }), {
      submittedBy: 'admin-user', authorize: () => ({ ok: true }), promiserFor: () => SUP,
    })
    expect('error' in r).toBe(true)
    expect(f.inserts).toHaveLength(0)
  })

  it('a guard cannot promise for another guard', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, base({ kind: 'guard_will_pass', promisedBy: addDaysPHT(todayPHT(), 3) }), {
      submittedBy: 'g-user', authorize: () => ({ ok: true }), promiserFor: () => ({ role: 'guard', employeeId: 'other-guard' }),
    })
    expect(r).toEqual({ error: 'A guard can only set a due date for their own documents.' })
    expect(f.inserts).toHaveLength(0)
  })

  it('a wrapper without promiserFor takes no promises; unknown kinds are refused', async () => {
    const f = fakeAdmin()
    expect(await performRenewalSubmit(f.admin, base({ kind: 'guard_will_pass', promisedBy: addDaysPHT(todayPHT(), 3) }),
      { submittedBy: 'u', authorize: () => ({ ok: true }) })).toEqual({ error: 'Unknown hard-copy choice.' })
    expect(await performRenewalSubmit(f.admin, base({ kind: 'bogus' } as never),
      { submittedBy: 'u', authorize: () => ({ ok: true }), promiserFor: () => GUARD })).toEqual({ error: 'Unknown hard-copy choice.' })
    expect(f.inserts).toHaveLength(0)
  })

  it.each([
    ['yesterday', -1], ['31 days out', 31],
  ])('date %s is refused before any write', async (_n, delta) => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, base({ kind: 'guard_will_pass', promisedBy: addDaysPHT(todayPHT(), delta as number) }), {
      submittedBy: 'u', authorize: () => ({ ok: true }), promiserFor: () => GUARD,
    })
    expect('error' in r).toBe(true)
    expect(f.inserts).toHaveLength(0)
  })

  it('bounds follow the PHT day, not the UTC day: 23:30 UTC on 9 Nov is already 10 Nov in Manila', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-09T23:30:00Z'))   // 2026-11-10 07:30 PHT
    const refused = fakeAdmin()
    const a = await performRenewalSubmit(refused.admin, { ...base({ kind: 'guard_will_pass', promisedBy: '2026-11-09' }), proposedExpiry: '2027-06-01' }, {
      submittedBy: 'u', authorize: () => ({ ok: true }), promiserFor: () => GUARD,
    })
    expect('error' in a).toBe(true)                       // 9 Nov is yesterday in PHT
    expect(refused.inserts).toHaveLength(0)
    const okF = fakeAdmin()
    const b = await performRenewalSubmit(okF.admin, { ...base({ kind: 'guard_will_pass', promisedBy: '2026-11-10' }), proposedExpiry: '2027-06-01' }, {
      submittedBy: 'u', authorize: () => ({ ok: true }), promiserFor: () => GUARD,
    })
    expect('ok' in b).toBe(true)                          // today PHT is allowed
    expect(okF.inserts[0].hard_copy_promised_by).toBe('2026-11-10')
    const edge = fakeAdmin()
    const c = await performRenewalSubmit(edge.admin, { ...base({ kind: 'guard_will_pass', promisedBy: '2026-12-10' }), proposedExpiry: '2027-06-01' }, {
      submittedBy: 'u', authorize: () => ({ ok: true }), promiserFor: () => GUARD,
    })
    expect('ok' in c).toBe(true)                          // today + 30
  })
})
