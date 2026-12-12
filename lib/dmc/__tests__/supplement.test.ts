import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/dmc/render', () => ({
  renderBeyondTwelveBuffer: vi.fn(async () => Buffer.from('pdf')),
}))

import { planSupplement, refreshBeyondSupplement } from '../supplement'
import { renderBeyondTwelveBuffer } from '@/lib/dmc/render'

describe('planSupplement — the over-12h sheet follows the payroll chart (extra E12)', () => {
  it('no old sheet, no cases → nothing', () => expect(planSupplement(null, 0)).toBe('none'))
  it('no old sheet, cases now → create', () => expect(planSupplement(null, 2)).toBe('create'))
  it('old sheet, cases now → replace (void + insert in one RPC)', () => expect(planSupplement('s1', 2)).toBe('replace'))
  it('old sheet, no cases any more → void only', () => expect(planSupplement('s1', 0)).toBe('void'))
})

// A chain-fake supabase client that records the order of side effects in `log`. The table is only READ here:
// every write (void, replace, create) is the dmc_refresh_beyond_supplement RPC, whose atomic stale checks the
// pgTAP file supabase/tests/dmc_refresh_beyond_supplement.test.sql proves.
function fakes(opts: {
  liveId?: string | null
  liveCreatedAt?: string
  liveSignedAt?: string | null
  /** signed_at seen when the superseded row is re-read after the RPC (a client signed during the render + upload). */
  afterSignedAt?: string | null
  afterReadErr?: boolean | 'throw' | 'noRow'
  liveErr?: string
  rpcResult?: { data: unknown; error: { message: string } | null }
  uploadErr?: string
} = {}) {
  const log: string[] = []
  const rpcCalls: Array<[string, any]> = []

  const sb = {
    rpc: vi.fn(async (name: string, params: any) => {
      log.push('rpc')
      rpcCalls.push([name, params])
      return opts.rpcResult ?? { data: 'new-sup', error: null }
    }),
    from: vi.fn((table: string) => {
      expect(table).toBe('dmc_documents')
      let byId = false
      const q: any = {
        select: () => q,
        eq: (col: string) => { if (col === 'id') byId = true; return q },
        is: () => q,
        maybeSingle: async () => {
          if (byId) {
            if (opts.afterReadErr === 'throw') throw new Error('network down')
            if (opts.afterReadErr === 'noRow') return { data: null, error: null }
            if (opts.afterReadErr) return { data: null, error: { message: 'timeout' } }
            return { data: { signed_at: opts.afterSignedAt ?? null }, error: null }
          }
          log.push('select-live')
          return opts.liveErr
            ? { data: null, error: { message: opts.liveErr } }
            : { data: opts.liveId ? { id: opts.liveId, created_at: opts.liveCreatedAt ?? '2026-10-01T00:00:00+00:00', signed_at: opts.liveSignedAt ?? null } : null, error: null }
        },
      }
      return q
    }),
  }
  const upload = vi.fn(async (_path?: string) => {
    log.push('upload')
    return { error: opts.uploadErr ? { message: opts.uploadErr } : null }
  })
  const admin = { storage: { from: vi.fn(() => ({ upload })) } }
  return { sb, admin, log, rpcCalls, upload }
}

const baseArgs = {
  payrollId: 'pay1',
  detachmentId: 'd1', clientId: 'c1', periodCode: '2026-09B',
  periodStart: '2026-09-16', periodEnd: '2026-09-30',
  title: 'T', branchName: 'B', periodStartLabel: 'Sep 16, 2026', periodEndLabel: 'Sep 30, 2026',
  beyond: [{ guardName: 'G' }] as any,
  preparedBy: 'Prep', reviewedBy: 'Rev' as string | null, groupLabel: '22 (Iloilo)',
  reason: 'Replaced with payroll regenerate: fix', actorId: 'u1',
  payrollCreatedAt: '2026-10-02T00:00:00+00:00',
}

describe('refreshBeyondSupplement (extra E12)', () => {
  beforeEach(() => { vi.mocked(renderBeyondTwelveBuffer).mockClear() })

  it('replace: uploads the PDF BEFORE the RPC, which gets the payroll row, the expected live id and the new row fields', async () => {
    const f = fakes({ liveId: 'old-sup' })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(f.log).toEqual(['select-live', 'upload', 'rpc'])
    expect(f.rpcCalls[0][0]).toBe('dmc_refresh_beyond_supplement')
    expect(f.rpcCalls[0][1]).toMatchObject({
      p_payroll_id: 'pay1', p_expected_live_id: 'old-sup', p_action: 'replace',
      p_reason: baseArgs.reason, p_actor: 'u1',
      p_prepared_by_name: 'Prep', p_reviewed_by_name: 'Rev', p_group_label: '22 (Iloilo)',
    })
    // the RPC refuses any path but <detachment>/<period>/beyond_12h/unsigned-<ms>-<uuid>.pdf, and it must be the file that was uploaded
    expect(f.rpcCalls[0][1].p_pdf_path).toMatch(/^d1\/2026-09B\/beyond_12h\/unsigned-\d+-[0-9a-f-]{36}\.pdf$/)
    expect(f.upload.mock.calls[0][0]).toBe(f.rpcCalls[0][1].p_pdf_path)
    expect(r).toEqual({ action: 'replace', supplementId: 'new-sup', error: null })
  })

  it('replace: an RPC error (including EWD01 stale: a newer supplement or a voided payroll sheet) is returned, not thrown', async () => {
    const f = fakes({ liveId: 'old-sup', rpcResult: { data: null, error: { message: 'stale' } } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(r).toEqual({ action: 'replace', supplementId: 'old-sup', error: 'stale' })
  })

  it('replace: an upload failure leaves the old sheet live (no RPC)', async () => {
    const f = fakes({ liveId: 'old-sup', uploadErr: 'disk full' })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(f.rpcCalls).toHaveLength(0)
    expect(r.error).toBe('Upload failed: disk full')
  })

  it('void: no cases any more → one void RPC with the live id (no render, no upload, no PDF path)', async () => {
    const f = fakes({ liveId: 'old-sup', rpcResult: { data: 'old-sup', error: null } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })
    expect(f.log).toEqual(['select-live', 'rpc'])
    expect(f.rpcCalls[0][1]).toMatchObject({
      p_payroll_id: 'pay1', p_expected_live_id: 'old-sup', p_action: 'void', p_pdf_path: null, p_reason: baseArgs.reason,
    })
    expect(renderBeyondTwelveBuffer).not.toHaveBeenCalled()
    expect(r).toEqual({ action: 'void', supplementId: 'old-sup', error: null })
  })

  it('void: a stale RPC error is returned and the supplement id is the one we meant to void', async () => {
    const f = fakes({ liveId: 'old-sup', rpcResult: { data: null, error: { message: 'stale' } } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })
    expect(r).toEqual({ action: 'void', supplementId: 'old-sup', error: 'stale' })
  })

  // The admin's page must be able to say "the client has to sign again": only a SUCCESSFUL replace/void of a row that was signed counts.
  it('replace of a SIGNED live supplement reports replacedSigned; an unsigned one does not', async () => {
    const signed = fakes({ liveId: 'old-sup', liveSignedAt: '2026-09-30T02:00:00+00:00' })
    expect(await refreshBeyondSupplement(signed.sb, signed.admin, { ...baseArgs, mode: 'regenerate' }))
      .toEqual({ action: 'replace', supplementId: 'new-sup', error: null, replacedSigned: true })
    const unsigned = fakes({ liveId: 'old-sup' })
    const r = await refreshBeyondSupplement(unsigned.sb, unsigned.admin, { ...baseArgs, mode: 'regenerate' })
    expect(r.replacedSigned ?? false).toBe(false)
  })

  it('void of a SIGNED live supplement reports replacedSigned', async () => {
    const f = fakes({ liveId: 'old-sup', liveSignedAt: '2026-09-30T02:00:00+00:00', rpcResult: { data: 'old-sup', error: null } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })
    expect(r).toEqual({ action: 'void', supplementId: 'old-sup', error: null, replacedSigned: true })
  })

  // Signing sets signed_at on the SAME row id, and the RPC only compares the id under its lock, so a client who signs
  // while the replacement PDF renders and uploads is voided silently unless the row is read again after the RPC.
  it('read unsigned, signed before the RPC locked it: the post-RPC re-read still reports replacedSigned', async () => {
    const replace = fakes({ liveId: 'old-sup', afterSignedAt: '2026-09-30T02:00:00+00:00' })
    expect(await refreshBeyondSupplement(replace.sb, replace.admin, { ...baseArgs, mode: 'regenerate' }))
      .toEqual({ action: 'replace', supplementId: 'new-sup', error: null, replacedSigned: true })
    const voided = fakes({ liveId: 'old-sup', afterSignedAt: '2026-09-30T02:00:00+00:00', rpcResult: { data: 'old-sup', error: null } })
    expect((await refreshBeyondSupplement(voided.sb, voided.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })).replacedSigned).toBe(true)
  })

  // A replace/void that went through while the final signed_at read failed: unsigned must not be assumed.
  it('a failed, throwing or row-less post-RPC re-read reports signedUnknown, not an unsigned replace', async () => {
    for (const afterReadErr of [true, 'throw', 'noRow'] as const) {
      const replace = fakes({ liveId: 'old-sup', afterReadErr })
      expect(await refreshBeyondSupplement(replace.sb, replace.admin, { ...baseArgs, mode: 'regenerate' }))
        .toEqual({ action: 'replace', supplementId: 'new-sup', error: null, signedUnknown: true })
      const voided = fakes({ liveId: 'old-sup', afterReadErr, rpcResult: { data: 'old-sup', error: null } })
      expect((await refreshBeyondSupplement(voided.sb, voided.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })).signedUnknown).toBe(true)
    }
  })

  it('a signed supplement whose RPC failed (stale) was NOT replaced, so no replacedSigned', async () => {
    const f = fakes({ liveId: 'old-sup', liveSignedAt: '2026-09-30T02:00:00+00:00', rpcResult: { data: null, error: { message: 'stale' } } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(r.error).toBe('stale')
    expect(r.replacedSigned ?? false).toBe(false)
  })

  it('none: no live sheet and no cases → nothing happens', async () => {
    const f = fakes({ liveId: null })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, beyond: [], mode: 'regenerate' })
    expect(f.log).toEqual(['select-live'])
    expect(r).toEqual({ action: 'none', supplementId: null, error: null })
  })

  it('create (generate mode): looks for a live sheet first, uploads, then ONE create RPC expecting no live sheet', async () => {
    const f = fakes({ rpcResult: { data: 'ins-sup', error: null } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'generate' })
    expect(f.log).toEqual(['select-live', 'upload', 'rpc'])
    expect(f.rpcCalls[0][1]).toMatchObject({
      p_payroll_id: 'pay1', p_expected_live_id: null, p_action: 'create',
      p_actor: 'u1', p_prepared_by_name: 'Prep', p_reviewed_by_name: 'Rev', p_group_label: '22 (Iloilo)',
    })
    expect(f.rpcCalls[0][1].p_pdf_path).toMatch(/^d1\/2026-09B\/beyond_12h\/unsigned-\d+-[0-9a-f-]{36}\.pdf$/)
    expect(r).toEqual({ action: 'create', supplementId: 'ins-sup', error: null })
  })

  // generateDmc passes reason: '' and has already inserted the new payroll row, so a live
  // supplement found here is an orphan of a voided payroll sheet: generate rebuilds it (#2541).
  it('generate mode + live supplement + cases → replaces it via the RPC with a real reason', async () => {
    const f = fakes({ liveId: 'orphan-sup' })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, reason: '', mode: 'generate' })
    expect(f.log).toEqual(['select-live', 'upload', 'rpc'])
    expect(f.rpcCalls[0][1]).toMatchObject({ p_action: 'replace', p_expected_live_id: 'orphan-sup', p_actor: 'u1' })
    expect(f.rpcCalls[0][1].p_reason).toMatch(/\S/)
    expect(r).toEqual({ action: 'replace', supplementId: 'new-sup', error: null })
  })

  it('generate mode + live supplement + no cases any more → voids it with a real reason', async () => {
    const f = fakes({ liveId: 'orphan-sup', rpcResult: { data: 'orphan-sup', error: null } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, reason: '', beyond: [], mode: 'generate' })
    expect(f.log).toEqual(['select-live', 'rpc'])
    expect(f.rpcCalls[0][1]).toMatchObject({ p_action: 'void', p_expected_live_id: 'orphan-sup' })
    // Its own reason: no successor exists, so it must not read "Replaced".
    expect(f.rpcCalls[0][1].p_reason).toMatch(/^Voided on generate/)
    expect(renderBeyondTwelveBuffer).not.toHaveBeenCalled()
    expect(r).toEqual({ action: 'void', supplementId: 'orphan-sup', error: null })
  })

  // A Regenerate that finished after this generate inserted its payroll row built this supplement
  // from corrected hours; this generate's older case list must not void or replace it.
  it('generate mode: a supplement newer than the just-inserted payroll row is left alone', async () => {
    for (const beyond of [[], baseArgs.beyond]) {
      const f = fakes({ liveId: 'newer-sup', liveCreatedAt: '2026-10-03T00:00:00+00:00' })
      const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, reason: '', beyond, mode: 'generate' })
      expect(f.log).toEqual(['select-live'])
      expect(r).toEqual({ action: 'none', supplementId: null, error: null })
    }
  })

  it('create: an RPC error (a stale payroll sheet, a duplicate) is returned (the gap generateDmc used to ignore)', async () => {
    const f = fakes({ rpcResult: { data: null, error: { message: 'stale' } } })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'generate' })
    expect(r).toEqual({ action: 'create', supplementId: null, error: 'stale' })
  })

  it('a failed live-supplement lookup is reported and nothing is touched', async () => {
    const f = fakes({ liveErr: 'nope' })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(f.log).toEqual(['select-live'])
    expect(r.error).toBe('Supplement lookup failed: nope')
  })

  it('never throws: a render failure comes back as { error }', async () => {
    vi.mocked(renderBeyondTwelveBuffer).mockRejectedValueOnce(new Error('pdf exploded'))
    const f = fakes({ liveId: 'old-sup' })
    const r = await refreshBeyondSupplement(f.sb, f.admin, { ...baseArgs, mode: 'regenerate' })
    expect(r.error).toBe('pdf exploded')
    expect(f.rpcCalls).toHaveLength(0)
  })
})
