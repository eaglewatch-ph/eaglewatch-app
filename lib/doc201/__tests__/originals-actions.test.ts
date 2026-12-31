// The "Originals received" server actions. Synthetic data only.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, type Handler, type RpcHandler } from '@/app/dashboard/admin/deployment/expiring-files/import/__tests__/fake-admin'

const h = vi.hoisted(() => ({ documentEdit: vi.fn(), pageEdit: vi.fn(), admin: null as any, audit: vi.fn(), revalidate: vi.fn(), copyRows: vi.fn() }))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: () => h.documentEdit() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => h.pageEdit(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (a: unknown) => { h.audit(a); return Promise.resolve() } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-29' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatus: (...a: unknown[]) => h.copyRows(...a) }))

import { finishOriginalsImport, loadReceivePapers, previewOriginals, recordHardCopies, recordOriginalsChunk, recordSheetDatesChunk } from '../originals-actions'

const IMPORT = '99999999-9999-4999-8999-999999999999'
const GEN = '11111111-1111-4111-8111-111111111111'
const emp = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
const item = (n: number, over: Record<string, unknown> = {}) =>
  ({ employeeId: emp(n), docKey: 'nbi_clearance' as const, generation: GEN, receivedOn: '2026-03-10', expiry: '2027-03-01', ...over })
const row = {
  rowNo: 3, guardCode: 'G-1', name: 'Kilo, Alpha', active: true,
  docs: [
    { key: 'nbi_clearance' as const, expiry: '2027-03-01', passed: '2026-03-10', flags: [] },
    { key: 'police_clearance' as const, expiry: '2027-03-01', passed: '2026-03-10', flags: [] },
  ],
  verify: [],
}

const paper = (docKey: string) => ({ docKey, expectedGeneration: GEN, expectedReceiptId: null })

function fake(handler: Handler = () => ({ data: [] }), rpc: RpcHandler = () => ({ data: { status: 'ok' } })) {
  const f = makeFakeAdmin(handler, rpc)
  h.admin = f.admin
  return f
}

beforeEach(() => {
  vi.clearAllMocks()
  h.documentEdit.mockResolvedValue({ ok: true, userId: 'u1' })
  h.pageEdit.mockResolvedValue({ ok: true, access: {} })
})

describe('who may use them', () => {
  it.each([
    ['without document edit rights', () => h.documentEdit.mockResolvedValue({ ok: false, error: 'Read-only' })],
    ['without edit rights on the Deployment page', () => h.pageEdit.mockResolvedValue({ ok: false, error: 'Read-only' })],
  ])('an admin %s is refused: nothing read, written or revalidated', async (_n, deny) => {
    deny()
    const f = fake()
    expect(await previewOriginals({ rows: [row] })).toEqual({ error: 'Read-only' })
    expect(await recordOriginalsChunk({ importId: IMPORT, items: [item(1)], seenSync: 0 })).toEqual({ error: 'Read-only' })
    expect(await finishOriginalsImport({ importId: IMPORT, rows: [row], seenSync: 0 })).toEqual({ error: 'Read-only' })
    expect(await loadReceivePapers({ employeeId: emp(1) })).toEqual({ error: 'Read-only' })
    expect(await recordHardCopies({ employeeId: emp(1), receivedOn: '2026-12-29', items: [paper('nbi_clearance')] })).toEqual({ error: 'Read-only' })
    expect(h.copyRows).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(f.chains).toEqual([])
    expect(f.rpcCalls).toEqual([])
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})

describe('previewOriginals', () => {
  it("joins the app's documents and receipts to the sheet by document type", async () => {
    fake((table) => ({
      data: {
        document_types: [{ id: 't-nbi', key: 'nbi_clearance' }, { id: 't-pol', key: 'police_clearance' }],
        employees: [{ id: emp(1), guard_code: 'G-1', previous_guard_codes: null, full_name: 'Kilo, Alpha', status: 'deployed' }],
        employee_document_records: ['t-nbi', 't-pol'].map((t) => ({ employee_id: emp(1), document_type_id: t, expiry_date: '2027-03-01', issue_date: null, generation: GEN })),
        doc201_hard_copy_receipts: [{ id: 4, employee_id: emp(1), doc_key: 'police_clearance', action: 'received', clears_id: null, for_generation: GEN }],
      }[table],
    }))
    const res = await previewOriginals({ rows: [row] })
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data.toMark.map((i) => [i.docKey, i.generation])).toEqual([['nbi_clearance', GEN]])
    expect(res.data.already.map((i) => i.docKey)).toEqual(['police_clearance'])
    expect(res.data.skipped).toEqual([])
    // The row's verify list survives the server's field-by-field rebuild.
    const held = await previewOriginals({ rows: [{ ...row, verify: ['nbi_clearance'] }] })
    expect(held).toMatchObject({ data: { toMark: [], skipped: [{ docKey: 'nbi_clearance', reason: 'verify_expiry' }] } })
  })

  // Without the number seen at preview the database cannot tell an old upload's retry from a new upload.
  it('says which sheet sync it saw, and still previews when that cannot be read', async () => {
    fake((table) => (table === 'doc201_sheet_check_syncs' ? { data: { id: 7 } } : { data: [] }))
    expect(await previewOriginals({ rows: [row] })).toMatchObject({ data: { seenSync: 7 } })
    fake(() => ({ data: [] }))
    expect(await previewOriginals({ rows: [row] })).toMatchObject({ data: { seenSync: 0 } })
    fake((table) => (table === 'doc201_sheet_check_syncs' ? { data: null, error: { message: 'no such table' } } : { data: [] }))
    expect(await previewOriginals({ rows: [row] })).toMatchObject({ ok: true, data: { seenSync: null } })
  })

  it('a failed read is an error, never a partial plan', async () => {
    fake((table) => (table === 'doc201_hard_copy_receipts' ? { data: null, error: { message: 'down' } } : { data: [] }))
    expect(await previewOriginals({ rows: [row] })).toEqual({ error: expect.stringContaining('Nothing was saved') })
    // Failure caught: a date of an approved renewal, or one HR was told is right, is offered for overwriting.
    for (const unread of ['doc201_renewal_submissions', 'doc201_sheet_checks']) {
      fake((table) => (table === unread ? { data: null, error: { message: 'down' } } : { data: [] }))
      expect(await previewOriginals({ rows: [row] })).toEqual({ error: expect.stringContaining('Nothing was saved') })
    }
  })
})

describe('recordSheetDatesChunk', () => {
  // Failure caught: a bulk load sends a flood of reminders, a held date reads as unconfirmed and blocks the originals for good, or
  // the version a save made is lost and its original can never be marked.
  it('stamps the reminder tiers already crossed, tells each answer apart and passes on the version a save made', async () => {
    const answers = ['ok', 'already', 'stale', 'app_right']
    const f = fake((table) => ({ data: table === 'document_types' ? [{ key: 'nbi_clearance', reminder_days: [60, 30, 7] }] : [] }),
      (_fn, _args, i) => (i < 4 ? { data: { status: answers[i], ...(i === 0 ? { generation: GEN } : {}) } } : { data: null, error: { message: 'x' } }))
    const items = [1, 2, 3, 4, 5].map((n) => ({ employeeId: emp(n), docKey: 'nbi_clearance' as const, generation: null, appExpiry: null, sheetExpiry: '2027-01-20' }))
    expect(await recordSheetDatesChunk({ importId: IMPORT, items, seenSync: 3 })).toEqual({
      ok: true, data: { outcomes: ['changed', 'already', 'stale', 'held', 'failed'], generations: [GEN, null, null, null, null] },
    })
    expect(f.rpcCalls[0]).toMatchObject({ fn: 'doc201_sheet_date_apply', args: { p_reminded_thresholds: [60, 30], p_expected_generation: null, p_actor: 'u1' } })
  })

  // Failure caught: the database cannot tell an overtaken upload (its identity or what it saw is not sent), or its refusal reads
  // as a dropped connection that "Try the rest again" repeats for ever.
  it('sends which upload this is and what it saw, and tells an overtaken answer apart', async () => {
    const f = fake((table) => ({ data: table === 'document_types' ? [] : [] }), () => ({ data: { status: 'superseded' } }))
    const items = [{ employeeId: emp(1), docKey: 'nbi_clearance' as const, generation: null, appExpiry: null, sheetExpiry: '2027-01-20' }]
    expect(await recordSheetDatesChunk({ importId: IMPORT, items, seenSync: 3 })).toEqual({ ok: true, data: { outcomes: ['superseded'], generations: [null] } })
    expect(f.rpcCalls[0]).toMatchObject({ args: { p_import_id: IMPORT, p_seen_sync: 3 } })
    expect(h.audit.mock.calls[0][0]).toMatchObject({ metadata: { superseded: 1, failed: 0 } })
    expect(await recordSheetDatesChunk({ importId: IMPORT, items, seenSync: -1 })).toHaveProperty('error')
    expect(f.rpcCalls).toHaveLength(1)
  })
})

describe('recordOriginalsChunk', () => {
  it('one item failing does not lose the others, and each RPC answer is told apart', async () => {
    const f = fake(undefined, (_fn, args) => {
      if (args.p_employee_id === emp(2)) throw new Error('socket hang up')
      if (args.p_employee_id === emp(3)) return { data: { status: 'stale' } }
      if (args.p_employee_id === emp(4)) return { data: { status: 'no_document' } }
      if (args.p_employee_id === emp(5)) return { data: null, error: { message: 'x' } }
      return { data: { status: 'ok', receipt_id: 7 } }
    })
    const res = await recordOriginalsChunk({ importId: IMPORT, items: [1, 2, 3, 4, 5, 6].map((n) => item(n)), seenSync: 3 })
    expect(res).toEqual({ ok: true, data: { outcomes: ['marked', 'failed', 'already_or_changed', 'refused', 'failed', 'marked'] } })
    expect(f.rpcCalls[0]).toEqual({
      fn: 'doc201_sheet_original_receive',
      args: {
        p_employee_id: emp(1), p_doc_key: 'nbi_clearance', p_received_on: '2026-03-10', p_note: "From HR's 201 tracker sheet",
        p_expected_generation: GEN, p_today: '2026-12-29', p_actor: 'u1', p_import_id: IMPORT, p_seen_sync: 3,
      },
    })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit.mock.calls[0][0].metadata).toEqual({ import_id: IMPORT, items: 6, marked: 2, already_or_changed: 1, refused: 1, superseded: 0, failed: 2 })
  })

  // Failure caught: an overtaken upload's refusal reads as a paper the writer refused, or what it saw is not checked.
  it('tells an overtaken answer apart, and refuses a sync number that is not one', async () => {
    const f = fake(undefined, () => ({ data: { status: 'superseded' } }))
    expect(await recordOriginalsChunk({ importId: IMPORT, items: [item(1)], seenSync: null })).toEqual({ ok: true, data: { outcomes: ['superseded'] } })
    expect(h.audit.mock.calls[0][0]).toMatchObject({ metadata: { superseded: 1, refused: 0, marked: 0 } })
    expect(await recordOriginalsChunk({ importId: IMPORT, items: [item(1)], seenSync: -1 })).toHaveProperty('error')
    expect(f.rpcCalls).toHaveLength(1)
  })

  it('a document that expired since the preview is refused without reaching the writer', async () => {
    const f = fake()
    const res = await recordOriginalsChunk({ importId: IMPORT, items: [item(1, { expiry: '2026-12-28' }), item(2, { expiry: '2026-12-29' })], seenSync: 0 })
    expect(res).toEqual({ ok: true, data: { outcomes: ['refused', 'marked'] } })
    expect(f.rpcCalls.map((c) => c.args.p_employee_id)).toEqual([emp(2)])
  })

  it.each([
    ['more than 200 items', Array.from({ length: 201 }, (_, n) => item(n))],
    ['a document the upload does not load', [item(1), item(2, { docKey: 'neuro_psych' })]],
    ['a received date in the future', [item(1), item(2, { receivedOn: '2026-12-30' })]],
  ])('%s is refused before anything is written', async (_n, items) => {
    const f = fake()
    expect(await recordOriginalsChunk({ importId: IMPORT, items, seenSync: 0 })).toHaveProperty('error')
    expect(f.rpcCalls).toEqual([])
  })
})

describe('finishOriginalsImport', () => {
  // The app right after the run: the NBI original is marked, the police expiry still differs from the sheet's.
  const afterRun: Handler = (table) => ({
    data: {
      document_types: [{ id: 't-nbi', key: 'nbi_clearance' }, { id: 't-pol', key: 'police_clearance' }],
      employees: [{ id: emp(1), guard_code: 'G-1', previous_guard_codes: null, full_name: 'Kilo, Alpha', status: 'deployed' }],
      employee_document_records: [['t-nbi', '2027-03-01'], ['t-pol', '2027-02-01']]
        .map(([t, expiry]) => ({ employee_id: emp(1), document_type_id: t, expiry_date: expiry, issue_date: null, generation: GEN })),
      doc201_hard_copy_receipts: [{ id: 4, employee_id: emp(1), doc_key: 'nbi_clearance', action: 'received', clears_id: null, for_generation: GEN }],
    }[table],
  })
  const paperOf = (doc_key: string) => ({ employee_id: emp(1), doc_key })
  const finish = () => finishOriginalsImport({ importId: IMPORT, rows: [row], seenSync: 4 })

  it('syncs the To check list from a fresh plan: a paper just marked is in scope and not listed', async () => {
    const f = fake(afterRun, () => ({ data: { status: 'ok', opened: 1, updated: 0, agreed: 2, gone: 1 } }))
    expect(await finish()).toEqual({ ok: true, data: { listed: 1, opened: 1, closed: 3 } })
    expect(f.rpcCalls).toEqual([{
      fn: 'doc201_sheet_checks_sync',
      args: {
        p_import_id: IMPORT, p_actor: 'u1',
        p_rows: [{ ...paperOf('police_clearance'), reason: 'expiry_differs', sheet_expiry: '2027-03-01', sheet_original_date: '2026-03-10', app_expiry: '2027-02-01' }],
        // Every paper of the covered guard, each with the app date the plan saw: the database writes nothing if one it would close moved.
        p_scope: [
          { ...paperOf('police_clearance'), app_expiry: '2027-02-01' }, { ...paperOf('drug_test'), app_expiry: null },
          { ...paperOf('nbi_clearance'), app_expiry: '2027-03-01' }, { ...paperOf('barangay_clearance'), app_expiry: null },
        ],
        p_seen_sync: 4,
      },
    }])
    expect(h.audit.mock.calls.map((c) => c[0].metadata)).toEqual([{ import_id: IMPORT, listed: 1, opened: 1, updated: 0, agreed: 2, gone: 1 }])
  })

  // A paper the plan saw agree can be edited before the sync runs: the database then writes nothing.
  it('plans again from the app when the sync answers moved', async () => {
    let police = '2027-03-01'
    let calls = 0
    const f = fake(
      (table, ...rest) => (table === 'employee_document_records'
        ? { data: [{ employee_id: emp(1), document_type_id: 't-pol', expiry_date: police, issue_date: null, generation: GEN }] }
        : afterRun(table, ...rest)),
      () => {
        if (++calls > 1) return { data: { status: 'ok', opened: 1, updated: 0, agreed: 0, gone: 0 } }
        police = '2027-02-15'
        return { data: { status: 'moved' } }
      },
    )
    expect(await finish()).toEqual({ ok: true, data: { listed: 1, opened: 1, closed: 0 } })
    expect(f.rpcCalls).toHaveLength(2)
    expect(f.rpcCalls[0].args.p_rows).not.toContainEqual(expect.objectContaining(paperOf('police_clearance')))
    expect(f.rpcCalls[1].args.p_rows).toContainEqual(expect.objectContaining({ ...paperOf('police_clearance'), app_expiry: '2027-02-15' }))
  })

  it('gives up with the retry message when the sync still answers moved after 3 calls', async () => {
    const f = fake(afterRun, () => ({ data: { status: 'moved' } }))
    expect(await finish()).toEqual({ error: expect.stringContaining('To check'), repainted: true })
    expect(f.rpcCalls).toHaveLength(3)
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('an upload overtaken by a newer one is told so, and nothing is audited as synced', async () => {
    fake(afterRun, () => ({ data: { status: 'superseded' } }))
    expect(await finish()).toEqual({ error: expect.stringContaining('A newer upload already updated'), repainted: true, superseded: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('a failed sync says so AND still repaints: originals may already be saved', async () => {
    fake(afterRun, () => ({ data: null, error: { message: 'down' } }))
    expect(await finish()).toEqual({ error: expect.stringContaining('To check'), repainted: true })
    expect(h.revalidate).toHaveBeenCalledWith('/dashboard/admin/deployment/expiring-files')
    expect(h.revalidate).toHaveBeenCalledWith('/dashboard/admin/deployment/expiring-files/import')
    expect(h.audit).not.toHaveBeenCalled()
  })
})

describe('recordHardCopies', () => {
  const save = (items: unknown[]) => recordHardCopies({ employeeId: emp(1), receivedOn: '2026-12-29', note: ' from the desk ', items: items as never })

  it('one refused paper does not stop the others; each answers for itself and the pages repaint once', async () => {
    const f = fake(undefined, (_fn, args) => {
      if (args.p_doc_key === 'police_clearance') return { data: { status: 'stale' } }
      if (args.p_doc_key === 'drug_test') throw new Error('socket hang up')
      return { data: { status: 'ok', receipt_id: 7 } }
    })
    const res = await save([paper('police_clearance'), paper('drug_test'), paper('nbi_clearance'), { docKey: 'lesc', forSubmissionId: IMPORT, expectedReceiptId: null }])
    expect(res).toEqual({ ok: true, data: { results: [
      { docKey: 'police_clearance', error: expect.stringContaining('changed') },
      { docKey: 'drug_test', error: expect.stringContaining('may already be recorded'), uncertain: true },
      { docKey: 'nbi_clearance', error: null },
      { docKey: 'lesc', error: null },
    ] } })
    expect(f.rpcCalls[3].args).toMatchObject({
      p_employee_id: emp(1), p_received_on: '2026-12-29', p_note: 'from the desk', p_for_submission_id: IMPORT, p_expected_generation: null, p_actor: 'u1',
    })
    // The history entry of the one-by-one button, once per paper saved.
    expect(h.audit.mock.calls.map((c) => [c[0].action, c[0].metadata.doc_key])).toEqual([
      ['doc201.hard_copy.received', 'nbi_clearance'], ['doc201.hard_copy.received', 'lesc'],
    ])
    // One repaint of the four pages, not one per paper.
    expect(h.revalidate).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['no paper', []],
    ['more than 30 papers', Array.from({ length: 31 }, (_, n) => paper(`doc_${n}`))],
    ['the same paper twice', [paper('nbi_clearance'), paper('nbi_clearance')]],
  ])('%s is refused before anything is written', async (_n, items) => {
    const f = fake()
    expect(await save(items)).toHaveProperty('error')
    expect(f.rpcCalls).toEqual([])
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})
