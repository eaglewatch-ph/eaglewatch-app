import { beforeEach, describe, expect, it, vi } from 'vitest'

// recordHardCopy / getScanHistoryUrl / purgeScanHistory (lib/doc201/copy-actions.ts). The REAL document-edit gate and the REAL
// canViewSection run (only their inputs are scripted), so a broken gate fails here.

const GUARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_GUARD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const GEN = '11111111-1111-4111-8111-111111111111'
const SUB = '33333333-3333-4333-8333-333333333333'
const NO_PERMISSION = "You don't have permission to do that."

const h = vi.hoisted(() => ({
  today: '2026-11-09',
  editSections: { deployment: true, 'human-resources': true } as Record<string, boolean>,
  viewSections: { deployment: true, 'human-resources': true } as Record<string, boolean>,
  isAdmin: true,
  signedIn: true,
  viewerEmployeeId: null as string | null,
  viewerReadFails: false,
  history: null as any,
  docType: null as { data: { hr_only: boolean } | null; error: { code: string } | null } | null,
  guardDetachment: null as string | null,
  assigned: [] as any[],
  coverage: [] as any[],
  rpcs: [] as Array<{ fn: string; args: any }>,
  rpcResults: {} as Record<string, any>,
  eqs: [] as Array<[string, string, unknown]>,
  removeSpy: vi.fn(),
  removeResult: { error: null as any },
  signResult: { data: { signedUrl: 'https://signed/x' } as any, error: null as any },
  order: [] as string[],
  revalidate: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: (p: string) => h.revalidate(p) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (a: unknown) => { h.audit(a); return Promise.resolve() } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))
import { gate as gateMock } from '@/lib/rate-limit/wrap'
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => h.today }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async (s: string) => (h.editSections[s] ? { ok: true } : { ok: false, error: 'Read-only access for your classification' })),
}))
vi.mock('@/lib/admin-rbac/access', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')
  return {
    ...actual,
    // A classified admin whose restriction rows deny exactly the sections switched off in h.viewSections.
    getAdminAccess: vi.fn(async () => (h.signedIn ? {
      userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: h.isAdmin,
      classifications: ['hr'], managerClassifications: [],
      restrictions: new Set(Object.entries(h.viewSections).filter(([, ok]) => !ok).map(([s]) => `hr:${s}:read`)),
    } : null)),
  }
})
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => { if (!h.isAdmin) throw new Error('Forbidden: admin role required') }),
  getAuthUser: vi.fn(async () => (h.signedIn ? { id: 'u1', email: null } : null)),
  findEmployeeIdForUserOrThrow: vi.fn(async () => { if (h.viewerReadFails) throw new Error('Could not load employee lookup: db down'); return h.viewerEmployeeId }),
}))
vi.mock('@/lib/storage/path-scope', () => ({ isEmployeeDocumentPath: (p: string, e: string) => p.startsWith(`${e}/`) }))

function makeAdmin() {
  return {
    from: (table: string) => {
      const q: any = {}
      q.select = () => q
      q.eq = (c: string, v: unknown) => { h.eqs.push([table, c, v]); return q }
      q.maybeSingle = async () => (table === 'document_types' && h.docType ? h.docType : {
        data: table === 'doc201_scan_history' ? h.history : table === 'employees' ? { detachment_id: h.guardDetachment } : null,
        error: null,
      })
      q.then = (resolve: (v: unknown) => unknown) => resolve({
        data: table === 'detachment_supervisors' ? h.assigned : table === 'dar_supervisor_coverage' ? h.coverage : [], error: null,
      })
      return q
    },
    rpc: async (fn: string, args: any) => {
      h.rpcs.push({ fn, args }); h.order.push(`rpc.${fn}`)
      return h.rpcResults[fn] ?? { data: { status: 'ok', receipt_id: 5 }, error: null, status: 200 }
    },
    storage: { from: () => ({
      remove: async (p: string[]) => { h.order.push('storage.remove'); h.removeSpy(p); return h.removeResult },
      createSignedUrl: async () => h.signResult,
    }) },
  }
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeAdmin() }))

import { getScanHistoryUrl, purgeScanHistory, recordHardCopy } from '@/lib/doc201/copy-actions'

beforeEach(() => {
  h.today = '2026-11-09'
  h.editSections = { deployment: true, 'human-resources': true }
  h.viewSections = { deployment: true, 'human-resources': true }
  h.isAdmin = true; h.signedIn = true; h.viewerEmployeeId = null; h.viewerReadFails = false
  h.history = { id: 7, employee_id: GUARD, file_path: `${GUARD}/t/x.pdf`, purge_state: null }
  h.guardDetachment = DET; h.assigned = []; h.coverage = []; h.docType = null
  h.rpcs = []; h.rpcResults = {}; h.eqs = []; h.order = []
  h.removeSpy.mockReset(); h.removeResult = { error: null }
  h.signResult = { data: { signedUrl: 'https://signed/x' }, error: null }
  h.revalidate.mockReset(); h.audit.mockReset()
})

const current = { employeeId: GUARD, docKey: 'nbi_clearance', action: 'received' as const, receivedOn: '2026-11-06', note: ' bring back ', expectedGeneration: GEN, expectedReceiptId: null }

describe('recordHardCopy — gate', () => {
  it('an admin WITHOUT edit rights on either section is refused before anything runs', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect(await recordHardCopy(current)).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a non-admin throws (requireAdmin) and reaches nothing', async () => {
    h.isAdmin = false
    await expect(recordHardCopy(current)).rejects.toThrow('Forbidden')
    expect(h.rpcs).toHaveLength(0)
  })
  it('edit rights on ONE of the two sections is enough (the document-edit shape)', async () => {
    h.editSections = { deployment: false, 'human-resources': true }
    expect('ok' in (await recordHardCopy(current))).toBe(true)
  })
})

describe('recordHardCopy — writer arguments and statuses', () => {
  it('current lane: the 11 arguments, the session profile as actor, the request PHT day as today, the note trimmed', async () => {
    expect(await recordHardCopy(current)).toEqual({ ok: true, data: { receiptId: 5 } })
    expect(h.rpcs[0]).toEqual({ fn: 'doc201_record_hard_copy', args: {
      p_employee_id: GUARD, p_doc_key: 'nbi_clearance', p_action: 'received', p_received_on: '2026-11-06', p_note: 'bring back',
      p_expected_generation: GEN, p_expected_receipt_id: null, p_clears_id: null, p_actor: 'u1', p_today: '2026-11-09', p_for_submission_id: null,
    } })
  })
  it('pending lane: sends the submission, never a generation', async () => {
    await recordHardCopy({ employeeId: GUARD, docKey: 'lesc', action: 'received', receivedOn: '2026-11-09', expectedReceiptId: null, forSubmissionId: SUB })
    expect(h.rpcs[0].args).toMatchObject({ p_for_submission_id: SUB, p_expected_generation: null, p_doc_key: 'lesc' })
  })
  it('cleared: undo by receipt id, expected receipt carried', async () => {
    await recordHardCopy({ employeeId: GUARD, docKey: 'nbi_clearance', action: 'cleared', expectedGeneration: GEN, expectedReceiptId: 41, clearsReceiptId: 41 })
    expect(h.rpcs[0].args).toMatchObject({ p_action: 'cleared', p_clears_id: 41, p_expected_receipt_id: 41, p_received_on: null })
  })
  it('both lanes, neither lane, a future date, a long note, the licence record key, an undo with no receipt: refused without calling the writer', async () => {
    for (const bad of [
      { ...current, forSubmissionId: SUB },
      { ...current, expectedGeneration: undefined },
      { ...current, receivedOn: '2026-11-10' },
      { ...current, note: 'x'.repeat(201) },
      { ...current, docKey: 'security_license' },
      { ...current, action: 'cleared' as const, receivedOn: undefined },
    ]) expect('error' in (await recordHardCopy(bad as any))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
  it('today is the REQUEST day: a date is accepted on its own day and refused the day before', async () => {
    h.today = '2026-11-06'
    expect('ok' in (await recordHardCopy(current))).toBe(true)
    h.today = '2026-11-05'
    expect('error' in (await recordHardCopy(current))).toBe(true)
  })
  it.each([
    ['stale', { status: 'stale' }, 'This document changed since you opened it — refreshed', true],
    ['not_pending', { status: 'not_pending' }, 'That renewal is no longer pending — refreshed', true],
    ['no_document', { status: 'no_document' }, 'This guard has no current document of that type.', undefined],
    ['invalid (future)', { status: 'invalid', reason: 'received_on_future' }, 'The received date cannot be in the future.', undefined],
    ['invalid (unknown reason)', { status: 'invalid', reason: 'unknown_actor' }, 'Could not record the hard copy — check the details and try again.', undefined],
  ])('writer status %s -> fixed user sentence, no revalidate, no audit', async (_n, data, msg, stale) => {
    h.rpcResults.doc201_record_hard_copy = { data, error: null, status: 200 }
    const res = await recordHardCopy(current) as any
    expect(res.error).toBe(msg)
    expect(res.stale).toBe(stale)
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('ok: audited once, the affected pages revalidated once each', async () => {
    await recordHardCopy(current)
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.revalidate.mock.calls.map((c) => c[0])).toEqual([
      `/dashboard/admin/human-resources/employees/${GUARD}`, '/dashboard/admin/deployment/expiring-files',
      '/dashboard/supervisors-portal/expiring-files', '/dashboard/documents',
    ])
  })
  it('a transport failure on the writer is uncertain, with the raw text hidden', async () => {
    h.rpcResults.doc201_record_hard_copy = { data: null, error: { message: 'FATAL secret', code: '' }, status: 0 }
    const res = await recordHardCopy(current) as any
    expect(res.uncertain).toBe(true)
    expect(res.error).not.toContain('secret')
  })
})

describe('getScanHistoryUrl — who may open an old scan', () => {
  it('an admin with 201 view opens it', async () => {
    expect(await getScanHistoryUrl(7)).toEqual({ ok: true, data: { url: 'https://signed/x' } })
  })
  it('an admin WITHOUT the 201 section (and not that guard) is refused', async () => {
    h.viewSections = { deployment: false, 'human-resources': false }
    expect(await getScanHistoryUrl(7)).toEqual({ error: NO_PERMISSION })
  })
  it('the guard opens their own history', async () => {
    h.isAdmin = false; h.viewerEmployeeId = GUARD
    expect('ok' in (await getScanHistoryUrl(7))).toBe(true)
  })
  it("a guard reading ANOTHER guard's history is refused", async () => {
    h.isAdmin = false; h.viewerEmployeeId = OTHER_GUARD
    expect(await getScanHistoryUrl(7)).toEqual({ error: NO_PERMISSION })
  })
  it('a failed employee-link read says try again, not "no permission" (#2196)', async () => {
    h.isAdmin = false; h.viewerEmployeeId = GUARD; h.viewerReadFails = true
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'Could not open the file — try again.' })
  })
  it('a signed-out caller is refused', async () => {
    h.signedIn = false
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'Not signed in' })
  })
  it('an assigned supervisor of the guard detachment opens it, scoped to THAT detachment and supervisor', async () => {
    h.isAdmin = false; h.viewerEmployeeId = 'sup-1'; h.assigned = [{ employee_id: 'sup-1', employees: { status: 'on_duty' } }]
    expect('ok' in (await getScanHistoryUrl(7))).toBe(true)
    expect(h.eqs).toContainEqual(['detachment_supervisors', 'detachment_id', DET])
    expect(h.eqs).toContainEqual(['detachment_supervisors', 'employee_id', 'sup-1'])
  })
  it('a supervisor of ANOTHER detachment (no rows at the guard detachment) is refused', async () => {
    h.isAdmin = false; h.viewerEmployeeId = 'sup-2'
    expect(await getScanHistoryUrl(7)).toEqual({ error: NO_PERMISSION })
  })
  it('R2-F1: an assigned supervisor cannot open an archived resignation letter scan (the storage policy never runs for a signed URL)', async () => {
    h.isAdmin = false; h.viewerEmployeeId = 'sup-1'; h.assigned = [{ employee_id: 'sup-1', employees: { status: 'on_duty' } }]
    h.history = { ...h.history, doc_key: 'resignation_letter' }
    expect(await getScanHistoryUrl(7)).toEqual({ error: NO_PERMISSION })
  })
  it('R2-F1: an admin with 201 view still opens an archived resignation letter scan', async () => {
    h.history = { ...h.history, doc_key: 'resignation_letter' }
    expect(await getScanHistoryUrl(7)).toEqual({ ok: true, data: { url: 'https://signed/x' } })
  })
  // The URL is signed by the service role, so RLS never runs: without this check a supervisor opens an HR-only paper by guessing a history id.
  it.each([
    ['an HR-only type is refused to the assigned supervisor', { data: { hr_only: true }, error: null }, { error: NO_PERMISSION }],
    ['an existing type still opens for the assigned supervisor', { data: { hr_only: false }, error: null }, { ok: true, data: { url: 'https://signed/x' } }],
    ['before the hr_only column exists it still opens', { data: null, error: { code: '42703' } }, { ok: true, data: { url: 'https://signed/x' } }],
    ['any other failed type read opens nothing', { data: null, error: { code: '57014' } }, { error: 'Could not open the file — try again.' }],
  ])('%s', async (_n, docType, result) => {
    h.isAdmin = false; h.viewerEmployeeId = 'sup-1'; h.assigned = [{ employee_id: 'sup-1', employees: { status: 'on_duty' } }]
    h.history = { ...h.history, document_type_id: 'type-1' }; h.docType = docType
    expect(await getScanHistoryUrl(7)).toEqual(result)
  })
  it('the guard opens their own HR-only history, and so does an admin with 201 view', async () => {
    h.history = { ...h.history, document_type_id: 'type-1' }; h.docType = { data: { hr_only: true }, error: null }
    expect('ok' in (await getScanHistoryUrl(7))).toBe(true)
    h.isAdmin = false; h.viewerEmployeeId = GUARD
    expect('ok' in (await getScanHistoryUrl(7))).toBe(true)
  })
  it('a dismissed supervisor loses the assignment', async () => {
    h.isAdmin = false; h.viewerEmployeeId = 'sup-1'; h.assigned = [{ employee_id: 'sup-1', employees: { status: 'dismissed' } }]
    expect('error' in (await getScanHistoryUrl(7))).toBe(true)
  })
  describe('covering supervisor (dar_supervisor_coverage), today = 2026-11-09', () => {
    beforeEach(() => { h.isAdmin = false; h.viewerEmployeeId = 'sup-3' })
    it.each([
      ['coverage starts today', '2026-11-09', '2026-11-12', null, true],
      ['coverage ends today', '2026-11-01', '2026-11-09', null, true],
      ['the day after the coverage ended', '2026-11-01', '2026-11-08', null, false],
      ['coverage starts tomorrow', '2026-11-10', '2026-11-12', null, false],
      ['revoked coverage', '2026-11-01', '2026-11-12', '2026-11-05T01:00:00Z', false],
    ])('%s', async (_n, from, until, revoked, allowed) => {
      h.coverage = [{ covering_from: from, covering_until: until, revoked_at: revoked, employees: { status: 'on_duty' } }]
      expect('ok' in (await getScanHistoryUrl(7))).toBe(allowed)
      expect(h.eqs).toContainEqual(['dar_supervisor_coverage', 'covering_employee_id', 'sup-3'])
    })
  })
  it('a purged row, a missing object and an unknown id all read "File no longer available"', async () => {
    h.history = { ...h.history, purge_state: 'purged' }
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'File no longer available' })
    // R1-F2: a removal already requested (storage delete failed, row still 'pending') is not openable either
    h.history = { ...h.history, purge_state: 'pending' }
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'File no longer available' })
    h.history = { ...h.history, purge_state: null }
    h.signResult = { data: null, error: { message: 'Object not found' } }
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'File no longer available' })
    h.history = null
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'File no longer available' })
  })
  it("a path outside the guard's folder is never signed", async () => {
    h.history = { ...h.history, file_path: `${OTHER_GUARD}/t/x.pdf` }
    expect(await getScanHistoryUrl(7)).toEqual({ error: 'File no longer available' })
  })
})

describe('purgeScanHistory', () => {
  const begin = { status: 'pending', file_path: `${GUARD}/t/x.pdf`, bucket: 'employee-documents' }
  it('runs begin -> storage remove -> finish, in that order, and audits', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: begin, error: null }
    h.rpcResults.doc201_scan_history_purge_finish = { data: { status: 'purged' }, error: null }
    expect(await purgeScanHistory(7)).toEqual({ ok: true, data: {} })
    expect(h.order).toEqual(['rpc.doc201_scan_history_purge_begin', 'storage.remove', 'rpc.doc201_scan_history_purge_finish'])
    expect(h.rpcs[0].args).toEqual({ p_history_id: 7, p_actor: 'u1', p_reason: 'manual' })
    expect(h.removeSpy).toHaveBeenCalledWith([`${GUARD}/t/x.pdf`])
    expect(h.audit).toHaveBeenCalledTimes(1)
  })
  it('a single purge keeps its own rate limit: one token per call, and a limited call touches nothing', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: begin, error: null }
    h.rpcResults.doc201_scan_history_purge_finish = { data: { status: 'purged' }, error: null }
    vi.mocked(gateMock).mockClear()
    await purgeScanHistory(7)
    expect(gateMock).toHaveBeenCalledTimes(1)
    vi.mocked(gateMock).mockResolvedValueOnce({ allowed: false } as never)
    expect(await purgeScanHistory(8)).toEqual({ error: 'limited' })
    expect(h.rpcs.filter((r) => r.fn === 'doc201_scan_history_purge_begin')).toHaveLength(1)
  })
  it('a storage failure leaves the row pending: finish is NOT called and the retry sentence is fixed', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: begin, error: null }
    h.removeResult = { error: { message: 'secret storage detail' } }
    expect(await purgeScanHistory(7)).toEqual({ error: 'Could not remove the file — try again.' })
    expect(h.rpcs.map((r) => r.fn)).toEqual(['doc201_scan_history_purge_begin'])
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('a finish that refuses (object still there) is an error, not a success', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: begin, error: null }
    h.rpcResults.doc201_scan_history_purge_finish = { data: { status: 'object_exists' }, error: null }
    expect('error' in (await purgeScanHistory(7))).toBe(true)
  })
  it('a live path is refused and nothing is deleted', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: { status: 'live_reference' }, error: null }
    expect(await purgeScanHistory(7)).toEqual({ error: 'This scan is the current file of a document — it cannot be removed.' })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })
  it('already purged is idempotent: ok, no storage call', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: { status: 'already_purged' }, error: null }
    expect(await purgeScanHistory(7)).toEqual({ ok: true, data: { alreadyPurged: true } })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })
  it('not_found reads "File no longer available"', async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: { status: 'not_found' }, error: null }
    expect(await purgeScanHistory(7)).toEqual({ error: 'File no longer available' })
  })
  it('an admin WITHOUT edit rights is refused with no writer call; a non-admin throws', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect('error' in (await purgeScanHistory(7))).toBe(true)
    h.editSections = { deployment: true, 'human-resources': true }; h.isAdmin = false
    await expect(purgeScanHistory(7)).rejects.toThrow('Forbidden')
    expect(h.rpcs).toHaveLength(0)
  })
  it('a bad id is refused', async () => {
    expect('error' in (await purgeScanHistory(0))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
  it("a client-chosen reason is ignored: the action only ever purges under 'manual' ('retention' is reachable only via removePastRetentionScans)", async () => {
    h.rpcResults.doc201_scan_history_purge_begin = { data: begin, error: null }
    h.rpcResults.doc201_scan_history_purge_finish = { data: { status: 'purged' }, error: null }
    for (const forged of ['retention', 'employee_deleted', 'missing']) {
      h.rpcs.length = 0
      await (purgeScanHistory as (id: number, reason?: string) => ReturnType<typeof purgeScanHistory>)(7, forged)
      expect(h.rpcs[0].args).toEqual({ p_history_id: 7, p_actor: 'u1', p_reason: 'manual' })
    }
  })
})
