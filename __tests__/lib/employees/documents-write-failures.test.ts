import { beforeEach, describe, expect, it, vi } from 'vitest'

// documents.ts write failures are classified through writeFailure (house rule S): a DEFINITE refusal carries no
// `uncertain` (the row was not written, so the client may delete the scan it just uploaded); anything that may follow a
// COMMITTED write carries `uncertain: true` plus the "may already be" sentence (the client must keep the scan). The raw
// database message never reaches the result.

// a document type id is a canonical uuid (the save action refuses any other spelling)
const T1 = '00000000-0000-4000-8000-0000000000a1'
const mocks = vi.hoisted(() => ({
  // What the next write resolves to, set per test: the update / insert go through the doc201_manual_record_write rpc
  // (its `data` is rebuilt per op below), attachDocumentFile through the table update.
  writeResult: { data: null as unknown, error: null as unknown, status: 200 as number },
  remove: vi.fn(async () => ({ error: null })),
  createSignedUrl: vi.fn(async (): Promise<{ data: unknown; error: unknown }> => ({ data: { signedUrl: 'https://signed.example/x' }, error: null })),
}))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({
  requireDocumentEdit: vi.fn(async () => ({ ok: true, userId: 'u1' })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canViewSection: vi.fn(() => true),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201EventTypeMap: async () => new Map([[T1, 'nbi_clearance']]) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/storage/path-scope', () => ({
  isPathUnderScope: () => true,
  isEmployeeDocumentPath: () => true,
}))

function makeClient() {
  const prev = { id: 'rec-1', employee_id: 'emp-1', document_type_id: T1, file_path: null, expiry_date: null }
  let mode: 'read' | 'write' = 'read'
  let isUpdate = false
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'in']) q[m] = () => q
  q.update = () => { mode = 'write'; isUpdate = true; return q }
  q.insert = () => { mode = 'write'; return q }
  q.single = async () => (mode === 'write' ? mocks.writeResult : { data: prev, error: null })
  q.maybeSingle = async () => ({ data: prev, error: null })
  // `await …update(…).eq(…)` (no .single()) resolves through the thenable.
  // An update is compare-and-swap and reads its row back (`.select()` after `.update()`): a success returns the row.
  const updated = { id: 'rec-1', employee_id: 'emp-1', document_type_id: T1, expiry_date: null }
  q.then = (resolve: (v: unknown) => unknown) => resolve(
    mode !== 'write' ? { data: [prev], error: null }
      : isUpdate && !(mocks.writeResult as { error: unknown }).error ? { data: [updated], error: null, status: 200 } : mocks.writeResult,
  )
  // The hand-edit save: a failure passes through as scripted; success hands back the written row's id.
  const rpc = async (_fn: string, args: { p: { op: string } }) => (
    mocks.writeResult.error
      ? mocks.writeResult
      : { data: { row: { id: args.p.op === 'insert' ? 'rec-9' : 'rec-1' }, events: 0 }, error: null, status: 200 }
  )
  return { from: () => q, rpc, storage: { from: () => ({ remove: mocks.remove, createSignedUrl: mocks.createSignedUrl }) } }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import { upsertDocumentRecord, attachDocumentFile, getDocumentSignedUrl } from '@/lib/employees/documents'

const EMP_UUID = '11111111-1111-4111-8111-111111111111'
const MAYBE_SAVED = 'Save failed — check your connection and try again. It may already be saved.'
const MAYBE_ATTACHED = 'Attach failed — check your connection and try again. It may already be attached.'
const DUPLICATE = 'This employee already has a record for that document type — edit it instead.'
const RAW = 'FATAL: connection reset by peer (secret detail)'

const base = { employeeId: 'emp-1', documentTypeId: T1, documentNumber: null, issueDate: null, expiryDate: null, remarks: null }
const insertDoc = () => upsertDocumentRecord({ ...base, filePath: 'emp-1/a.pdf', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf' })
const updateDoc = () => upsertDocumentRecord({ ...base, id: 'rec-1', filePath: 'emp-1/a.pdf', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf' })
const attachDoc = () => attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', filePath: 'emp-1/a.pdf', fileName: 'a.pdf', fileSize: 10, mimeType: 'application/pdf' })

function failWith(error: unknown, status: number) {
  mocks.writeResult = { data: null, error, status }
}

beforeEach(() => {
  mocks.writeResult = { data: { id: 'rec-9' }, error: null, status: 201 }
  mocks.remove.mockClear()
})

describe('upsertDocumentRecord / attachDocumentFile — write failure classification', () => {
  const writes: Array<[string, () => Promise<unknown>, string]> = [
    ['upsertDocumentRecord (insert)', insertDoc, MAYBE_SAVED],
    ['upsertDocumentRecord (update)', updateDoc, MAYBE_SAVED],
    ['attachDocumentFile', attachDoc, MAYBE_ATTACHED],
  ]

  it.each(writes)('%s: status 0 (transport failure) → uncertain, maybe-done sentence, raw text hidden', async (_n, run, maybe) => {
    failWith({ message: RAW, code: '' }, 0)
    expect(await run()).toEqual({ ok: false, error: maybe, uncertain: true })
  })

  it.each(writes)('%s: a 08006 code → uncertain', async (_n, run, maybe) => {
    failWith({ message: RAW, code: '08006' }, 503)
    expect(await run()).toEqual({ ok: false, error: maybe, uncertain: true })
  })

  it.each(writes)('%s: a 42501 refusal → definite, redacted fixed sentence, no `uncertain`', async (_n, run) => {
    failWith({ message: RAW, code: '42501' }, 403)
    const res = (await run()) as { ok: boolean; error: string; uncertain?: true }
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/^Could not (save the document|attach the file) — try again\.$/)
    expect(res.error).not.toContain('secret detail')
    expect('uncertain' in res).toBe(false)
  })

  it('insert: a 23505 refusal → the edit-it-instead sentence, no `uncertain`', async () => {
    failWith({ message: 'duplicate key value violates unique constraint', code: '23505' }, 409)
    const res = await insertDoc()
    expect(res).toEqual({ ok: false, error: DUPLICATE })
    expect('uncertain' in res).toBe(false)
  })

  it('insert: an uncertain failure never takes the 23505 branch (status 0 with a 23505 code)', async () => {
    failWith({ message: RAW, code: '23505' }, 0)
    expect(await insertDoc()).toEqual({ ok: false, error: MAYBE_SAVED, uncertain: true })
  })

  it('success is unchanged', async () => {
    expect(await insertDoc()).toEqual({ ok: true, data: { id: 'rec-9' } })
    expect(await updateDoc()).toEqual({ ok: true, data: { id: 'rec-1' } })
    expect(await attachDoc()).toEqual({ ok: true, data: { id: 'rec-1' } })
  })

  it('attach failure does not remove any stored object', async () => {
    failWith({ message: RAW, code: '' }, 0)
    await attachDoc()
    expect(mocks.remove).not.toHaveBeenCalled()
  })
})

describe('getDocumentSignedUrl — a storage failure never shows the storage text', () => {
  // Failure caught: the Open button on the Documents tab / Expiring Files toasts the raw storage message ("Object not found",
  // a bucket or key detail) because the action returned error.message to the browser.
  it('returns a fixed sentence, never the storage text', async () => {
    mocks.createSignedUrl.mockResolvedValueOnce({ data: null, error: { message: RAW } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await getDocumentSignedUrl(EMP_UUID, `${EMP_UUID}/a.pdf`)
    spy.mockRestore()
    expect(r).toEqual({ ok: false, error: 'Could not open the file — try again.' })
  })

  // Failure caught: a caller-supplied free-text employeeId (with a matching bogus path) reaches the failure log line, which carries employeeId.
  it('refuses a non-UUID employeeId before signing or logging', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.createSignedUrl.mockClear()
    const r = await getDocumentSignedUrl('Juan Synthetic', 'Juan Synthetic/a.pdf')
    expect(r).toEqual({ ok: false, error: 'No employee.' })
    expect(mocks.createSignedUrl).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('success still returns the signed url', async () => {
    expect(await getDocumentSignedUrl(EMP_UUID, `${EMP_UUID}/a.pdf`)).toEqual({ ok: true, data: { url: 'https://signed.example/x' } })
  })
})
