import { describe, it, expect, vi, beforeEach } from 'vitest'

// regenerateDmc is a 'use server' action; everything it imports is mocked so the
// early refusal, the render-before-void ordering and the payroll/billing supplement
// gating can be exercised without auth, storage or a database.
const h = vi.hoisted(() => ({
  state: { periodType: 'beyond_12h', liError: null as null | { message: string } },
  periodLockState: vi.fn(async (): Promise<string> => 'closed'),
  rpc: vi.fn(async () => ({ data: 'new-id', error: null })),
  buildDmcProps: vi.fn(),
  renderDmcBuffer: vi.fn(),
  upload: vi.fn(async (): Promise<{ error: null | { message: string } }> => ({ error: null })),
  remove: vi.fn(async () => ({ error: null })),
  // the service-role dmc_claim_upload_discard call the upload cleanup makes before removing: true = the path is claimed, the file may go
  claim: { data: true as null | boolean, error: null as null | { message: string } },
  claimRpc: vi.fn(),
  refreshBeyondSupplement: vi.fn(),
  logAuditEvent: vi.fn(async () => {}),
  update: vi.fn(),
  canView: { allowed: true, parent: true },
}))
const { state, periodLockState, rpc, buildDmcProps, renderDmcBuffer, upload, remove, refreshBeyondSupplement, logAuditEvent, update } = h

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'a@b.c' } } }) },
    rpc: h.rpc,
    from: () => {
      const q: any = {
        select: () => q,
        eq: () => q,
        insert: async () => ({ error: h.state.liError }),
        update: (patch: unknown) => {
          h.update(patch)
          return { eq: async () => ({ error: null }) }
        },
        maybeSingle: async () => ({
          data: {
            detachment_id: 'd1', client_id: 'c1', period_code: '2026-09B', period_type: h.state.periodType,
            period_start: '2026-09-16', period_end: '2026-09-30',
            prepared_by_name: 'P', reviewed_by_name: 'R', group_label: '22', clients: { name: 'C' },
          },
        }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ upload: h.upload, remove: h.remove }) },
    rpc: (fn: string, args: unknown) => {
      h.claimRpc(fn, args)
      return Promise.resolve(h.claim)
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

import { regenerateDmc } from '@/app/dashboard/admin/manhour/dmc/actions'

const PROPS = {
  title: 'T', branchName: 'B', periodStartLabel: 'S', periodEndLabel: 'E', storeGroup: 'G7',
}

beforeEach(() => {
  vi.clearAllMocks()
  state.periodType = 'beyond_12h'
  state.liError = null
  h.claim = { data: true, error: null }
  h.canView.allowed = true
  h.canView.parent = true
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
  rpc.mockResolvedValue({ data: 'new-id', error: null })
  buildDmcProps.mockResolvedValue({ props: PROPS, aggregate: { guards: [], beyond: [] } })
  renderDmcBuffer.mockResolvedValue(Buffer.from('pdf'))
  refreshBeyondSupplement.mockResolvedValue({ action: 'replaced', supplementId: 's1', error: null })
})

describe('regenerateDmc — the section view right', () => {
  // The failure caught: an admin with the edit right but barred from reading the section passes the edit gate, then the narrowed
  // dmc_documents SELECT policy hides the document the action reads back (#3175): refuse up front, before any lock check, render or RPC.
  it('an editor barred from viewing the DMC section is refused before any lock check, render, upload or RPC', async () => {
    state.periodType = 'payroll'
    h.canView.allowed = false
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: 'Your classification has no access to the DMC section' })
    expect(periodLockState).not.toHaveBeenCalled()
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  // The failure caught: the Manhour layout requires view on 'manhour' and the DMC page also on 'manhour-dmc'; an admin restricted on the parent
  // but not on the child passed a child-only check and could still build / replace DMCs (#3175 R1-B1).
  it('an editor barred from the parent Manhour section (child DMC section open) is refused the same way', async () => {
    state.periodType = 'payroll'
    h.canView.parent = false
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: 'Your classification has no access to the DMC section' })
    expect(periodLockState).not.toHaveBeenCalled()
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('regenerateDmc — a supplement is regenerated with its payroll DMC, never on its own', () => {
  it('refuses a beyond_12h document before any period-lock check, RPC, render or upload', async () => {
    const r = await regenerateDmc({ documentId: 'sup1', reason: 'why' })
    expect(r).toEqual({
      ok: false,
      error: 'An over-12-hours supplement is regenerated with its payroll DMC, not on its own.',
    })
    expect(periodLockState).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })
})

describe('regenerateDmc — render and upload come BEFORE the document is voided', () => {
  it('a failed upload returns an error and the dmc_regenerate RPC is never called', async () => {
    state.periodType = 'payroll'
    upload.mockResolvedValue({ error: { message: 'bucket down' } })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: 'Upload failed: bucket down' })
    expect(rpc).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })

  it('runs build -> render -> upload -> rpc in that order', async () => {
    state.periodType = 'payroll'
    const order: string[] = []
    buildDmcProps.mockImplementation(async () => { order.push('build'); return { props: PROPS, aggregate: { guards: [], beyond: [] } } })
    renderDmcBuffer.mockImplementation(async () => { order.push('render'); return Buffer.from('pdf') })
    upload.mockImplementation(async () => { order.push('upload'); return { error: null } })
    rpc.mockImplementation(async () => { order.push('rpc'); return { data: 'new-id', error: null } })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: true, data: { id: 'new-id' } })
    expect(order).toEqual(['build', 'render', 'upload', 'rpc'])
  })

  // The failure caught: the stamp used to be a second statement after dmc_regenerate had already voided the live
  // document, so a failed stamp left the period with no live document that has a PDF.
  it('hands the new PDF path, names, frozen chart and label to the RPC and issues no follow-up dmc_documents UPDATE', async () => {
    state.periodType = 'payroll'
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: true, data: { id: 'new-id' } })
    expect(rpc).toHaveBeenCalledTimes(1)
    const [name, args] = rpc.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(name).toBe('dmc_regenerate')
    expect(args).toMatchObject({
      p_detachment_id: 'd1',
      p_period_code: '2026-09B',
      p_period_type: 'payroll',
      p_prepared_by_name: 'P',
      p_reviewed_by_name: 'R',
      p_group_label: 'G7',
      p_render_props: {},
      // the document this Regenerate read: a delayed one must not void a newer corrected DMC (R1-B1)
      p_expected_live_id: 'doc1',
    })
    // the path handed to the RPC is exactly the object just uploaded
    expect(args.p_pdf_path).toMatch(/^d1\/2026-09B\/payroll\/unsigned-\d+\.pdf$/)
    expect((upload.mock.calls[0] as unknown as [string])[0]).toBe(args.p_pdf_path)
    expect(update).not.toHaveBeenCalled()
  })

  it('a stale refusal (EWD01) tells the admin a newer version exists, with no SQL text, and touches nothing else', async () => {
    state.periodType = 'payroll'
    rpc.mockResolvedValue({ data: null, error: { code: 'EWD01', message: 'stale' } } as never)
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: expect.stringContaining('replaced by a newer version') })
    expect(update).not.toHaveBeenCalled()
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })

  // The failure caught: a stale refusal proves the RPC wrote nothing, yet the PDF uploaded just before it stayed in
  // the bucket as an orphan on every stale Regenerate.
  it('a stale refusal (EWD01) removes the PDF it just uploaded, and still returns the same message when the removal fails', async () => {
    state.periodType = 'payroll'
    rpc.mockResolvedValue({ data: null, error: { code: 'EWD01', message: 'stale' } } as never)
    remove.mockResolvedValue({ error: { message: 'storage down' } } as never)
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: expect.stringContaining('replaced by a newer version') })
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([(upload.mock.calls[0] as unknown as [string])[0]])
    // the claim named that same uploaded key
    expect(h.claimRpc).toHaveBeenCalledWith('dmc_claim_upload_discard', { p_path: (upload.mock.calls[0] as unknown as [string])[0] })
  })

  // The failure caught: a stale refusal deletes the PDF when another call already committed a sheet row pointing at the same path
  // (the database claim answers false then, and only a true answer may remove the file).
  it('a stale refusal keeps the upload when the claim answers false (a sheet row references that path)', async () => {
    state.periodType = 'payroll'
    rpc.mockResolvedValue({ data: null, error: { code: 'EWD01', message: 'stale' } } as never)
    h.claim = { data: false, error: null }
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: expect.stringContaining('replaced by a newer version') })
    expect(h.claimRpc).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
  })

  // The failure caught: when the claim itself fails, guessing "unreferenced" deletes a committed sheet's PDF.
  it('a stale refusal keeps the upload when the claim call fails', async () => {
    state.periodType = 'payroll'
    rpc.mockResolvedValue({ data: null, error: { code: 'EWD01', message: 'stale' } } as never)
    h.claim = { data: null, error: { message: 'rpc failed' } }
    await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(h.claimRpc).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
  })

  it('a rejected RPC returns its error, writes nothing else and does not touch the supplement', async () => {
    state.periodType = 'payroll'
    rpc.mockResolvedValue({ data: null, error: { message: 'invalid input' } } as never)
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: 'invalid input' })
    // an error that is not EWD01 may still have committed: the uploaded PDF must stay
    expect(remove).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })
})

describe('regenerateDmc — the over-12h supplement rides with payroll only', () => {
  it('payroll: refreshBeyondSupplement runs in regenerate mode with the payroll reason and the new label', async () => {
    state.periodType = 'payroll'
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'fixed DTR' })
    expect(r.ok).toBe(true)
    expect(refreshBeyondSupplement).toHaveBeenCalledTimes(1)
    expect((refreshBeyondSupplement.mock.calls[0] as any)[2]).toMatchObject({
      mode: 'regenerate',
      reason: 'Replaced with payroll regenerate: fixed DTR',
      groupLabel: 'G7',
      detachmentId: 'd1',
      periodCode: '2026-09B',
    })
  })

  it('billing: refreshBeyondSupplement is never called', async () => {
    state.periodType = 'billing'
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'fixed DTR' })
    expect(r.ok).toBe(true)
    expect(refreshBeyondSupplement).not.toHaveBeenCalled()
  })
})

describe('regenerateDmc — a soft warning when the supplement or the line items fail', () => {
  it('success: no warning key at all', async () => {
    state.periodType = 'payroll'
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: true, data: { id: 'new-id' } })
  })

  it('a failed supplement refresh still saves the DMC but returns a plain-English warning; audit metadata is unchanged', async () => {
    state.periodType = 'payroll'
    refreshBeyondSupplement.mockResolvedValue({ action: 'create', supplementId: null, error: 'Upload failed: bucket down' })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({
      ok: true,
      data: { id: 'new-id' },
      warning: 'DMC saved, but the over-12h supplement could not be updated — regenerate to retry.',
    })
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata.supplement).toMatchObject({ error: 'Upload failed: bucket down' })
  })

  it('a failed line-items insert returns a warning and keeps line_items_error on the audit event', async () => {
    state.periodType = 'payroll'
    state.liError = { message: 'rls denied' }
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({
      ok: true,
      data: { id: 'new-id' },
      warning: 'DMC saved, but its line items could not be saved — regenerate to retry.',
    })
    expect((logAuditEvent.mock.calls[0] as any)[0].metadata.line_items_error).toBe('rls denied')
  })

  it('both failing name both', async () => {
    state.periodType = 'payroll'
    state.liError = { message: 'rls denied' }
    refreshBeyondSupplement.mockResolvedValue({ action: 'create', supplementId: null, error: 'x' })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toMatchObject({
      ok: true,
      warning: 'DMC saved, but its line items could not be saved and the over-12h supplement could not be updated — regenerate to retry.',
    })
  })

  it('replace of a signed supplement: the same notice as Generate (the sibling path)', async () => {
    state.periodType = 'payroll'
    refreshBeyondSupplement.mockResolvedValue({ action: 'replace', supplementId: 's2', error: null, replacedSigned: true })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: true, data: { id: 'new-id' }, warning: "The earlier over-12h supplement was already signed. It was replaced by a new unsigned one, so the client needs to sign it again." })
  })

  it('re-read failed (signature unknown): the same hedged notice as Generate', async () => {
    state.periodType = 'payroll'
    refreshBeyondSupplement.mockResolvedValue({ action: 'void', supplementId: 's1', error: null, signedUnknown: true })
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: true, data: { id: 'new-id' }, warning: "We could not confirm whether the earlier over-12h supplement was already signed. It was voided because no hours over 12 remain: ask the client whether they had signed it." })
  })

  it('billing: no supplement, so only a line-items failure can warn', async () => {
    state.periodType = 'billing'
    const ok = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(ok).toEqual({ ok: true, data: { id: 'new-id' } })
  })
})

describe('regenerateDmc — inverted period-lock gate (the period must be CLOSED)', () => {
  it('unknown (lookup failed) refuses with the "couldn\'t check" wording, not "not closed", before any render/RPC', async () => {
    state.periodType = 'payroll'
    periodLockState.mockResolvedValue('unknown')
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: "Couldn't check the payroll period — try again." })
    expect(buildDmcProps).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('open refuses with the "not closed" wording', async () => {
    state.periodType = 'payroll'
    periodLockState.mockResolvedValue('open')
    const r = await regenerateDmc({ documentId: 'doc1', reason: 'why' })
    expect(r).toEqual({ ok: false, error: 'Period is not closed.' })
    expect(rpc).not.toHaveBeenCalled()
  })
})
