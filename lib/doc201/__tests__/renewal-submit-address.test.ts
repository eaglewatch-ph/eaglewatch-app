import { describe, expect, it, vi, beforeEach } from 'vitest'

// The address check on a renewal upload (F4b). Each test names the production failure it catches.
vi.mock('server-only', () => ({}))
const { stamp, audit, onFile } = vi.hoisted(() => ({
  stamp: vi.fn(async () => ({ ok: true })),
  audit: vi.fn(async () => {}),
  onFile: { current: { street: '1 Sample St', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' } as Record<string, string | null> },
}))
vi.mock('@/lib/doc201/renewal-server', () => ({ stampPendingMarker: stamp, clearMarkerAndStub: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))
const reads = vi.hoisted(() => ({ n: 0 }))
vi.mock('@/lib/option-lists/load', () => ({ loadCityOptionsForSession: async () => [{ id: 'c1', label: 'Sample City' }] }))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: async (ids: string[]) => { reads.n++; return new Map(ids.map((id) => [id, onFile.current])) },
}))

import { performRenewalSubmit, type RenewalSubmitInput } from '../renewal-submit'
import { loadAddressForUpload } from '../renewal-address-load'
import { addressSnapshot } from '../renewal-address-server'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const EMP = { id: 'emp-1', full_name: 'Juan', detachment_id: 'det-1', status: 'active' }
const input = (docKey: string, address?: RenewalSubmitInput['address'], extra: Record<string, unknown> = {}): RenewalSubmitInput => ({
  employeeId: 'emp-1', docKey: docKey as RenewalSubmitInput['docKey'], proposedExpiry: addDaysPHT(todayPHT(), 200), issueDate: null, documentNumber: null,
  filePath: `renewals/emp-1/${docKey}/abc-scan.pdf`, fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf', address, ...extra,
})
const seen = () => addressSnapshot('emp-1', onFile.current)
const OPTS = { submittedBy: 'u-1', authorize: () => ({ ok: true as const }) }
// the employees row as the submit core reads it: ONE row with the gate fields and the address; later reads (the refusal re-read) can differ
const emp = { reads: 0, later: null as Record<string, unknown> | null }
// the supervisor path: one rpc statement returns the gate row, the scope verdict and (in scope only) the address; one queued answer per call
const scopedRows = { queue: [] as Array<Record<string, unknown> | null> }
const SCOPED = { id: 'emp-1', full_name: 'Juan', detachment_id: 'det-1', status: 'active', in_scope: true, street: '1 Sample St', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' }
const OUT_OF_SCOPE = { ...SCOPED, in_scope: false, street: null, barangay: null, city: null, province: null }

function fakeAdmin(rpcError: { code: string; message?: string } | null = null) {
  const inserts: Array<Record<string, unknown>> = []
  const selects: Array<[string, string]> = []
  const rpcs: Array<[string, any]> = []
  const admin = {
    async rpc(name: string, args: any) {
      rpcs.push([name, args])
      if (name === 'renewal_scan_is_fresh') return { data: true, error: null }
      if (name === 'doc201_employee_gate_for_user') { const row = scopedRows.queue.shift() ?? null; return { data: row ? [row] : [], error: null } }
      if (name === 'doc201_file_renewal_with_address') {
        return rpcError ? { data: null, error: rpcError, status: 409 } : { data: { status: 'ok', submission_id: args.p_submission.id }, error: null, status: 200 }
      }
      return { data: null, error: null }
    },
    from(table: string) {
      const q: any = {}
      q.select = (cols: string) => { selects.push([table, cols]); return q }; q.eq = () => q; q.limit = () => q; q.delete = () => q
      q.insert = (p: Record<string, unknown>) => { inserts.push(p); return q }
      q.single = async () => ({ data: { id: inserts[inserts.length - 1]?.id }, error: null, status: 201 })
      q.maybeSingle = async () => {
        if (table === 'employees') { emp.reads++; return { data: { ...EMP, ...onFile.current, ...(emp.reads > 1 ? emp.later : {}) }, error: null } }
        if (table === 'document_types') return { data: { id: 'type-1' }, error: null }
        return { data: null, error: null }
      }
      return q
    },
  }
  return { admin, inserts, rpcs, selects }
}
// every filing refusal keeps the client's scan: no lookup can prove a same-path twin will not commit after it
const KEEP = { submissionMayExist: true, scanInUse: true } as const
const wrote = (f: ReturnType<typeof fakeAdmin>) => f.inserts.length + f.rpcs.filter(([n]) => n === 'doc201_file_renewal_with_address').length

beforeEach(() => { vi.clearAllMocks(); scopedRows.queue = []; reads.n = 0; emp.reads = 0; emp.later = null; onFile.current = { street: '1 Sample St', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' } })

describe('performRenewalSubmit address check', () => {
  it('an address document sent with no answer is refused before anything is written (a clearance filed without the address question)', async () => {
    const f = fakeAdmin()
    expect(await performRenewalSubmit(f.admin, input('nbi_clearance'), OPTS)).toEqual({ error: 'Please confirm the address.' })
    expect(wrote(f)).toBe(0)
  })

  it('"same" with nothing on file is refused (a guard cannot confirm an address that does not exist)', async () => {
    onFile.current = { street: null, barangay: null, city: null, province: null }
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('police_clearance', { check: 'same', seenSnapshot: seen() }), OPTS)
    expect(r).toEqual({ error: 'No address is on file — enter the address shown on the document.' })
    expect(wrote(f)).toBe(0)
  })

  it('an address that changed between display and submit returns address_changed with the fresh address and writes nothing', async () => {
    const shown = seen()
    onFile.current = { ...onFile.current, street: '9 New St' }
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('barangay_clearance', { check: 'same', seenSnapshot: shown }), OPTS)
    expect(r).toMatchObject({ code: 'address_changed', freshAddress: { address: { street: '9 New St' }, snapshot: seen() } })
    expect(wrote(f)).toBe(0)
  })

  it('an address document goes through the one-transaction RPC; the stored hash is the SERVER snapshot, a client-sent hash is ignored; LESC is covered', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('lesc', { check: 'different', proposed: { street: ' 2  Other St ', barangay: null, city: 'Other City', province: null }, seenSnapshot: seen(), ...({ address_on_file_hash: 'f'.repeat(64) } as object) } as never), OPTS)
    expect('ok' in r).toBe(true)
    expect(f.inserts).toHaveLength(0)
    const call = f.rpcs.find(([n]) => n === 'doc201_file_renewal_with_address')!
    expect(call[1].p_address).toEqual({
      address_check: 'different', proposed_street: '2 Other St', proposed_barangay: null, proposed_city: 'Other City', proposed_province: null, address_on_file_hash: seen(),
      // the on-file address the server read, for the filing transaction's compare-and-swap
      expected_street: '1 Sample St', expected_barangay: 'Sample Brgy', expected_city: 'Sample City', expected_province: 'Sample Prov',
      expected_detachment_id: 'det-1', expected_status: 'active',
      scope_user_id: null,   // no supervisor caller: no scope check in the filing transaction
    })
    expect(call[1].p_submission).toMatchObject({ employee_id: 'emp-1', id: expect.any(String) })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201_renewal.submit', metadata: expect.objectContaining({ addressCheck: 'different' }) }))
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/Other St|Sample/)
  })

  it('a different address with no city is refused before any write', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'different', proposed: { street: 'x', barangay: null, city: '  ', province: null }, seenSnapshot: seen() }), OPTS)
    expect('error' in r).toBe(true)
    expect(wrote(f)).toBe(0)
  })

  it('a unique-index refusal (23505) from the RPC reaches the existing "already awaiting review" branch, not "could not save"', async () => {
    const f = fakeAdmin({ code: '23505' })
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), OPTS)
    expect(r).toEqual({ error: 'A renewal for this document is already awaiting review.' })
  })

  it('the filing transaction refusing a stale on-file address (HR saved between the snapshot check and the insert) returns address_changed with the fresh address, not a stored "same" for the old one', async () => {
    const shown = seen()
    const f = fakeAdmin({ code: 'P0001', message: 'doc201_address_changed' })
    // HR's save lands after the app's snapshot check: the re-read inside the refusal branch sees the new street
    const origRpc = f.admin.rpc.bind(f.admin)
    f.admin.rpc = async (name: string, args: any) => {
      const r = await origRpc(name, args)
      if (name === 'doc201_file_renewal_with_address') onFile.current = { ...onFile.current, street: '9 New St' }
      return r
    }
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: shown }), OPTS)
    expect(r).toMatchObject({ code: 'address_changed', freshAddress: { address: { street: '9 New St' }, snapshot: seen() } })
    expect(f.inserts).toHaveLength(0)
    expect(stamp).not.toHaveBeenCalled()
  })

  it('the first stale-snapshot answer comes from the SAME single row read that authorized the caller (no second read to leak a post-transfer address)', async () => {
    const shown = seen()
    onFile.current = { ...onFile.current, street: '9 New St' }
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: shown }), OPTS)
    expect(r).toMatchObject({ code: 'address_changed', freshAddress: { address: { street: '9 New St' } } })
    expect(emp.reads).toBe(1)
  })

  it.each([
    ['doc201_address_changed', { detachment_id: 'det-other' }, { error: 'This guard is not in your detachment scope.', ...KEEP }],
    ['doc201_filing_gate_changed', { detachment_id: 'det-other' }, { error: 'This guard is not in your detachment scope.', ...KEEP }],
    ['doc201_address_changed', { status: 'resigned', street: '9 New St' }, { error: 'This guard is no longer active.', ...KEEP }],
    ['doc201_filing_gate_changed', { status: 'resigned' }, { error: 'This guard is no longer active.', ...KEEP }],
  ])('%s with the guard moved out of scope / inactive since the read: a plain error and NO address text (a former supervisor never sees the new address)', async (message, later, expected) => {
    emp.later = { ...later, street: '9 New St' }
    const f = fakeAdmin({ code: 'P0001', message })
    const scoped = { ...OPTS, authorize: async (e: { detachment_id: string | null }) => (e.detachment_id === 'det-1' ? { ok: true as const } : { error: 'This guard is not in your detachment scope.' }) }
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), scoped)
    expect(r).toEqual(expected)
    expect(JSON.stringify(r)).not.toMatch(/New St|Sample/)
    expect(stamp).not.toHaveBeenCalled()
  })

  it('a filing refused for a changed gate that the caller STILL passes is answered as address_changed with the fresh address, and ALWAYS keeps the scan (no lookup can prove a same-path retry will not commit after it; a plain answer would make the dialog delete its scan)', async () => {
    emp.later = { street: '9 New St' }
    const f = fakeAdmin({ code: 'P0001', message: 'doc201_filing_gate_changed' })
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), OPTS)
    expect(r).toMatchObject({ code: 'address_changed', ...KEEP, freshAddress: { address: { street: '9 New St' } } })
  })

  it('a caller whose scope was withdrawn during the request (async authorize refuses on the re-run) gets a plain error and no address text on the refusal', async () => {
    emp.later = { street: '9 New St' }
    const f = fakeAdmin({ code: 'P0001', message: 'doc201_address_changed' })
    let calls = 0
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, authorize: async () => (++calls === 1 ? { ok: true as const } : { error: 'This guard is not in your detachment scope.' }) })
    expect(r).toEqual({ error: 'This guard is not in your detachment scope.', ...KEEP })
    expect(JSON.stringify(r)).not.toMatch(/New St|Sample/)
  })

  it('a supervisor is scoped IN the statement that reads the guard: out of scope on the first read is refused with no address and no separate employees read (a transfer plus a reassignment between two reads cannot leak an address)', async () => {
    scopedRows.queue = [OUT_OF_SCOPE]
    onFile.current = { ...onFile.current, street: '9 New St' }
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, supervisorUserId: 'sup-1' })
    expect(r).toEqual({ error: 'This guard is not in your detachment scope.' })
    expect(JSON.stringify(r)).not.toMatch(/New St|Sample/)
    expect(f.rpcs.find(([n]) => n === 'doc201_employee_gate_for_user')![1]).toEqual({ p_employee: 'emp-1', p_user: 'sup-1', p_with_address: true })
    expect(emp.reads).toBe(0)
    expect(wrote(f)).toBe(0)
  })

  it('a supervisor whose scope is gone by the refusal re-read gets a plain keep-scan error and NO fresh address (the re-read is the same one scoped statement)', async () => {
    scopedRows.queue = [SCOPED, OUT_OF_SCOPE]
    const f = fakeAdmin({ code: 'P0001', message: 'doc201_address_changed' })
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, supervisorUserId: 'sup-1' })
    expect(r).toEqual({ error: 'This guard is not in your detachment scope.', ...KEEP })
    expect(emp.reads).toBe(0)
  })

  it('an out-of-scope supervisor naming an INACTIVE guard gets the scope error, not "no longer active" (employment status is not disclosed outside scope), on the first read and on the refusal re-read', async () => {
    scopedRows.queue = [{ ...OUT_OF_SCOPE, status: 'resigned' }]
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, supervisorUserId: 'sup-1' })
    expect(r).toEqual({ error: 'This guard is not in your detachment scope.' })
    scopedRows.queue = [SCOPED, { ...OUT_OF_SCOPE, status: 'resigned' }]
    const g = fakeAdmin({ code: 'P0001', message: 'doc201_filing_gate_changed' })
    const r2 = await performRenewalSubmit(g.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, supervisorUserId: 'sup-1' })
    expect(r2).toEqual({ error: 'This guard is not in your detachment scope.', ...KEEP })
  })

  it('a supervisor caller\'s id travels in the filing payload so the transaction re-checks their scope (an unassignment after the gate read refuses the filing)', async () => {
    scopedRows.queue = [SCOPED]
    const f = fakeAdmin()
    await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'same', seenSnapshot: seen() }), { ...OPTS, supervisorUserId: 'sup-1' })
    expect(f.rpcs.find(([n]) => n === 'doc201_file_renewal_with_address')![1].p_address).toMatchObject({ scope_user_id: 'sup-1' })
  })

  it('a "different" answer identical to the address on file is refused before any write (the approver would get a proposal with nothing to apply)', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('nbi_clearance', { check: 'different', proposed: { street: ' 1  Sample St ', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' }, seenSnapshot: seen() }), OPTS)
    expect(r).toEqual({ error: 'That is the address already on file — answer Yes, or change what is different.' })
    expect(wrote(f)).toBe(0)
  })

  it('a non-address document keeps the single insert, never reads the address, and ignores a stray answer', async () => {
    const f = fakeAdmin()
    const r = await performRenewalSubmit(f.admin, input('neuro_psych', { check: 'same', seenSnapshot: 'x' }), OPTS)
    expect('ok' in r).toBe(true)
    expect(f.inserts).toHaveLength(1)
    expect(f.rpcs.some(([n]) => n === 'doc201_file_renewal_with_address')).toBe(false)
    expect(reads.n).toBe(0)
    // the service-role employee read selects the gate fields alone: the home address is never read for a non-address renewal
    const empSelects = f.selects.filter(([t]) => t === 'employees').map(([, c]) => c)
    expect(empSelects.length).toBeGreaterThan(0)
    for (const c of empSelects) expect(c).not.toMatch(/street|barangay|city|province/)
  })
})

describe('loadAddressForUpload (the three surface loaders run behind their own authorize)', () => {
  const ADDR_ROW = { street: '1 Sample St', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' }
  const adminReads = { n: 0 }
  const adminWith = (emp: unknown) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { adminReads.n++; return { data: emp, error: null } } }) }) }) })
  const ID = '11111111-1111-4111-8111-111111111111'
  beforeEach(() => { adminReads.n = 0 })

  it('a non-address key returns null WITHOUT reading anything', async () => {
    const res = await loadAddressForUpload(adminWith(null), ID, 'medical_cert', () => ({ ok: true }), 'test')
    expect(res).toEqual({ ok: true, data: null })
    expect(adminReads.n).toBe(0)
  })

  it('a caller the surface does not authorize (supervisor outside the detachments, guard for another employee) gets an error and no address', async () => {
    const res = await loadAddressForUpload(adminWith({ id: ID, detachment_id: 'other', status: 'on_duty', ...ADDR_ROW }), ID, 'nbi_clearance', () => ({ error: 'This guard is not in your detachment scope.' }), 'test')
    expect(res).toEqual({ error: 'This guard is not in your detachment scope.' })
    expect(JSON.stringify(res)).not.toMatch(/Sample/)
  })

  it('an in-scope supervisor is refused the address of a resigned guard (the portal excludes them and the submit refuses the renewal)', async () => {
    const res = await loadAddressForUpload(adminWith({ id: ID, detachment_id: 'd', status: 'resigned', ...ADDR_ROW }), ID, 'nbi_clearance', () => ({ ok: true }), 'test')
    expect(res).toEqual({ error: 'This guard is no longer active.' })
    expect(JSON.stringify(res)).not.toMatch(/Sample/)
  })

  it('authorize runs on the SAME row the address comes from (one read: a transfer plus an address change cannot land between the gate and the address)', async () => {
    const seenByAuthorize: unknown[] = []
    const res = await loadAddressForUpload(adminWith({ id: ID, detachment_id: 'd', status: 'on_duty', ...ADDR_ROW }), ID, 'nbi_clearance', (e) => { seenByAuthorize.push(e); return { ok: true } }, 'test')
    expect(adminReads.n).toBe(1)
    expect(seenByAuthorize).toEqual([expect.objectContaining({ id: ID, detachment_id: 'd', street: '1 Sample St' })])
    expect(res).toMatchObject({ ok: true, data: { address: { street: '1 Sample St' } } })
  })

  it('a supervisor out of scope gets the scope error from the same statement that would have returned the address, and no employees table read', async () => {
    const rpc = vi.fn(async () => ({ data: [{ ...OUT_OF_SCOPE, id: ID }], error: null }))
    const admin = { rpc, from: () => { throw new Error('the supervisor path must not read employees separately') } }
    const res = await loadAddressForUpload(admin, ID, 'nbi_clearance', () => ({ ok: true }), 'test', 'sup-1')
    expect(res).toEqual({ error: 'This guard is not in your detachment scope.' })
    expect(rpc).toHaveBeenCalledWith('doc201_employee_gate_for_user', { p_employee: ID, p_user: 'sup-1', p_with_address: true })
  })

  it('an authorized caller gets the address and the server snapshot of exactly that value', async () => {
    const res = await loadAddressForUpload(adminWith({ id: ID, detachment_id: 'd', status: 'on_duty', ...ADDR_ROW }), ID, 'lesc', () => ({ ok: true }), 'test')
    expect(res).toEqual({ ok: true, data: { address: onFile.current, snapshot: addressSnapshot(ID, onFile.current), cities: ['Sample City'] } })
  })
})
