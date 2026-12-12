import { describe, it, expect, vi, beforeEach } from 'vitest'
import sharp from 'sharp'

const createAdminClient = vi.fn()
const renderSignedDmcBuffer = vi.fn(async () => Buffer.from('%PDF-fake'))
const tokenUsable = { value: true }
const reencodeSpy = vi.fn()

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => createAdminClient() }))
vi.mock('@/lib/dmc/sign-token', () => ({ isTokenUsable: () => tokenUsable.value }))
vi.mock('@/lib/dmc/signature-image', async (orig) => {
  const real = await orig<typeof import('@/lib/dmc/signature-image')>()
  return { ...real, reencodeSignaturePng: (raw: Buffer) => { reencodeSpy(); return real.reencodeSignaturePng(raw) } }
})
vi.mock('@/lib/dmc/render', () => ({
  buildDmcProps: vi.fn(async () => ({ props: {} })),
  renderSignedDmcBuffer: (...a: unknown[]) => renderSignedDmcBuffer(...(a as [])),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'vitest' }) }))

import { signDmc, signAllDmc } from './actions'
import { buildDmcProps } from '@/lib/dmc/render'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'

const TOKEN = { token: 't', client_id: 'c1', period_code: '2026-10A', expires_at: '2999-01-01', revoked_at: null }
const DOC = {
  id: 'd1', detachment_id: 'det1', client_id: 'c1', period_code: '2026-10A', period_type: 'billing',
  period_start: '2026-10-01', period_end: '2026-10-15', signed_at: null, voided_at: null,
  prepared_by_name: 'P', reviewed_by_name: 'R',
}

/** Minimal supabase stand-in: every read of a table resolves to that table's row(s). */
function fakeAdmin(o: { listError?: boolean; docError?: boolean; uploadFailsAt?: number; updateError?: boolean; updateRows?: unknown[]; doc?: Record<string, unknown>; pendingCount?: number; signAfterFirstPage?: string } = {}) {
  const uploads: { path: string; body: Buffer }[] = []
  const removed: string[][] = []
  const updates: unknown[] = []
  const updateIs: [string, unknown][] = []
  // Pending list stand-in: ordered ids, filtered by .gt('id', …), cut by .limit(), never more than max_rows (1000) per response.
  // signAfterFirstPage: another signer signs that document right after the first list read (it leaves the pending set).
  const live = Array.from({ length: o.pendingCount ?? 0 }, (_, i) => 'd' + String(i).padStart(5, '0'))
  const signedMeanwhile = new Set<string>()
  const stampedIds: string[] = []
  let listReads = 0
  const listOrders: unknown[][][] = [] // per pending-list read: its .order(col, opts) calls
  const pendingRows = (q: any) => {
    let ids = live.filter((id) => !q.gtId || id > q.gtId)
    ids = ids.slice(0, Math.min(q.lim ?? ids.length, 1000))
    listOrders.push(q.orders)
    if (++listReads === 1 && o.signAfterFirstPage) { live.splice(live.indexOf(o.signAfterFirstPage), 1); signedMeanwhile.add(o.signAfterFirstPage) }
    return ids.map((id) => ({ id }))
  }
  const rows: Record<string, unknown> = { dmc_sign_tokens: TOKEN, dmc_documents: o.doc ?? DOC, clients: { name: 'Client', dmc_portal_signatory_name: null } }
  const from = vi.fn((table: string) => {
    const q: any = {
      select: () => q, eq: (c: string, v: string) => { if (c === 'id') q.eqId = v; return q }, order: (c: string, opts?: unknown) => { (q.orders ??= []).push([c, opts]); return q }, gt: (_c: string, v: string) => { q.gtId = v; return q }, limit: (n: number) => { q.lim = n; return q }, is: (c: string, v: unknown) => { if (q.upd) updateIs.push([c, v]); return q }, update: (v: unknown) => { q.upd = true; updates.push(v); return q },
      maybeSingle: async () => {
        if (table !== 'dmc_documents') return { data: rows[table], error: null }
        if (o.docError) return { data: null, error: { message: 'timeout' } }
        if (!q.eqId) return { data: rows[table], error: null }
        stampedIds.push(q.eqId)
        return { data: { ...(rows[table] as object), id: q.eqId, ...(signedMeanwhile.has(q.eqId) ? { signed_at: '2026-12-02T00:00:00Z' } : {}) }, error: null }
      },
      then: (res: (v: unknown) => unknown) => res(q.upd
        ? { data: o.updateError ? null : (o.updateRows ?? [{ id: 'd1' }]), error: o.updateError ? { message: 'db down' } : null }
        : table === 'dmc_documents' && o.listError ? { data: null, error: { message: 'timeout' } }
        : table === 'dmc_documents' && o.pendingCount !== undefined ? { data: pendingRows(q), error: null, status: 200 }
        : { data: table === 'dmc_documents' ? [DOC] : rows[table], error: null }),
    }
    return q
  })
  const storage = { from: () => ({
    upload: vi.fn(async (path: string, body: Buffer) => { uploads.push({ path, body }); return { error: uploads.length === o.uploadFailsAt ? { message: 'storage' } : null } }),
    remove: vi.fn(async (paths: string[]) => { removed.push(paths); return { error: null } }),
  }) }
  return { from, storage, uploads, removed, updates, updateIs, stampedIds, listOrders }
}

const validPng = async () =>
  'data:image/png;base64,' +
  (await sharp({ create: { width: 300, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()).toString('base64')

const base = { token: 't', signedByName: 'Juan', confirmed: true }

describe('client DMC signing — signature must be a real PNG data URL (SSRF)', () => {
  beforeEach(() => { createAdminClient.mockReset(); renderSignedDmcBuffer.mockClear(); reencodeSpy.mockClear(); tokenUsable.value = true })

  it.each([
    ['http URL', 'http://169.254.169.254/latest/meta-data/'],
    ['svg data URL', 'data:image/svg+xml;base64,PHN2Zy8+'],
  ])('signDmc rejects %s before touching the database or the renderer', async (_l, sig) => {
    const r = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: sig })
    expect(r).toEqual({ ok: false, error: 'Invalid signature.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(renderSignedDmcBuffer).not.toHaveBeenCalled()
  })

  it('signAllDmc rejects an http URL before touching the database or the renderer', async () => {
    const r = await signAllDmc({ ...base, signatureDataUrl: 'https://attacker.example/x.png' })
    expect(r).toEqual({ ok: false, error: 'Invalid signature.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(renderSignedDmcBuffer).not.toHaveBeenCalled()
  })

  it.each(['signDmc', 'signAllDmc'] as const)('%s with a dead link never decodes the image (no pixel work for strangers)', async (fn) => {
    createAdminClient.mockReturnValue(fakeAdmin())
    tokenUsable.value = false
    const sig = await validPng()
    const r = fn === 'signDmc'
      ? await signDmc({ ...base, documentId: 'd1', signatureDataUrl: sig })
      : await signAllDmc({ ...base, signatureDataUrl: sig })
    expect(r).toEqual({ ok: false, error: 'This signing link is no longer valid.' })
    expect(reencodeSpy).not.toHaveBeenCalled()
    expect(renderSignedDmcBuffer).not.toHaveBeenCalled()
  })

  it('signAllDmc re-encodes once and stamps every pending document with the server PNG', async () => {
    const admin = fakeAdmin()
    createAdminClient.mockReturnValue(admin)
    const r = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(r).toEqual({ ok: true, data: { signed: 1 } })
    expect(reencodeSpy).toHaveBeenCalledTimes(1)
    const [, srcArg] = renderSignedDmcBuffer.mock.calls[0] as unknown as [unknown, string]
    const stored = admin.uploads.find((u) => u.path.endsWith('.png'))!
    expect(srcArg).toBe('data:image/png;base64,' + stored.body.toString('base64'))
  })

  it('a legacy document whose DTR cannot be read is reported unsigned by both actions, never as "0 signed, you may close the window"', async () => {
    createAdminClient.mockReturnValue(fakeAdmin())
    vi.mocked(buildDmcProps).mockRejectedValueOnce(new DmcSourceReadError()).mockRejectedValueOnce(new DmcSourceReadError())
    const all = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(all).toMatchObject({ ok: false, error: expect.stringContaining('0 of 1 documents signed') })
    const one = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: await validPng() })
    expect(one).toMatchObject({ ok: false, error: expect.stringContaining('could not be read') })
  })

  it('signDmc renders and stores the server re-encoded PNG for a valid signature', async () => {
    const admin = fakeAdmin()
    createAdminClient.mockReturnValue(admin)
    const r = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: await validPng() })
    expect(r).toEqual({ ok: true, data: { signed: 1 } })
    const [, srcArg] = renderSignedDmcBuffer.mock.calls[0] as unknown as [unknown, string]
    expect(srcArg).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/)
    const stored = admin.uploads.find((u) => u.path.endsWith('.png'))!
    expect(srcArg).toBe('data:image/png;base64,' + stored.body.toString('base64'))
    expect((await sharp(stored.body).metadata()).format).toBe('png')
  })

  it('a failed list of pending documents is an error, never "0 signed" success (catches a signer told they are done while documents stay pending)', async () => {
    createAdminClient.mockReturnValue(fakeAdmin({ listError: true }))
    const r = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('could not be read') })
  })

  it('Sign all with more than 1,000 pending documents signs every one, not just the first page (catches the last document staying unsigned while the signer is told they are done)', async () => {
    const admin = fakeAdmin({ pendingCount: 1001 })
    createAdminClient.mockReturnValue(admin)
    const r = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(r).toEqual({ ok: true, data: { signed: 1001 } })
    expect(admin.updates.filter((u) => (u as { sign_method?: string }).sign_method)).toHaveLength(1001)
  }, 60_000)

  it('Sign all still signs the last pending document when another signer signs one between list pages (catches an offset read skipping it while the signer is told they are done)', async () => {
    const admin = fakeAdmin({ pendingCount: 1001, signAfterFirstPage: 'd00000' })
    createAdminClient.mockReturnValue(admin)
    const r = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(admin.stampedIds).toContain('d01000')
    // Keyset paging is only stable if every page reads in id order.
    expect(admin.listOrders).toHaveLength(2)
    for (const orders of admin.listOrders) expect(orders).toEqual([['id', { ascending: true }]])
    expect(r).toEqual({ ok: true, data: { signed: 1000 } })
  }, 60_000)

  it('a failed read of one document is reported unsigned by both actions, not counted as skipped', async () => {
    createAdminClient.mockReturnValue(fakeAdmin({ docError: true }))
    const all = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(all).toMatchObject({ ok: false, error: expect.stringContaining('0 of 1 documents signed') })
  })

  it('a failed signed-PDF upload is not counted signed and the document is not updated (catches a document marked signed with no signed PDF)', async () => {
    const admin = fakeAdmin({ uploadFailsAt: 1 })
    createAdminClient.mockReturnValue(admin)
    const r = await signAllDmc({ ...base, signatureDataUrl: await validPng() })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('0 of 1 documents signed') })
    expect(admin.updates.filter((u) => (u as { sign_method?: string }).sign_method)).toHaveLength(0)
  })

  it('a failed update is not counted signed and keeps the uploads (the update may have applied)', async () => {
    const admin = fakeAdmin({ updateError: true })
    createAdminClient.mockReturnValue(admin)
    const r = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: await validPng() })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('could not be read') })
    expect(admin.removed).toHaveLength(0)
  })

  it('an update that changed no row (another signer won) is skipped, not signed, and removes the objects just uploaded', async () => {
    const admin = fakeAdmin({ updateRows: [] })
    createAdminClient.mockReturnValue(admin)
    const r = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: await validPng() })
    expect(r).toEqual({ ok: false, error: 'Document already signed or unavailable.' })
    expect(admin.removed).toEqual([admin.uploads.map((u) => u.path)])
  })

  it.each([['billing'], ['beyond_12h']])('the %s signing update only matches a row that is still unvoided and unsigned (catches a document voided after the read being stamped signed)', async (periodType) => {
    const admin = fakeAdmin({ doc: { ...DOC, period_type: periodType } })
    createAdminClient.mockReturnValue(admin)
    const r = await signDmc({ ...base, documentId: 'd1', signatureDataUrl: await validPng() })
    expect(r).toEqual({ ok: true, data: { signed: 1 } })
    expect(admin.updateIs).toEqual(expect.arrayContaining([['signed_at', null], ['voided_at', null]]))
  })
})
