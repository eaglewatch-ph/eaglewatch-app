// The "Originals received" server actions. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, type Handler, type RpcHandler } from '@/app/dashboard/admin/deployment/expiring-files/import/__tests__/fake-admin'

const h = vi.hoisted(() => ({ documentEdit: vi.fn(), pageEdit: vi.fn(), admin: null as any, audit: vi.fn(), revalidate: vi.fn(), copyRows: vi.fn(), today: '' }))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: () => h.documentEdit() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => h.pageEdit(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (a: unknown) => { h.audit(a); return Promise.resolve() } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => h.today }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatus: (...a: unknown[]) => h.copyRows(...a) }))

import { finishOriginalsImport, loadReceivePapers, previewOriginals, recordHardCopies, recordOriginalsChunk, recordSheetDatesChunk } from '../originals-actions'

const GEN = '11111111-1111-4111-8111-111111111111'
const SUBMISSION = '99999999-9999-4999-8999-999999999999'
const emp = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
/** Not offered by any preview: for calls that are refused before the items are looked at. */
const item = (n: number) => ({
  employeeId: emp(n), docKey: 'nbi_clearance' as const, generation: GEN, receivedOn: '2026-03-10', expiry: '2027-03-01', signature: 'x', versionSignature: 'x',
})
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

/** A preview that saw sync `seen` (0 = none, null = it could not be read): the upload it hands out. */
async function previewed(seen: number | null = 0) {
  fake((table) => (table !== 'doc201_sheet_check_syncs' ? { data: [] }
    : seen === null ? { data: null, error: { message: 'no such table' } } : { data: seen ? { id: seen } : null }))
  const res = await previewOriginals({ rows: [row] })
  if (!('ok' in res)) throw new Error(res.error)
  return res.data
}

/** One guard's paper in the sheet (guard `n`) and in the app. `generation: null` = the app has none, so its date is offered. */
type Paper = { n: number; docKey?: 'nbi_clearance' | 'police_clearance'; generation?: string | null; passed?: string; expiry?: string }

/** A preview of these papers: the upload it hands out, the sheet's rows and what it offers to save. */
async function previewOf(papers: Paper[], seen: number | null = 0) {
  const filled = papers.map((p) => ({ docKey: 'nbi_clearance' as const, generation: GEN as string | null, passed: '2026-03-10', expiry: '2027-03-01', ...p }))
  const rows = filled.map(({ n, docKey, passed, expiry }) => (
    { rowNo: n + 2, guardCode: `G-${n}`, name: 'Kilo, Alpha', active: true, docs: [{ key: docKey, expiry, passed, flags: [] }], verify: [] }
  ))
  const app: Record<string, unknown[]> = {
    document_types: [{ id: 'nbi_clearance', key: 'nbi_clearance' }, { id: 'police_clearance', key: 'police_clearance' }],
    employees: filled.map(({ n }) => ({ id: emp(n), guard_code: `G-${n}`, previous_guard_codes: null, full_name: 'Kilo, Alpha', status: 'deployed' })),
    employee_document_records: filled.filter((p) => p.generation).map(({ n, docKey, expiry, generation }) => (
      { employee_id: emp(n), document_type_id: docKey, expiry_date: expiry, issue_date: null, generation }
    )),
  }
  fake((table) => (table !== 'doc201_sheet_check_syncs' ? { data: app[table] ?? [] }
    : seen === null ? { data: null, error: { message: 'no such table' } } : { data: seen ? { id: seen } : null }))
  const res = await previewOriginals({ rows })
  if (!('ok' in res)) throw new Error(res.error)
  return { ...res.data, rows }
}
const guards = (count: number) => Array.from({ length: count }, (_, n) => ({ n: n + 1 }))
type Preview = Awaited<ReturnType<typeof previewOf>>
type Settled = { employeeId: string; docKey: string; signature: string }
/** The card's read after the dates: what it answers to this list of the upload's date papers. */
async function prove({ rows, uploadToken }: Preview, papers: Settled[]) {
  fake()
  const res = await previewOriginals({ rows, datesProof: { uploadToken, papers } })
  if (!('ok' in res)) throw new Error(res.error)
  return res.data.datesDone
}
/** Saves every date of the preview, then sends the proof of it. */
async function settle(p: Preview) {
  fake(undefined, () => ({ data: { status: 'ok', generation: SUBMISSION } }))
  const saved = await recordSheetDatesChunk({ uploadToken: p.uploadToken, items: p.dates.toChange })
  if (!('ok' in saved)) throw new Error(saved.error)
  const papers = p.dates.toChange.map(({ employeeId, docKey }, i) => ({ employeeId, docKey, signature: saved.data.settledSignatures[i]! }))
  return { saved: saved.data, datesDone: await prove(p, papers) }
}
const NOT_VALID = { error: expect.stringContaining('upload the sheet again') }

beforeEach(() => {
  vi.clearAllMocks()
  h.today = '2026-12-29'
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-signing-key')
  h.documentEdit.mockResolvedValue({ ok: true, userId: 'u1' })
  h.pageEdit.mockResolvedValue({ ok: true, access: {} })
})
afterEach(() => { vi.unstubAllEnvs() })

describe('who may use them', () => {
  it.each([
    ['without document edit rights', () => h.documentEdit.mockResolvedValue({ ok: false, error: 'Read-only' })],
    ['without edit rights on the Deployment page', () => h.pageEdit.mockResolvedValue({ ok: false, error: 'Read-only' })],
  ])('an admin %s is refused: nothing read, written or revalidated', async (_n, deny) => {
    deny()
    const f = fake()
    expect(await previewOriginals({ rows: [row] })).toEqual({ error: 'Read-only' })
    expect(await recordOriginalsChunk({ uploadToken: 'x', datesDone: 'x', items: [item(1)] })).toEqual({ error: 'Read-only' })
    expect(await finishOriginalsImport({ uploadToken: 'x', rows: [row] })).toEqual({ error: 'Read-only' })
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
  it('gives an upload that carries the sheet sync it saw to the database, and still previews when that cannot be read', async () => {
    for (const seen of [7, 0, null]) {
      const { importId, uploadToken, datesDone, toMark } = await previewOf([{ n: 1 }], seen)
      const f = fake()
      await recordOriginalsChunk({ uploadToken, datesDone, items: toMark })
      expect(f.rpcCalls[0].args).toMatchObject({ p_import_id: importId, p_seen_sync: seen })
    }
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

// Failure caught: an older upload sends the number of a newer sync as its own, and writes what the newer sheet left out.
describe('the upload a preview gave', () => {
  const papers = [{ n: 1 }, { n: 2, generation: null }]
  type Offered = Preview & { done: string | null }
  it.each([
    ['recordSheetDatesChunk', (p: Offered, uploadToken: string) => recordSheetDatesChunk({ uploadToken, items: p.dates.toChange })],
    ['recordOriginalsChunk', (p: Offered, uploadToken: string) => recordOriginalsChunk({ uploadToken, datesDone: p.done, items: p.toMark })],
    ['finishOriginalsImport', (p: Offered, uploadToken: string) => finishOriginalsImport({ uploadToken, rows: p.rows })],
  ])("%s refuses a changed sync number, another user's token and a malformed one, with no database call", async (_n, call) => {
    const preview = await previewOf(papers, 3)
    const mine = { ...preview, done: (await settle(preview)).datesDone }
    const { uploadToken } = mine
    h.documentEdit.mockResolvedValue({ ok: true, userId: 'u2' })
    const theirs = (await previewOf(papers, 3)).uploadToken
    h.documentEdit.mockResolvedValue({ ok: true, userId: 'u1' })
    h.audit.mockClear()
    const f = fake()
    for (const bad of [uploadToken.replace('|3|', '|4|'), theirs, '', 'x', `${uploadToken}|x`, uploadToken.slice(0, -1)]) {
      expect(await call(mine, bad)).toEqual(NOT_VALID)
    }
    expect(f.chains).toEqual([])
    expect(f.rpcCalls).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
  })

  // Failure caught: an older sheet's dates, receipts or rows go out under a newer upload's number, which the database does not
  // hold against that upload's own sync.
  it("refuses one upload's items and rows with another's token, and a swapped record version, with no database call", async () => {
    const a = await previewOf(papers)
    const b = await previewOf([{ n: 3 }])
    const { datesDone } = await settle(a)
    h.audit.mockClear()
    const f = fake()
    expect(await recordSheetDatesChunk({ uploadToken: b.uploadToken, items: a.dates.toChange })).toEqual(NOT_VALID)
    expect(await recordOriginalsChunk({ uploadToken: b.uploadToken, datesDone: b.datesDone, items: a.toMark })).toEqual(NOT_VALID)
    expect(await finishOriginalsImport({ uploadToken: b.uploadToken, rows: a.rows })).toEqual(NOT_VALID)
    const swapped = { ...a.toMark[0], generation: SUBMISSION }
    expect(await recordOriginalsChunk({ uploadToken: a.uploadToken, datesDone, items: [swapped] })).toEqual(NOT_VALID)
    expect(f.chains).toEqual([])
    expect(f.rpcCalls).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
  })

  // Failure caught: the original of a date this upload saves can never be marked, or is marked at a version nobody saved.
  it('gives no version signature for a paper whose date is to change: the date save gives the one that is then accepted', async () => {
    const preview = await previewOf([{ n: 2, generation: null }])
    const { uploadToken, afterDates } = preview
    expect(afterDates?.toMark).toMatchObject([{ employeeId: emp(2), versionSignature: null }])
    const { saved, datesDone } = await settle(preview)
    const f = fake()
    const original = { ...afterDates!.toMark[0], generation: saved.generations[0]!, versionSignature: saved.versionSignatures[0] }
    expect(await recordOriginalsChunk({ uploadToken, datesDone, items: [original] })).toEqual({ ok: true, data: { outcomes: ['marked'] } })
    expect(f.rpcCalls[0].args).toMatchObject({ p_expected_generation: SUBMISSION })
  })
})

// Failure caught: a hand-made call records paper B's original while paper A's date is still unsettled.
describe('dates before originals', () => {
  it('accepts no receipt until every date of the upload has a final answer', async () => {
    // Papers 1 and 3 have a date to change; paper 2 already matches and is offered at once.
    const p = await previewOf([{ n: 1, generation: null }, { n: 2 }, { n: 3, generation: null }])
    const [a, c] = p.dates.toChange
    const paperB = p.toMark
    expect(paperB).toMatchObject([{ employeeId: emp(2), versionSignature: expect.any(String) }])
    const other = await previewOf([{ n: 4 }])
    const receive = async (datesDone: string | null) => {
      const f = fake()
      const res = await recordOriginalsChunk({ uploadToken: p.uploadToken, datesDone, items: paperB })
      return { res, calls: f.rpcCalls.length }
    }
    const refused = { res: NOT_VALID, calls: 0 }
    const save = async (items: typeof p.dates.toChange, ...statuses: string[]) => {
      fake(undefined, (_fn, _args, i) => (statuses[i] === 'error' ? { data: null, error: { message: 'x' } } : { data: { status: statuses[i] } }))
      const res = await recordSheetDatesChunk({ uploadToken: p.uploadToken, items })
      if (!('ok' in res)) throw new Error(res.error)
      return items.map(({ employeeId, docKey }, i) => ({ employeeId, docKey, signature: res.data.settledSignatures[i]! }))
    }

    expect(await receive(p.datesDone)).toEqual(refused)
    // Another upload's proof of completion is not this one's.
    expect(await receive(other.datesDone)).toEqual(refused)
    const [failedA, settledC] = await save([a, c], 'error', 'stale')
    expect(failedA.signature).toBeNull()
    // A left out of the list, and A listed with its failed answer.
    for (const papers of [[settledC], [failedA, settledC]]) expect(await receive(await prove(p, papers))).toEqual(refused)
    // A held date is a final answer too.
    const [settledA] = await save([a], 'app_right')
    expect(await receive(await prove(p, [settledA, settledC]))).toEqual({ res: { ok: true, data: { outcomes: ['marked'] } }, calls: 1 })
  })
})

describe('recordSheetDatesChunk', () => {
  // Failure caught: a bulk load sends a flood of reminders, a held date reads as unconfirmed and blocks the originals for good, or
  // the version a save made is lost and its original can never be marked.
  it('stamps the reminder tiers already crossed, tells each answer apart and passes on the version a save made', async () => {
    const answers = ['ok', 'already', 'stale', 'app_right']
    const { uploadToken, dates } = await previewOf([1, 2, 3, 4, 5].map((n) => ({ n, generation: null, expiry: '2027-01-20' })), 3)
    const f = fake((table) => ({ data: table === 'document_types' ? [{ key: 'nbi_clearance', reminder_days: [60, 30, 7] }] : [] }),
      (_fn, _args, i) => (i < 4 ? { data: { status: answers[i], ...(i === 0 ? { generation: GEN } : {}) } } : { data: null, error: { message: 'x' } }))
    expect(await recordSheetDatesChunk({ uploadToken, items: dates.toChange })).toEqual({
      ok: true, data: {
        outcomes: ['changed', 'already', 'stale', 'held', 'failed'], generations: [GEN, null, null, null, null],
        versionSignatures: [expect.any(String), null, null, null, null],
        settledSignatures: [...Array(4).fill(expect.any(String)), null],
      },
    })
    expect(f.rpcCalls[0]).toMatchObject({ fn: 'doc201_sheet_date_apply', args: { p_reminded_thresholds: [60, 30], p_expected_generation: null, p_actor: 'u1' } })
  })

  // Failure caught: the database cannot tell an overtaken upload (its identity or what it saw is not sent), or its refusal reads
  // as a dropped connection that "Try the rest again" repeats for ever.
  it('sends which upload this is and what it saw, and tells an overtaken answer apart', async () => {
    const { importId, uploadToken, dates } = await previewOf([{ n: 1, generation: null, expiry: '2027-01-20' }], 3)
    const f = fake((table) => ({ data: table === 'document_types' ? [] : [] }), () => ({ data: { status: 'superseded' } }))
    expect(await recordSheetDatesChunk({ uploadToken, items: dates.toChange })).toEqual({
      ok: true, data: { outcomes: ['superseded'], generations: [null], versionSignatures: [null], settledSignatures: [null] },
    })
    expect(f.rpcCalls[0]).toMatchObject({ args: { p_import_id: importId, p_seen_sync: 3 } })
    expect(h.audit.mock.calls[0][0]).toMatchObject({ metadata: { superseded: 1, failed: 0 } })
  })
})

describe('recordOriginalsChunk', () => {
  it('one item failing does not lose the others, and each RPC answer is told apart', async () => {
    const { importId, uploadToken, datesDone, toMark } = await previewOf(guards(6), 3)
    const f = fake(undefined, (_fn, args) => {
      if (args.p_employee_id === emp(2)) throw new Error('socket hang up')
      if (args.p_employee_id === emp(3)) return { data: { status: 'stale' } }
      if (args.p_employee_id === emp(4)) return { data: { status: 'no_document' } }
      if (args.p_employee_id === emp(5)) return { data: null, error: { message: 'x' } }
      return { data: { status: 'ok', receipt_id: 7 } }
    })
    const res = await recordOriginalsChunk({ uploadToken, datesDone, items: toMark })
    expect(res).toEqual({ ok: true, data: { outcomes: ['marked', 'failed', 'already_or_changed', 'refused', 'failed', 'marked'] } })
    expect(f.rpcCalls[0]).toEqual({
      fn: 'doc201_sheet_original_receive',
      args: {
        p_employee_id: emp(1), p_doc_key: 'nbi_clearance', p_received_on: '2026-03-10', p_note: "From HR's 201 tracker sheet",
        p_expected_generation: GEN, p_today: '2026-12-29', p_actor: 'u1', p_import_id: importId, p_seen_sync: 3,
      },
    })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit.mock.calls[0][0].metadata).toEqual({ import_id: importId, items: 6, marked: 2, already_or_changed: 1, refused: 1, superseded: 0, failed: 2 })
  })

  // Failure caught: an overtaken upload's refusal reads as a paper the writer refused.
  it('tells an overtaken answer apart', async () => {
    const { uploadToken, datesDone, toMark } = await previewOf([{ n: 1 }], null)
    fake(undefined, () => ({ data: { status: 'superseded' } }))
    expect(await recordOriginalsChunk({ uploadToken, datesDone, items: toMark })).toEqual({ ok: true, data: { outcomes: ['superseded'] } })
    expect(h.audit.mock.calls[0][0]).toMatchObject({ metadata: { superseded: 1, refused: 0, marked: 0 } })
  })

  it('a document that expired since the preview is refused without reaching the writer', async () => {
    h.today = '2026-12-28'
    const { uploadToken, datesDone, toMark } = await previewOf([{ n: 1, expiry: '2026-12-28' }, { n: 2, expiry: '2026-12-29' }])
    h.today = '2026-12-29'
    const f = fake()
    const res = await recordOriginalsChunk({ uploadToken, datesDone, items: toMark })
    expect(res).toEqual({ ok: true, data: { outcomes: ['refused', 'marked'] } })
    expect(f.rpcCalls.map((c) => c.args.p_employee_id)).toEqual([emp(2)])
  })

  it.each([
    ['more than 200 items', guards(201), (items: any[]) => items],
    ['a document the upload does not load', guards(2), ([first, second]: any[]) => [first, { ...second, docKey: 'neuro_psych' }]],
    // Offered by a preview made a day later, so only the date is wrong.
    ['a received date in the future', [{ n: 1 }, { n: 2, passed: '2026-12-30' }], (items: any[]) => items],
  ])('%s is refused before anything is written', async (_n, papers, send) => {
    h.today = '2026-12-30'
    const { uploadToken, datesDone, toMark } = await previewOf(papers)
    expect(toMark).toHaveLength(papers.length)
    h.today = '2026-12-29'
    const f = fake()
    expect(await recordOriginalsChunk({ uploadToken, datesDone, items: send(toMark) })).toHaveProperty('error')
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
  let upload: { importId: string; uploadToken: string }
  beforeEach(async () => { upload = await previewed(4) })
  const finish = () => finishOriginalsImport({ uploadToken: upload.uploadToken, rows: [row] })

  it('syncs the To check list from a fresh plan: a paper just marked is in scope and not listed', async () => {
    const f = fake(afterRun, () => ({ data: { status: 'ok', opened: 1, updated: 0, agreed: 2, gone: 1 } }))
    expect(await finish()).toEqual({ ok: true, data: { listed: 1, opened: 1, closed: 3 } })
    expect(f.rpcCalls).toEqual([{
      fn: 'doc201_sheet_checks_sync',
      args: {
        p_import_id: upload.importId, p_actor: 'u1',
        p_rows: [{ ...paperOf('police_clearance'), reason: 'expiry_differs', sheet_expiry: '2027-03-01', sheet_original_date: '2026-03-10', app_expiry: '2027-02-01' }],
        // Every paper of the covered guard, each with the app date the plan saw: the database writes nothing if one it would close moved.
        p_scope: [
          { ...paperOf('police_clearance'), app_expiry: '2027-02-01' }, { ...paperOf('drug_test'), app_expiry: null },
          { ...paperOf('nbi_clearance'), app_expiry: '2027-03-01' }, { ...paperOf('barangay_clearance'), app_expiry: null },
        ],
        p_seen_sync: 4,
      },
    }])
    expect(h.audit.mock.calls.map((c) => c[0].metadata)).toEqual([{ import_id: upload.importId, listed: 1, opened: 1, updated: 0, agreed: 2, gone: 1 }])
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
    const res = await save([paper('police_clearance'), paper('drug_test'), paper('nbi_clearance'), { docKey: 'lesc', forSubmissionId: SUBMISSION, expectedReceiptId: null }])
    expect(res).toEqual({ ok: true, data: { results: [
      { docKey: 'police_clearance', error: expect.stringContaining('changed') },
      { docKey: 'drug_test', error: expect.stringContaining('may already be recorded'), uncertain: true },
      { docKey: 'nbi_clearance', error: null },
      { docKey: 'lesc', error: null },
    ] } })
    expect(f.rpcCalls[3].args).toMatchObject({
      p_employee_id: emp(1), p_received_on: '2026-12-29', p_note: 'from the desk', p_for_submission_id: SUBMISSION, p_expected_generation: null, p_actor: 'u1',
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
