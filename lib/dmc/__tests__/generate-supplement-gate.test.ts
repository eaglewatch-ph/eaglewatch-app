import { describe, it, expect, vi, beforeEach } from 'vitest'

// generateDmc is a 'use server' action; everything it imports is mocked so the
// payroll-only gating of the over-12h supplement can be exercised without auth,
// storage or a database.
const h = vi.hoisted(() => ({
  liInsertError: null as null | { message: string },
  saveError: null as null | { code: string; message: string },
  rpc: vi.fn(),
  remove: vi.fn(async () => ({ error: null })),
  // the service-role read of dmc_documents.pdf_path the upload cleanup makes before removing
  refRead: { data: null as null | { id: string }, error: null as null | { message: string } },
  // which table and which pdf_path that read asked for
  refFrom: vi.fn(),
  refEq: vi.fn(),
  period: { start_date: '2026-09-16', end_date: '2026-09-30' } as null | { start_date: string; end_date: string },
  periodLockState: vi.fn(async (): Promise<string> => 'closed'),
  buildDmcProps: vi.fn(),
  renderDmcBuffer: vi.fn(),
  upload: vi.fn(async (): Promise<{ error: null | { message: string } }> => ({ error: null })),
  refreshBeyondSupplement: vi.fn(),
  logAuditEvent: vi.fn(async () => {}),
  canView: { allowed: true, parent: true },
}))
const { periodLockState, buildDmcProps, renderDmcBuffer, upload, refreshBeyondSupplement, logAuditEvent } = h

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'a@b.c' } } }) },
    // the sheet itself is saved through dmc_insert_generated_sheet (#3314); it returns one row
    rpc: (fn: string, args: unknown) => {
      h.rpc(fn, args)
      return Promise.resolve(h.saveError
        ? { data: null, error: h.saveError }
        : { data: [{ document_id: 'doc1', document_created_at: '2026-10-01T00:00:00Z' }], error: null })
    },
    from: (table: string) => {
      const q: any = {
        select: () => q,
        eq: () => q,
        or: () => q,
        not: () => q,
        limit: () => q,
        maybeSingle: async () => ({
          data: table === 'detachments' ? { batch_id: 'b1' } : table === 'payroll_periods' ? h.period : null,
        }),
        // dmc_line_items is the one table the action inserts into directly
        insert: () =>
          table === 'dmc_line_items' ? Promise.resolve({ error: h.liInsertError }) : Promise.resolve({ error: { message: 'unexpected direct insert' } }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ upload: h.upload, remove: h.remove }) },
    from: (table: string) => {
      h.refFrom(table)
      const q: any = { select: () => q, eq: (col: string, val: unknown) => { h.refEq(col, val); return q }, limit: () => q, maybeSingle: async () => h.refRead }
      return q
    },
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
// The section VIEW right the actions also check (#3175): admitting by default; one test flips it off.
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: (_a: unknown, key: string) => (key === 'manhour' ? h.canView.parent : h.canView.allowed) }))
vi.mock('@/lib/dtr-scope', async (orig) => ({ periodLockMessage: (await orig<typeof import('@/lib/dtr-scope')>()).periodLockMessage, periodLockState: h.periodLockState }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: h.logAuditEvent }))
vi.mock('@/lib/dmc/render', () => ({
  buildDmcProps: h.buildDmcProps, renderDmcBuffer: h.renderDmcBuffer, renderBeyondTwelveBuffer: vi.fn(), renderBundleBuffer: vi.fn(),
}))
vi.mock('@/lib/dmc/line-items', () => ({ toLineItems: vi.fn(() => []) }))
vi.mock('@/lib/dmc/snapshot', () => ({ toDmcSnapshot: vi.fn(() => ({})), propsForStoredDoc: vi.fn() }))
vi.mock('@/lib/dmc/supplement', () => ({ refreshBeyondSupplement: h.refreshBeyondSupplement }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { generateDmc } from '@/app/dashboard/admin/manhour/dmc/actions'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'

const PROPS = {
  title: 'T', branchName: 'B', periodStartLabel: 'S', periodEndLabel: 'E', storeGroup: 'G7',
}
const INPUT = {
  detachmentId: 'd1', clientId: 'c1', clientName: 'C', periodCode: '2026-09B',
  periodStart: '2026-09-16', periodEnd: '2026-09-30',
}

beforeEach(() => {
  vi.clearAllMocks()
  h.liInsertError = null
  h.saveError = null
  h.refRead = { data: null, error: null }
  h.canView.allowed = true
  h.canView.parent = true
  h.period = { start_date: '2026-09-16', end_date: '2026-09-30' }
  periodLockState.mockResolvedValue('closed')
  upload.mockResolvedValue({ error: null })
  buildDmcProps.mockResolvedValue({ props: PROPS, aggregate: { guards: [], beyond: [] } })
  renderDmcBuffer.mockResolvedValue(Buffer.from('pdf'))
  refreshBeyondSupplement.mockResolvedValue({ action: 'create', supplementId: 's1', error: null })
})

describe('generateDmc — the section view right', () => {
  // The failure caught: an admin with the edit right but barred from reading the section (a 'read' restriction) passes the edit gate, then
  // the narrowed dmc_documents SELECT policy hides the rows the action reads back: an RLS-shaped failure after work was done.
  it('an editor barred from viewing the DMC section is refused up front: nothing is built, rendered, uploaded or audited', async () => {
    h.canView.allowed = false
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'Your classification has no access to the DMC section' })
    expect(periodLockState).not.toHaveBeenCalled()
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The failure caught: the Manhour layout requires view on 'manhour' and the DMC page also on 'manhour-dmc'; an admin restricted on the parent
  // but not on the child passed a child-only check and could still build / replace DMCs (#3175 R1-B1).
  it('an editor barred from the parent Manhour section (child DMC section open) is refused the same way', async () => {
    h.canView.parent = false
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'Your classification has no access to the DMC section' })
    expect(periodLockState).not.toHaveBeenCalled()
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('generateDmc — the over-12h supplement rides with payroll only', () => {
  it('payroll: refreshBeyondSupplement runs in generate mode and the outcome rides on the audit event', async () => {
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' } })
    expect(refreshBeyondSupplement).toHaveBeenCalledTimes(1)
    expect((refreshBeyondSupplement.mock.calls[0] as any)[2]).toMatchObject({
      mode: 'generate',
      groupLabel: 'G7',
      detachmentId: 'd1',
      periodCode: '2026-09B',
    })
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata.supplement).toMatchObject({ action: 'create' })
  })

  it('billing: refreshBeyondSupplement is never called and the audit event carries no supplement', async () => {
    const r = await generateDmc({ ...INPUT, periodType: 'billing' })
    expect(r.ok).toBe(true)
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata).not.toHaveProperty('supplement')
  })
})

describe('generateDmc — a soft warning when the supplement or the line items fail', () => {
  it('success: no warning key at all', async () => {
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' } })
  })

  it('payroll: a failed supplement refresh returns a warning; the audit metadata still carries the supplement outcome', async () => {
    refreshBeyondSupplement.mockResolvedValue({ action: 'create', supplementId: null, error: 'Upload failed: bucket down' })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({
      ok: true,
      data: { id: 'doc1' },
      warning: 'DMC saved, but the over-12h supplement could not be updated — regenerate to retry.',
    })
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata.supplement).toMatchObject({ error: 'Upload failed: bucket down' })
  })

  it('billing: a failed line-items insert returns a warning and keeps line_items_error on the audit event', async () => {
    h.liInsertError = { message: 'rls denied' }
    const r = await generateDmc({ ...INPUT, periodType: 'billing' })
    expect(r).toEqual({
      ok: true,
      data: { id: 'doc1' },
      warning: 'DMC saved, but its line items could not be saved — regenerate to retry.',
    })
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata.line_items_error).toBe('rls denied')
  })

  it('both failing name both', async () => {
    h.liInsertError = { message: 'rls denied' }
    refreshBeyondSupplement.mockResolvedValue({ action: 'create', supplementId: null, error: 'x' })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toMatchObject({
      ok: true,
      warning: 'DMC saved, but its line items could not be saved and the over-12h supplement could not be updated — regenerate to retry.',
    })
  })
})

describe('generateDmc — a notice when Generate replaces or voids a SIGNED over-12h supplement (#2793)', () => {
  it('replace of a signed supplement: the warning says the client must sign again (not just "generated")', async () => {
    refreshBeyondSupplement.mockResolvedValue({ action: 'replace', supplementId: 's2', error: null, replacedSigned: true })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' }, warning: "The earlier over-12h supplement was already signed. It was replaced by a new unsigned one, so the client needs to sign it again." })
  })

  it('void of a signed supplement: the warning says it was voided and needs no new signature', async () => {
    refreshBeyondSupplement.mockResolvedValue({ action: 'void', supplementId: 's1', error: null, replacedSigned: true })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' }, warning: "The earlier over-12h supplement was already signed. It was voided because no hours over 12 remain, so no new signature is needed." })
  })

  it('re-read failed (signature unknown): a hedged notice, not silence', async () => {
    refreshBeyondSupplement.mockResolvedValue({ action: 'replace', supplementId: 's2', error: null, signedUnknown: true })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' }, warning: "We could not confirm whether the earlier over-12h supplement was already signed. A new unsigned one replaced it: ask the client whether they signed the earlier one before sending the new one." })
  })

  it('an unsigned supplement replaced: no warning (no nagging on every generate)', async () => {
    refreshBeyondSupplement.mockResolvedValue({ action: 'replace', supplementId: 's2', error: null })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' } })
  })

  it('the notice is added to a save warning, not swapped for it', async () => {
    h.liInsertError = { message: 'rls denied' }
    refreshBeyondSupplement.mockResolvedValue({ action: 'replace', supplementId: 's2', error: null, replacedSigned: true })
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toMatchObject({ ok: true, warning: expect.stringContaining('its line items could not be saved') })
    expect((r as any).warning).toContain('needs to sign it again')
  })
})

describe('generateDmc — inverted period-lock gate (the period must be CLOSED)', () => {
  it('unknown (lookup failed) refuses with the "couldn\'t check" wording, not "not closed", before any render/upload', async () => {
    periodLockState.mockResolvedValue('unknown')
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: "Couldn't check the payroll period — try again." })
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('open refuses with the "not closed yet" wording', async () => {
    periodLockState.mockResolvedValue('open')
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'Period is not closed yet — cannot generate a DMC of record.' })
    expect(buildDmcProps).not.toHaveBeenCalled()
  })
})

describe('generateDmc — the client-sent dates must be the period code\'s own',() => {
  it('refuses dates of another period under this code before any render, upload or insert', async () => {
    h.period = { start_date: '2026-09-01', end_date: '2026-09-15' } // the code's real period is the 1st half
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: "These dates don't match this payroll period — refresh the page and try again." })
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })
})

describe('generateDmc — an incomplete DTR read', () => {
  it('refuses with the fixed text before any upload or insert (a partial read must not become a clean zero-hours DMC of record)', async () => {
    buildDmcProps.mockRejectedValue(new DmcSourceReadError())
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: "Couldn't read the DTR for this store — try again." })
    expect(upload).not.toHaveBeenCalled()
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })
})

describe('generateDmc — the one-step save keeps the batch the dates came from (#3314)', () => {
  // The failure caught: the save does not state the batch the dates were checked against, so the database cannot tell that the store moved to
  // another batch with identical dates during the upload (R3-B3), and the sheet is recorded under the wrong batch.
  it('saves through dmc_insert_generated_sheet with the batch the dates were checked against', async () => {
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: true, data: { id: 'doc1' } })
    expect(h.rpc).toHaveBeenCalledWith('dmc_insert_generated_sheet', expect.objectContaining({
      p_detachment_id: 'd1', p_client_id: 'c1', p_period_code: '2026-09B', p_period_type: 'payroll',
      p_period_start: '2026-09-16', p_period_end: '2026-09-30', p_batch_id: 'b1',
    }))
  })

  // The failure caught: a stale refusal (the store's batch, client or calendar changed during the upload) is shown as raw database text and the
  // uploaded PDF is left behind with no document.
  it('a stale refusal returns the fixed "generate again" text, drops the upload and records nothing', async () => {
    h.saveError = { code: 'EWD01', message: 'stale' }
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: "The store's payroll batch or calendar changed while the sheet was being made. Generate it again." })
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
    // the reference read asked dmc_documents.pdf_path about the very key that was uploaded and then removed
    const key = (upload.mock.calls[0] as unknown as [string])[0]
    expect(h.refFrom).toHaveBeenCalledWith('dmc_documents')
    expect(h.refEq).toHaveBeenCalledWith('pdf_path', key)
    expect(h.remove).toHaveBeenCalledWith([key])
  })

  // The failure caught (R5-B1): a refused save other than a stale one (a live sheet of the key already exists) leaves its uploaded PDF in storage with no document,
  // a path a later save could be offered after a void and a client transfer.
  it('a live-sheet refusal (23505) drops the upload too, with the same message as before', async () => {
    h.saveError = { code: '23505', message: 'duplicate key' }
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'A live DMC already exists for this detachment + period.' })
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The failure caught: a refused save (22023, or 23505 when two saves race) deletes the PDF a sheet another call already committed points at.
  it('a refused save keeps the upload when a sheet row already references that path', async () => {
    h.saveError = { code: '22023', message: 'path already referenced' }
    h.refRead = { data: { id: 'other-doc' }, error: null }
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r.ok).toBe(false)
    expect(h.remove).not.toHaveBeenCalled()
    expect(h.refFrom).toHaveBeenCalledWith('dmc_documents')
    expect(h.refEq).toHaveBeenCalledWith('pdf_path', (upload.mock.calls[0] as unknown as [string])[0])
  })

  // The failure caught: when the reference check itself fails, guessing "unreferenced" deletes a committed sheet's PDF.
  it('a refused save keeps the upload when the reference check fails', async () => {
    h.saveError = { code: '23505', message: 'duplicate key' }
    h.refRead = { data: null, error: { message: 'read failed' } }
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'A live DMC already exists for this detachment + period.' })
    expect(h.remove).not.toHaveBeenCalled()
  })

  // The failure caught: an error with no Postgres code (a dropped connection) may arrive after the save committed; dropping the upload then would delete the
  // PDF of a saved sheet.
  it('an error with no Postgres code keeps the upload', async () => {
    h.saveError = { code: '', message: 'TypeError: fetch failed' }
    const r = await generateDmc({ ...INPUT, periodType: 'payroll' })
    expect(r.ok).toBe(false)
    expect(h.remove).not.toHaveBeenCalled()
  })
})
