import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  target: vi.fn(),
  build: vi.fn(),
  render: vi.fn(async () => Buffer.from('pdf')),
  renderSupp: vi.fn(async () => Buffer.from('pdf2')),
  lock: vi.fn(async (): Promise<string> => 'closed'),
  drift: vi.fn(),
  upload: vi.fn(async (_path: string, ..._rest: unknown[]) => ({ error: null as null | { message: string } })),
  remove: vi.fn(async (_paths: string[]) => ({ error: null as null | { message: string } })),
  rpc: vi.fn(),
  signed: vi.fn(async (p: string) => ({ data: { signedUrl: `https://signed/${p}` }, error: null })),
  docs: {} as Record<string, unknown>,
  docsAfterSave: null as null | Record<string, unknown>,
  items: 2,
  createAdmin: vi.fn(),
}))

vi.mock('@/lib/dmc/sa-dmc-gate', () => ({ resolveSaDmcTarget: h.target }))
vi.mock('@/lib/dmc/render', () => ({ buildDmcProps: h.build, renderDmcBuffer: h.render, renderBeyondTwelveBuffer: h.renderSupp }))
vi.mock('@/lib/dtr-scope', async (orig) => ({ periodLockMessage: (await orig<typeof import('@/lib/dtr-scope')>()).periodLockMessage, periodLockState: h.lock }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: h.drift }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.createAdmin(); return admin() } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { previewSaDmc, printFinalSaDmc } from '../actions'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'

const DET = '11111111-1111-4111-8111-111111111111'
const IN = { clientKey: 'mcdonalds' as const, detachmentId: DET, periodCode: 'P1', periodStart: '2026-11-01', periodEnd: '2026-11-15', periodType: 'payroll' as const }
const GOOD = (type: string) => ({
  id: `doc-${type}`, period_type: type, client_id: 'c1', period_start: '2026-11-01', period_end: '2026-11-15',
  pdf_path: `${DET}/P1/${type}/unsigned-1.pdf`, created_at: '2026-11-16T01:00:00Z', prepared_by_name: 'Ana',
  render_props: { v: 1, props: { title: 't', storeGroup: '1', dates: [], dailyTotals: {}, guards: [{ guardId: 'g1', byDate: { '2026-11-02': 8 } }, { guardId: 'g2', byDate: {} }] } },
})

function session() {
  return {
    from: (table: string) => {
      const f: Record<string, unknown> = {}
      const q: any = { select: () => q, eq: (c: string, v: unknown) => { f[c] = v; return q }, is: () => q,
        maybeSingle: async () => ({ data: table === 'dmc_documents' ? (h.docs[String(f.period_type)] ?? null) : null, error: null }) }
      return q
    },
  }
}
function admin() {
  return {
    storage: { from: () => ({ upload: h.upload, remove: h.remove, createSignedUrl: h.signed }) },
    rpc: h.rpc,
    from: () => ({ select: () => ({ eq: async () => ({ count: h.items, error: null }) }) }),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.docs = {}
  h.docsAfterSave = null
  h.items = 2
  h.lock.mockResolvedValue('closed')
  h.upload.mockResolvedValue({ error: null })
  h.drift.mockResolvedValue({ kind: 'checked', check: { report: { hasDrift: false } } })
  h.target.mockImplementation(async () => ({
    ok: true,
    data: { userId: 'u1', userName: 'Ana SA', supabase: session(), client: { id: 'c1', name: 'McDonalds' }, detachment: { id: DET, name: 'S1', batch_id: 'b', status: 'operational' },
      period: { id: 'p1', code: 'P1', start: '2026-11-01', end: '2026-11-15', status: 'closed' } },
  }))
  h.build.mockResolvedValue({ props: { title: 'T', branchName: 'B', periodStartLabel: 'S', periodEndLabel: 'E', storeGroup: 'G1' }, aggregate: { guards: [], beyond: [] }, fingerprint: 'fp-1', rowCount: 0 })
  h.rpc.mockImplementation(async () => { if (h.docsAfterSave) h.docs = h.docsAfterSave; return { data: { document_id: 'new', supplement_id: null }, error: null } })
})

describe('previewSaDmc', () => {
  it('a store outside the SA\'s own stores is refused by the gate, and no service-role client is ever created (catches a leak of another store\'s hours)', async () => {
    h.target.mockResolvedValue({ ok: false, error: "This store isn't one of yours." })
    expect(await previewSaDmc(IN)).toEqual({ ok: false, error: "This store isn't one of yours." })
    expect(h.build).not.toHaveBeenCalled()
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
  it('renders with the session client, watermarked, and creates no service-role client', async () => {
    const r = await previewSaDmc(IN)
    expect(r.ok).toBe(true)
    expect(h.build.mock.calls[0][1]).toMatchObject({ watermark: 'PREVIEW — not final' })
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
  it('rejects input that is not a known client, uuid, type or period (runtime validation before any read)', async () => {
    expect((await previewSaDmc({ ...IN, detachmentId: 'x' })).ok).toBe(false)
    expect((await previewSaDmc({ ...IN, periodType: 'beyond_12h' as any })).ok).toBe(false)
    expect(h.target).not.toHaveBeenCalled()
  })
})

describe('printFinalSaDmc', () => {
  it('a tab opened before the store moved to another batch (same code, other dates) refuses with the reload text and saves nothing (catches a final saved for dates the SA never saw)', async () => {
    const stale = { ...IN, periodStart: '2026-11-02', periodEnd: '2026-11-16' }
    expect(await printFinalSaDmc(stale)).toEqual({ ok: false, error: "Couldn't open this DMC — reload the page and try again." })
    expect(await previewSaDmc(stale)).toMatchObject({ ok: false, error: expect.stringContaining('reload the page') })
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.build).not.toHaveBeenCalled()
  })
  it('a press that loses the 23505 race removes its own uploads and keeps the winner\'s saved copy (catches orphaned PDFs from every losing press)', async () => {
    h.rpc.mockImplementationOnce(async () => { h.docs = { payroll: GOOD('payroll') }; return { data: null, error: { code: '23505', message: 'duplicate' } } })
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: true })
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith([h.upload.mock.calls[0][0]])
    expect(h.remove.mock.calls[0][0]).not.toContain(GOOD('payroll').pdf_path)
  })
  it('an ambiguous save outcome (no SQLSTATE: network drop) deletes nothing, because the row may exist', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'fetch failed' } })
    const r = await printFinalSaDmc(IN)
    expect(r.ok).toBe(false)
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.remove).not.toHaveBeenCalled()
  })
  it('an error code the save function does not raise itself (08007: commit outcome unknown) deletes nothing, because the row may exist (catches the PDF of record deleted under a committed save)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '08007', message: 'transaction resolution unknown' } })
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: false })
    expect(h.remove).not.toHaveBeenCalled()
  })
  it('a failed supplement upload removes the main PDF this attempt already uploaded', async () => {
    h.build.mockResolvedValue({ props: { title: 'T', branchName: 'B', periodStartLabel: 'S', periodEndLabel: 'E', storeGroup: 'G1' }, aggregate: { guards: [], beyond: [{}] }, fingerprint: 'fp-1', rowCount: 0 })
    h.upload.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { message: 'storage' } })
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: false })
    expect(h.remove).toHaveBeenCalledWith([h.upload.mock.calls[0][0]])
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a saved copy whose required over-12h supplement link cannot be signed is an error, not a "complete" record without the link', async () => {
    h.docs = { payroll: GOOD('payroll'), beyond_12h: { ...GOOD('beyond_12h'), pdf_path: `${DET}/P1/beyond_12h/unsigned-2.pdf` } }
    h.signed.mockImplementation(async (p: string) => p.includes('beyond_12h') ? { data: null, error: { message: 'storage' } } as any : { data: { signedUrl: `https://signed/${p}` }, error: null })
    expect(await printFinalSaDmc(IN)).toEqual({ ok: false, error: "Couldn't save the DMC — try again." })
    h.signed.mockImplementation(async (p: string) => ({ data: { signedUrl: `https://signed/${p}` }, error: null }))
  })
  it('an empty saved final (no guards, no line items) is complete: in_sync while the period has no DTR rows, changed once rows appear (never "unverifiable")', async () => {
    const emptyDoc = { ...GOOD('payroll'), render_props: { v: 1, props: { title: 't', storeGroup: '1', dates: [], dailyTotals: {}, guards: [] } } }
    h.docs = { payroll: emptyDoc }
    h.items = 0
    expect(await printFinalSaDmc(IN)).toMatchObject({ ok: true, data: { record: 'complete', drift: 'in_sync' } })
    h.build.mockResolvedValueOnce({ props: {}, aggregate: { guards: [{ guardId: 'g9' }], beyond: [] }, fingerprint: 'fp-2', rowCount: 1 })
    expect(await printFinalSaDmc(IN)).toMatchObject({ ok: true, data: { record: 'complete', drift: 'changed' } })
    expect(h.drift).not.toHaveBeenCalled()
  })
  it('an open period with nothing saved refuses before any upload (catches a final saved early)', async () => {
    h.lock.mockResolvedValue('open')
    expect(await printFinalSaDmc(IN)).toEqual({ ok: false, error: "This period isn't closed yet — print a preview instead." })
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.build).not.toHaveBeenCalled()
  })
  it('sends the fingerprint of the SAME read whose rows were rendered (catches a fingerprint of rows the PDF did not use)', async () => {
    h.docsAfterSave = { payroll: GOOD('payroll') }
    const r = await printFinalSaDmc(IN)
    expect(r.ok).toBe(true)
    expect(h.build).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('sa_save_dmc', expect.objectContaining({ p_expected_fingerprint: 'fp-1', p_actor: 'u1' }))
  })
  it('stale (EWD01) then success: one retry from a fresh read; stale twice: the confirm-hours text', async () => {
    h.docsAfterSave = { payroll: GOOD('payroll') }
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: 'EWD01', message: 'stale' } })
    expect((await printFinalSaDmc(IN)).ok).toBe(true)
    expect(h.build).toHaveBeenCalledTimes(2)
    vi.clearAllMocks(); h.docs = {}
    h.rpc.mockResolvedValue({ data: null, error: { code: 'EWD01', message: 'stale' } })
    const r = await printFinalSaDmc(IN)
    expect(r).toEqual({ ok: false, error: "Couldn't confirm the hours for this DMC — press Print again; if it keeps happening, ask the payroll admin." })
    expect(h.build).toHaveBeenCalledTimes(2)
  })
  it('42501 conflict gives the mismatched-record text and no signed URL', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'conflict' } })
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('different client or dates') })
    expect(h.signed).not.toHaveBeenCalled()
  })
  it('23505 whose re-read finds nothing: mismatched-record text, exactly one upload, one rpc call (no upload loop on a hidden old-client row)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate' } })
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('different client or dates') })
    expect(h.upload).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })
  it('23505 with a visible winner: both presses end on the same saved copy, with distinct storage names', async () => {
    h.rpc.mockImplementationOnce(async () => ({ data: { document_id: 'a' }, error: null }))
    h.docsAfterSave = { payroll: GOOD('payroll') }
    await printFinalSaDmc(IN)
    h.docs = {}
    h.rpc.mockImplementationOnce(async () => { h.docs = { payroll: GOOD('payroll') }; return { data: null, error: { code: '23505', message: 'duplicate' } } })
    const r2 = await printFinalSaDmc(IN)
    expect(r2).toMatchObject({ ok: true, data: { url: expect.stringContaining('unsigned-1.pdf') } })
    const paths = h.upload.mock.calls.map((c) => c[0] as string)
    expect(new Set(paths).size).toBe(paths.length)
  })
  it('a saved copy for another client or dates is refused with no signed URL', async () => {
    h.docs = { payroll: { ...GOOD('payroll'), client_id: 'other' } }
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('different client or dates') })
    expect(h.signed).not.toHaveBeenCalled()
  })
  it('the URL comes from pdf_path even when a signed scan exists, and a reopened period still reprints', async () => {
    h.docs = { payroll: { ...GOOD('payroll'), signed_pdf_path: 'x/signed-9.pdf' } }
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: true, data: { url: `https://signed/${DET}/P1/payroll/unsigned-1.pdf`, record: 'complete', drift: 'in_sync', savedBy: 'Ana' } })
    h.lock.mockResolvedValue('open')
    expect((await printFinalSaDmc(IN)).ok).toBe(true)
  })
  it('an incomplete saved copy (line items 0 vs 2 guards) says so and runs no drift check', async () => {
    h.docs = { payroll: GOOD('payroll') }
    h.items = 0
    const r = await printFinalSaDmc(IN)
    expect(r).toMatchObject({ ok: true, data: { record: 'incomplete', drift: null } })
    expect(h.drift).not.toHaveBeenCalled()
  })
  it('a drift check that throws is "check_failed", never a silent "no drift"; a changed result is shown', async () => {
    h.docs = { payroll: GOOD('payroll') }
    h.drift.mockRejectedValueOnce(new Error('db'))
    expect(await printFinalSaDmc(IN)).toMatchObject({ ok: true, data: { drift: 'check_failed' } })
    h.drift.mockResolvedValueOnce({ kind: 'checked', check: { report: { hasDrift: true } } })
    expect(await printFinalSaDmc(IN)).toMatchObject({ ok: true, data: { drift: 'changed' } })
  })
  it('a DTR read error refuses before any upload', async () => {
    h.build.mockRejectedValue(new DmcSourceReadError())
    expect(await printFinalSaDmc(IN)).toMatchObject({ ok: false, error: expect.stringContaining("Couldn't read every DTR row") })
    expect(h.upload).not.toHaveBeenCalled()
  })
})

// ---- signed copy upload (#2508) ---------------------------------------------------------------------------------------------
// the request headers the audit row's ip / user agent are read from (the audit row is written inside dmc_attach_signed_scan)
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'Test-UA/1.0' }) }))
vi.mock('@/lib/dmc/signed-scan-notify', () => ({ notifyDmcSignedBySa: vi.fn(async () => {}) }))
import { uploadSaSignedScan, viewSaSignedScan } from '../actions'
import { notifyDmcSignedBySa } from '@/lib/dmc/signed-scan-notify'

const PDF = Buffer.from('%PDF-1.4 synthetic scan').toString('base64')
const SUB = 'aaaaaaaa-0000-4000-8000-000000000001'
const SCAN = { ...IN, documentId: 'doc-payroll', clientSubmissionId: SUB, signedByName: 'Pat Signer', signedAt: '2026-11-20', fileBase64: PDF }

describe('uploadSaSignedScan', () => {
  beforeEach(() => { h.docs = { payroll: GOOD('payroll') }; h.rpc.mockResolvedValue({ data: { scan_id: 's1', replaced: false }, error: null }) })

  it('a file whose bytes are not a PDF, PNG or JPEG is refused before anything is stored (catches an .exe renamed to .pdf landing in the bucket)', async () => {
    const r = await uploadSaSignedScan({ ...SCAN, fileBase64: Buffer.from('MZ not a scan at all').toString('base64') })
    expect(r).toEqual({ ok: false, error: 'Upload a PDF, JPG or PNG file.' })
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a file over the size cap is refused before the store is even looked up (catches a body Vercel would cut off with a generic error)', async () => {
    const r = await uploadSaSignedScan({ ...SCAN, fileBase64: 'A'.repeat(4 * 1024 * 1024 + 8) })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('too large') })
    expect(h.target).not.toHaveBeenCalled()
    expect(h.upload).not.toHaveBeenCalled()
  })
  it('a store outside the SA\'s own stores is refused by the gate and no service-role client is created', async () => {
    h.target.mockResolvedValue({ ok: false, error: "This store isn't one of yours." })
    expect(await uploadSaSignedScan(SCAN)).toEqual({ ok: false, error: "This store isn't one of yours." })
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
  it('a blank signer name or a malformed date is refused with a fixed text (catches a blank name stored as the signer)', async () => {
    expect((await uploadSaSignedScan({ ...SCAN, signedByName: '   ' })).ok).toBe(false)
    expect((await uploadSaSignedScan({ ...SCAN, signedAt: '20/11/2026' })).ok).toBe(false)
    expect(h.target).not.toHaveBeenCalled()
  })
  it('uploads under the sheet\'s own signed-* folder and calls the one write function with the SA as the actor', async () => {
    const r = await uploadSaSignedScan(SCAN)
    expect(r).toEqual({ ok: true, data: { scanId: 's1', replaced: false, repeat: false } })
    expect(String(h.upload.mock.calls[0][0])).toMatch(new RegExp(`^${DET}/P1/payroll/signed-\\d+-[0-9a-f-]{36}\\.pdf$`))
    expect(h.rpc).toHaveBeenCalledWith('dmc_attach_signed_scan', expect.objectContaining({ p_actor: 'u1', p_source: 'sa', p_document_id: 'doc-payroll', p_signed_by_name: 'Pat Signer', p_client_submission_id: SUB, p_ip: '203.0.113.9', p_user_agent: 'Test-UA/1.0' }))
  })
  it('the database refusing the write (42501) deletes ONLY the object this call just uploaded, never an older copy', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'not allowed' } })
    const r = await uploadSaSignedScan(SCAN)
    expect(r.ok).toBe(false)
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith([h.upload.mock.calls[0][0]])
  })
  it('an ambiguous outcome (network drop, no SQLSTATE) deletes nothing, because the write may have committed and the sheet would point at a missing file', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'fetch failed' } })
    expect((await uploadSaSignedScan(SCAN)).ok).toBe(false)
    expect(h.remove).not.toHaveBeenCalled()
  })
  it('a form printed for sheet A is refused once the live sheet is B (a Regenerate in another tab), before any upload (catches A\'s signed paper attached to B)', async () => {
    expect(await uploadSaSignedScan({ ...SCAN, documentId: 'doc-old' })).toMatchObject({ ok: false, error: expect.stringContaining('reload the page') })
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a missing or malformed submission id, or a date that is not on the calendar, is refused before anything is stored (catches an orphan file per retry of 2026-02-30)', async () => {
    expect((await uploadSaSignedScan({ ...SCAN, clientSubmissionId: 'x' })).ok).toBe(false)
    expect(await uploadSaSignedScan({ ...SCAN, signedAt: '2026-02-30' })).toMatchObject({ ok: false, error: expect.stringContaining('Pick the date') })
    expect(h.upload).not.toHaveBeenCalled()
  })
  it('a repeat (the retry of an upload that already committed) sends no second notice and removes only the object this attempt uploaded', async () => {
    h.rpc.mockResolvedValue({ data: { scan_id: 's1', replaced: false, repeat: true }, error: null })
    expect(await uploadSaSignedScan(SCAN)).toMatchObject({ ok: true, data: { scanId: 's1', repeat: true } })
    expect(notifyDmcSignedBySa).not.toHaveBeenCalled()
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith([h.upload.mock.calls[0][0]])
  })
  it('a replay that a newer copy has superseded shows the reload text, sends no notice, and removes only this attempt\'s object (catches a false success and a second admin notice)', async () => {
    h.rpc.mockResolvedValue({ data: { superseded: true, document_id: 'doc-payroll', repeat: true }, error: null })
    expect(await uploadSaSignedScan(SCAN)).toMatchObject({ ok: false, error: expect.stringContaining('newer signed copy is already on file') })
    expect(notifyDmcSignedBySa).not.toHaveBeenCalled()
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith([h.upload.mock.calls[0][0]])
  })
  it('a function answer without a scan id is not a success: no notice, and the uploaded file is kept (the write is unconfirmed)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: null })
    expect((await uploadSaSignedScan(SCAN)).ok).toBe(false)
    expect(notifyDmcSignedBySa).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
  })
  it('a sheet the client signed online is refused for the SA before any upload (catches an SA overwriting the client\'s own signature)', async () => {
    h.docs = { payroll: { ...GOOD('payroll'), sign_method: 'digital' } }
    expect(await uploadSaSignedScan(SCAN)).toMatchObject({ ok: false, error: expect.stringContaining('signed this DMC online') })
    expect(h.upload).not.toHaveBeenCalled()
  })
})

describe('viewSaSignedScan', () => {
  it('a malformed scan id is refused before any lookup', async () => {
    expect(await viewSaSignedScan({ ...IN, scanId: 'x' } as any)).toMatchObject({ ok: false })
    expect(h.target).not.toHaveBeenCalled()
  })
})
