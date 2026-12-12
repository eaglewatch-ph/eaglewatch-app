import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const recorded: unknown[] = []
const fromCalls: string[] = []

vi.mock('@/lib/reports/filing-gates', () => ({
  gateDarAdmin: vi.fn(async () => (s.gate ?? { ok: true })),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (s.notAdmin) throw new Error('Forbidden: admin role required') }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => (s.sectionEdit ?? { ok: true, access: {} })) }))
vi.mock('@/lib/dar/submit-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dar/submit-core')>()
  return {
    ...actual,
    performDarSubmit: vi.fn(async () => (s.submitResult ?? {
      ok: true,
      rows: [
        { id: 'e1', post_id: 'p1', shift: 'DS', updated_at: 't1' },
      ],
      signedAt: 't1', isLate: false, minutesLate: 0,
    })),
    resolveEmployeeId: vi.fn(async () => 'emp-1'),
  }
})
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingBestEffort: vi.fn(async (input: unknown) => { recorded.push(input) }),
  darRef: (d: string, w: string) => `dar:${d}:${w}`,
}))
vi.mock('@/lib/notifications/facts-lookup', () => ({ lookupEmployeeName: vi.fn(), lookupDetachmentName: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: vi.fn() }))
vi.mock('@/lib/notifications/coverage-snapshot', () => ({ coverageSnapshot: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: { dar: { amend: 'dar.amend', create: 'dar.create' } } }))
vi.mock('@/lib/dar/pht-time', () => ({ endsBeforeStart: () => false, exceedsStorableHours: () => false, canonicalIsoTimestamp: (v: string) => v, normalizeShiftTimesForSave: (i: string, o: string) => ({ timeIn: i, timeOut: o }) }))
vi.mock('@/lib/dar/schedule-plan', () => ({ loadSchedulePlan: vi.fn(async () => ({})), isFromSchedule: () => false }))
vi.mock('@/lib/dar/db-error', () => ({
  darWriteErrorMessage: (e: { message: string }) => e.message,
  withDeadlockRetry: async (run: () => Promise<unknown>) => run(),
}))
vi.mock('@/lib/dar/duplicate-guard', () => ({
  existingClaimMessage: vi.fn(), isDarClaimRefusal: () => false, loadClaimHolders: vi.fn(), loadExistingGuardClaims: vi.fn(async () => []), loadGuardNames: vi.fn(), loadPayrollClaimingCodes: vi.fn(async () => []),
}))
vi.mock('@/lib/dar/status-codes', () => ({ claimsPayrollRow: () => false }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      fromCalls.push(table)
      // The handover read-back (`.select('shift, notes').eq().eq()`, no
      // terminal .single()) resolves to a plain array result.
      if (table === 'dar_handover_notes') {
        return {
          select: () => ({
            eq: () => ({
              eq: async () => {
                if (s.handoverReadThrows) throw new Error('handover read transport error')
                return { data: (s.handoverRows as unknown[]) ?? [], error: (s.handoverErr as { message: string } | null) ?? null }
              },
            }),
          }),
        }
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: (s.rows as Record<string, unknown>)?.[table] ?? null }),
            single: async () => ({ data: (s.rows as Record<string, unknown>)?.[table] ?? null }),
          }),
        }),
        // amendDAR's real UPDATE: .update(patch).eq('id').eq('updated_at').select('id').single()
        update: (patch: Record<string, unknown>) => {
          s.patch = patch
          return {
            eq: () => ({
              eq: () => ({
                select: () => ({ single: async () => ({ data: s.updated ?? null, error: s.updateErr ?? null }) }),
              }),
            }),
          }
        },
      }
    },
  }),
}))

beforeEach(() => { for (const k of Object.keys(s)) delete s[k]; recorded.length = 0; fromCalls.length = 0 })

import { submitDAR, amendDAR } from '../actions'

describe('submitDAR — gate + recorder wiring', () => {
  const input = {
    detachmentId: 'd1', workDate: '2026-09-28',
    rows: [{ post_id: 'p1', shift: 'DS' as const, notes: 'walang tao', unmanned_reason: 'sick', guard_id: null }],
    handover: [{ shift: 'DS' as const, notes: 'handover text' }],
  }

  it('denies exactly as gateDarAdmin says', async () => {
    s.gate = { ok: false, error: 'Read-only access for your classification' }
    expect(await submitDAR(input as never)).toEqual({ error: 'Read-only access for your classification' })
    expect(recorded).toHaveLength(0)
  })

  it('records entry + handover saved text against dar:<det>:<date>', async () => {
    await submitDAR(input as never, { token: 'tok-1', decisions: [{ checkId: 'c1', finalText: 'walang tao' }] })
    expect(recorded).toEqual([{
      kind: 'dar', surface: 'dar-admin', actor: 'u1', token: 'tok-1',
      target: { reportRef: 'dar:d1:2026-09-28' },
      saved: {
        'entry_notes:p1:DS': 'walang tao',
        'unmanned_reason:p1:DS': 'sick',
        'handover_notes:DS': 'handover text',
      },
      decisions: [{ checkId: 'c1', finalText: 'walang tao' }],
    }])
  })

  // FAILS IF a report that was filed but whose handover notes did not save reaches the admin form as an error (they would resubmit a filed report) or as a plain success (the lost notes are never re-entered).
  it('passes handoverFailed through: the report is ok, the form is told the notes did not save', async () => {
    s.submitResult = { ok: true, rows: [], signedAt: 't1', isLate: false, minutesLate: 0, handoverFailed: true }
    expect(await submitDAR(input as never)).toEqual({ ok: true, handoverFailed: true })
  })

  it('without grammar: no recorder call and no handover read-back', async () => {
    const blank = { ...input, handover: [{ shift: 'DS' as const, notes: '' }] }
    expect(await submitDAR(blank as never)).toEqual({ ok: true })
    expect(recorded).toHaveLength(0)
    expect(fromCalls).not.toContain('dar_handover_notes')
  })

  it('records the WRITTEN (normalised) values: trimmed handover, unmanned_reason nulled for a manned row', async () => {
    const manned = {
      ...input,
      rows: [{ post_id: 'p1', shift: 'DS' as const, notes: 'ok', unmanned_reason: 'stale reason', guard_id: 'g1' }],
      handover: [{ shift: 'DS' as const, notes: '  padded handover  ' }],
    }
    await submitDAR(manned as never, { token: 'tok-n', decisions: [] })
    expect(recorded).toEqual([expect.objectContaining({
      saved: {
        'entry_notes:p1:DS': 'ok',
        'unmanned_reason:p1:DS': null,
        'handover_notes:DS': 'padded handover',
      },
    })])
  })

  it('records only rows the write actually returned (a row absent from the write result is not saved)', async () => {
    const two = {
      ...input,
      rows: [
        { post_id: 'p1', shift: 'DS' as const, notes: 'written', unmanned_reason: null, guard_id: 'g1' },
        { post_id: 'p2', shift: 'DS' as const, notes: 'not written', unmanned_reason: null, guard_id: 'g2' },
      ],
      handover: [],
    }
    await submitDAR(two as never, { token: 'tok-w', decisions: [] })
    const saved = (recorded[0] as { saved: Record<string, unknown> }).saved
    expect(Object.keys(saved)).toEqual(['entry_notes:p1:DS', 'unmanned_reason:p1:DS'])
  })

  it('does not record when performDarSubmit fails', async () => {
    s.submitResult = { ok: false, error: 'db down' }
    const res = await submitDAR(input as never, { token: 'tok-1', decisions: [] })
    expect(res).toEqual({ error: 'db down' })
    expect(recorded).toHaveLength(0)
  })

  it('P2-5: a blank handover entry records the STORED (old) note, not null — the write skips a blank entry entirely', async () => {
    const inputWithBlankHandover = { ...input, handover: [{ shift: 'DS' as const, notes: '' }] }
    s.handoverRows = [{ shift: 'DS', notes: "yesterday's note, never cleared" }]
    await submitDAR(inputWithBlankHandover as never, { token: 'tok-blank', decisions: [] })
    expect(recorded).toEqual([expect.objectContaining({
      saved: expect.objectContaining({ 'handover_notes:DS': "yesterday's note, never cleared" }),
    })])
  })

  it('Codex P2 finding 3: skips the recorder (without failing the save) when the handover read-back errors', async () => {
    const inputWithBlankHandover = { ...input, handover: [{ shift: 'DS' as const, notes: '' }] }
    s.handoverErr = { message: 'read failed' }
    const res = await submitDAR(inputWithBlankHandover as never, { token: 'tok-err', decisions: [] })
    expect(res).toEqual({ ok: true })
    expect(recorded).toHaveLength(0)
  })

  it('Codex P2 finding 3: skips the recorder (without failing the save) when the handover read-back throws', async () => {
    const inputWithBlankHandover = { ...input, handover: [{ shift: 'DS' as const, notes: '' }] }
    s.handoverReadThrows = true
    const res = await submitDAR(inputWithBlankHandover as never, { token: 'tok-throw', decisions: [] })
    expect(res).toEqual({ ok: true })
    expect(recorded).toHaveLength(0)
  })
})

describe('amendDAR — recorder wiring', () => {
  const row = { id: 'e1', detachment_id: 'd1', work_date: '2026-09-28', post_id: 'p1', shift: 'NS', guard_id: 'g1', status_code: 'P', time_in: null, time_out: null, updated_at: 't0', draft_or_submitted: 'submitted' }

  it('records only when the amended field is notes or unmanned_reason', async () => {
    s.rows = { dar_entries: row }
    s.updated = { id: 'e1' }
    await amendDAR(
      { darEntryId: 'e1', field: 'notes', newValue: 'corrected note', reason: 'typo', expectedUpdatedAt: 't0' },
      { token: 'tok-2', decisions: [{ checkId: 'c2', finalText: 'corrected note' }] },
    )
    expect(recorded).toEqual([{
      kind: 'dar', surface: 'dar-admin', actor: 'u1', token: 'tok-2',
      target: { reportRef: 'dar:d1:2026-09-28' },
      saved: { 'entry_notes:p1:NS': 'corrected note' },
      decisions: [{ checkId: 'c2', finalText: 'corrected note' }],
    }])
  })

  it('records the value the UPDATE wrote (the patch), not the client decision text', async () => {
    s.rows = { dar_entries: row }
    s.updated = { id: 'e1' }
    await amendDAR(
      { darEntryId: 'e1', field: 'unmanned_reason', newValue: 'written reason', reason: 'typo', expectedUpdatedAt: 't0' },
      { token: 'tok-p', decisions: [{ checkId: 'c9', finalText: 'something the client claims' }] },
    )
    expect((recorded[0] as { saved: unknown }).saved).toEqual({ 'unmanned_reason:p1:NS': (s.patch as Record<string, unknown>).unmanned_reason })
    expect((recorded[0] as { saved: unknown }).saved).toEqual({ 'unmanned_reason:p1:NS': 'written reason' })
  })

  it('does not record for an unrelated field (e.g. guard_id)', async () => {
    s.rows = { dar_entries: row }
    s.updated = { id: 'e1' }
    await amendDAR(
      { darEntryId: 'e1', field: 'guard_id', newValue: 'g2', reason: 'reassigned', expectedUpdatedAt: 't0' },
      { token: 'tok-3', decisions: [{ checkId: 'c3', finalText: 'g2' }] },
    )
    expect(recorded).toHaveLength(0)
  })

  it('does not record (and returns the error) when the update affected no row / failed', async () => {
    s.rows = { dar_entries: row }
    s.updateErr = { message: 'no rows' }
    const res = await amendDAR(
      { darEntryId: 'e1', field: 'notes', newValue: 'x', reason: 'typo', expectedUpdatedAt: 't0' },
      { token: 'tok-z', decisions: [] },
    )
    expect(res).toEqual({ error: 'no rows' })
    expect(recorded).toHaveLength(0)
  })

  it('without grammar: no recorder call', async () => {
    s.rows = { dar_entries: row }
    s.updated = { id: 'e1' }
    expect(await amendDAR({ darEntryId: 'e1', field: 'notes', newValue: 'n', reason: 'r', expectedUpdatedAt: 't0' })).toEqual({ ok: true })
    expect(recorded).toHaveLength(0)
  })
})
