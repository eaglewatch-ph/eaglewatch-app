import { describe, it, expect, vi } from 'vitest'
import { previewCorrection, previewRevertFingerprint, REVERT_CLASH_WARNING } from '@/lib/sa-payroll/corrections/preview'
import { soundoffFingerprint } from '@/lib/sa-payroll/corrections/fingerprint'
import type { CorrectionProposal } from '@/lib/sa-payroll/corrections/types'
import golden from '../../../fixtures/sa-corrections/golden.json'
import { fakeWith, so, uid, SA, type Req } from './fake-admin'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('not in tests') } }))

const NOW = Date.parse('2026-05-20T00:00:00Z')
const prop = (kind: CorrectionProposal['kind'], soundoffId: number, proposedAt: string | null = null): CorrectionProposal =>
  ({ saId: SA, soundoffId: uid(soundoffId), kind, proposedAt, reason: 'forgot to tap' })
const run = (rows: ReturnType<typeof so>[], p: CorrectionProposal, extra = {}, nowMs = NOW) => {
  const f = fakeWith(rows, extra)
  return previewCorrection(f.client, p, nowMs).then((r) => ({ r, f }))
}

describe('previewCorrection — effect and fingerprint come from ONE row set', () => {
  it('add_end that closes the Start: 1 -> 0 open, more worked minutes, fingerprint = hash of the rows the fake returned (live AND deleted)', async () => {
    const trashed = so(5, 'end', '2026-05-07T10:00:00Z', { deleted_at: '2026-05-08T00:00:00Z' })
    const rows = [so(1, 'start', '2026-05-06T00:00:00Z'), trashed]
    const { r } = await run(rows, prop('add_end', 1, '2026-05-06T10:00:00Z'))
    if (!r.ok) throw new Error(r.message)
    expect(r.cells).toHaveLength(1)
    expect(r.cells[0]).toMatchObject({ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: 'M1', openBefore: 1, openAfter: 0 })
    expect(r.cells[0].workedMinsAfter).toBeGreaterThan(r.cells[0].workedMinsBefore)
    expect(r.fingerprint).toBe(soundoffFingerprint(rows as never))
    expect(r.fingerprint).not.toBe(soundoffFingerprint(rows.filter((x) => !x.deleted_at) as never))   // the deleted row is hashed
    expect(r.targetSnapshot).toEqual({ id: uid(1), submitted_at: '2026-05-06T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false })
  })

  describe('review focus 6: the change is applied ONCE to the union, then sliced per window', () => {
    // Start 14 May 08:00 PHT, orphan End 16 May 20:00 PHT; correct_time moves the Start to 16 May 08:00 PHT (exactly +48 h).
    const rows = [so(1, 'start', '2026-05-14T00:00:00Z'), so(2, 'end', '2026-05-16T12:00:00Z')]
    it('a row moving across windows lands in the window it moves INTO', async () => {
      const { r } = await run(rows, prop('correct_time', 1, '2026-05-16T00:00:00Z'))
      if (!r.ok) throw new Error(r.message)
      expect(r.windows).toEqual([{ startDate: '2026-05-01', endDate: '2026-05-15' }, { startDate: '2026-05-16', endDate: '2026-05-31' }])
      const [w1, w2] = r.cells
      expect([w1.openBefore, w1.openAfter]).toEqual([1, 0])          // the Start
      expect([w2.openBefore, w2.openAfter]).toEqual([1, 0])          // the orphan End: window 16-31 never fetched the 14 May Start
      expect(w2.workedMinsAfter - w2.workedMinsBefore).toBe(720)     // a 12 h duty appears
    })
    it('control: the preview feeds engineSoundoffs(...) — a trashed row stays in the fingerprint set but never reaches the engine', async () => {
      const withTrashed = [...rows, so(3, 'start', '2026-05-13T00:00:00Z', { deleted_at: '2026-05-14T00:00:00Z' })]
      const { r } = await run(withTrashed, prop('correct_time', 1, '2026-05-16T00:00:00Z'))
      if (!r.ok) throw new Error(r.message)
      expect(r.cells[0].openBefore).toBe(1)                          // the trashed Start is not an open duty
      expect(r.fingerprint).toBe(soundoffFingerprint(withTrashed as never))
    })
  })

  describe('review focus 7: interleaved reads', () => {
    const S = so(1, 'start', '2026-05-06T00:00:00Z')
    const DUP = so(2, 'start', '2026-05-06T00:30:00Z')   // a replayed duplicate Start
    const add = prop('add_end', 1, '2026-05-06T10:00:00Z')

    it('(a) a duplicate that arrives before the window read is in the displayed effect AND in the fingerprint', async () => {
      const { r } = await run([S], add, { intercept: (q: Req) => (q.kind === 'canonical' ? [S, DUP] : undefined) })
      if (!r.ok) throw new Error(r.message)
      expect(r.cells[0].openBefore).toBe(2)                          // S and the stray duplicate
      expect(r.fingerprint).toBe(soundoffFingerprint([S, DUP] as never))
    })

    it('(b) the planned reads see the clean set; every later sound-off read is poisoned and nothing reflects it', async () => {
      const planned = 2                                              // the target + one window
      const poison = [S, DUP]
      const { r, f } = await run([S], add, { intercept: (q: Req) => (q.kind === 'batch' || (q.kind !== null && q.ordinal > planned) ? poison : undefined) })
      if (!r.ok) throw new Error(r.message)
      expect(r.fingerprint).toBe(soundoffFingerprint([S] as never))
      expect(r.cells[0].openBefore).toBe(1)                          // the batch loader's own sound-off rows (poisoned) are DISCARDED
      expect(f.soundoffRequests('target').length + f.soundoffRequests('canonical').length).toBe(planned)
    })
  })

  describe('Trash goes through the real engine (engineSoundoffs)', () => {
    it('trash of an unpaired Start: 1 -> 0, not refused as would_worsen', async () => {
      const { r } = await run([so(1, 'start', '2026-05-06T00:00:00Z')], prop('trash', 1))
      expect(r).toMatchObject({ ok: true, cells: [{ openBefore: 1, openAfter: 0 }] })
    })
    it('trash of the stray duplicate Start B in [A, B, End]: A still pairs the End, 1 -> 0', async () => {
      const rows = [so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'start', '2026-05-06T01:00:00Z'), so(3, 'end', '2026-05-06T10:00:00Z')]
      const { r } = await run(rows, prop('trash', 2))
      expect(r).toMatchObject({ ok: true, cells: [{ openBefore: 1, openAfter: 0 }] })
    })
    it('trash of the older flushed Start A in [A (2 days earlier), B, End]: 1 -> 0 and B still pairs', async () => {
      const rows = [so(1, 'start', '2026-05-04T00:00:00Z'), so(2, 'start', '2026-05-06T00:00:00Z'), so(3, 'end', '2026-05-06T10:00:00Z')]
      const { r } = await run(rows, prop('trash', 1))
      expect(r).toMatchObject({ ok: true, cells: [{ openBefore: 1, openAfter: 0 }] })
    })
    it('trash of a PAIRED End is refused: that duty is not open, so there is nothing to fix (Trash is only offered for open duties)', async () => {
      const { r } = await run([so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'end', '2026-05-06T10:00:00Z')], prop('trash', 2))
      expect(r).toMatchObject({ ok: false, code: 'not_open' })
    })
  })

  it('a correction touching the 15th/16th reports a cell for BOTH windows, each with its own before/after', async () => {
    // 15 May 20:00Z = 16 May 04:00 PHT: inside both padded windows, but its work date (16 May) belongs to 16-31
    const { r } = await run([so(1, 'start', '2026-05-15T20:00:00Z')], prop('add_end', 1, '2026-05-16T02:00:00Z'))
    if (!r.ok) throw new Error(r.message)
    expect(r.cells.map((c) => [c.periodCode, c.openBefore, c.openAfter])).toEqual([['M1', 0, 0], ['M2', 1, 0]])
    expect(r.cells[0].workedMinsAfter).toBe(r.cells[0].workedMinsBefore)
    expect(r.cells[1].workedMinsAfter).toBeGreaterThan(r.cells[1].workedMinsBefore)
  })

  describe('outcome refusals', () => {
    it('would_worsen: a correct_time that pairs the target but strands another cell\'s Start is refused (raw counts)', async () => {
      // T (open, 15 May 08:00 PHT) moves to 16 May 12:00 PHT, in front of the paired P..PE of window 16-31: T takes PE, P becomes the stray.
      const rows = [so(1, 'start', '2026-05-15T00:00:00Z'), so(2, 'start', '2026-05-16T08:00:00Z'), so(3, 'end', '2026-05-16T18:00:00Z')]
      const { r } = await run(rows, prop('correct_time', 1, '2026-05-16T04:00:00Z'))
      expect(r).toMatchObject({ ok: false, code: 'would_worsen' })
    })

    it('still_open (F9): an End placed after a STRAY second Start leaves the target open, so it is refused', async () => {
      const rows = [so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'start', '2026-05-06T01:00:00Z')]   // S2 is the stray
      const { r } = await run(rows, prop('add_end', 2, '2026-05-06T10:00:00Z'), {}, NOW)
      expect(r).toMatchObject({ ok: false, code: 'still_open' })
    })

    it.each([
      ['time_clash', prop('correct_time', 1, '2026-05-06T02:00:00Z'), [so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'start', '2026-05-06T02:00:00Z')]],
      ['time_in_future', prop('add_end', 1, '2026-05-21T00:00:00Z'), [so(1, 'start', '2026-05-06T00:00:00Z')]],
      ['gap_too_long', prop('add_end', 1, '2026-05-08T00:00:00Z'), [so(1, 'start', '2026-05-06T00:00:00Z')]],
      ['kind_not_offered', prop('add_start', 1, '2026-05-05T22:00:00Z'), [so(1, 'start', '2026-05-06T00:00:00Z')]],
      ['reason_required', { ...prop('trash', 1), reason: '  ' }, [so(1, 'start', '2026-05-06T00:00:00Z')]],
      ['target_missing', prop('trash', 99), [so(1, 'start', '2026-05-06T00:00:00Z')]],
    ])('a rule failure passes through with its own code: %s', async (code, p, rows) => {
      const { r } = await run(rows, p)
      expect(r).toMatchObject({ ok: false, code })
    })

    it('on_duty_now is the engine\'s structural verdict: add_end on the live Start is refused, on the stray duplicate it is not (but is still_open)', async () => {
      const rows = [so(1, 'start', '2026-05-19T20:00:00Z'), so(2, 'start', '2026-05-19T22:00:00Z')]   // A 4 h ago, B 2 h ago
      expect((await run(rows, prop('add_end', 1, '2026-05-19T23:00:00Z'))).r).toMatchObject({ ok: false, code: 'on_duty_now' })
      expect((await run(rows, prop('add_end', 2, '2026-05-19T23:00:00Z'))).r).toMatchObject({ ok: false, code: 'still_open' })
    })

    it('after a successful add_end the same Start is not_open', async () => {
      const rows = [so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'end', '2026-05-06T10:00:00Z')]
      expect((await run(rows, prop('add_end', 1, '2026-05-06T11:00:00Z'))).r).toMatchObject({ ok: false, code: 'not_open' })
    })
  })

  describe('a settled DMC in an affected window (early signal; the RPC stays the authority)', () => {
    const rows = [so(1, 'start', '2026-05-06T00:00:00Z')]
    const dmc = (o: Record<string, unknown>) => ({ id: 'd1', sa_id: SA, review_status: 'pending', submitted_at: null, 'payroll_periods.start_date': '2026-05-01', 'payroll_periods.end_date': '2026-05-15', ...o })
    const add = prop('add_end', 1, '2026-05-06T10:00:00Z')
    it.each([
      ['submitted', dmc({ submitted_at: '2026-05-16T00:00:00Z' })],
      ['approved without submitted_at (the twin predicate)', dmc({ review_status: 'approved' })],
    ])('%s -> settled_window naming the period', async (_n, row) => {
      const { r } = await run(rows, add, { tables: { sa_payroll_dmcs: [row] } })
      expect(r).toMatchObject({ ok: false, code: 'settled_window', message: expect.stringContaining('M1') })
    })
    it('a draft, another SA\'s DMC and a DMC of an untouched window do not block', async () => {
      const others = [dmc({}), dmc({ sa_id: 'someone-else', submitted_at: '2026-05-16T00:00:00Z' }), dmc({ submitted_at: '2026-06-16T00:00:00Z', 'payroll_periods.start_date': '2026-06-01', 'payroll_periods.end_date': '2026-06-15' })]
      expect((await run(rows, add, { tables: { sa_payroll_dmcs: others } })).r.ok).toBe(true)
    })
    it('a failed DMC read is unavailable', async () => {
      const { r } = await run(rows, add, { failWhen: (q: Req) => q.table === 'sa_payroll_dmcs' })
      expect(r).toMatchObject({ ok: false, code: 'unavailable' })
    })
  })

  describe('any failed read is unavailable (a failed read is unknown, never "fine")', () => {
    const rows = [so(1, 'start', '2026-05-06T00:00:00Z')]
    it.each<[string, (q: Req) => boolean]>([
      ['target', (q) => q.kind === 'target'],
      ['periods', (q) => q.table === 'payroll_periods'],
      ['settings', (q) => q.table === 'app_settings'],
      ['window rows', (q) => q.kind === 'canonical'],
      ['batch sound-offs', (q) => q.kind === 'batch'],
      ['SP inspections', (q) => q.table === 'sa_inspections_sp'],
      ['DET inspections', (q) => q.table === 'sa_inspections_det'],
      ['other activities', (q) => q.table === 'sa_other_activities'],
      ['incidents', (q) => q.table === 'sa_critical_incidents'],
      ['cover-ups', (q) => q.table === 'dtr_entries'],
      ['DMCs', (q) => q.table === 'sa_payroll_dmcs'],
    ])('%s', async (_n, failWhen) => {
      const { r } = await run(rows, prop('add_end', 1, '2026-05-06T10:00:00Z'), { failWhen })
      expect(r).toMatchObject({ ok: false, code: 'unavailable' })
    })
    it('the SECOND page of a window', async () => {
      const big = [rows[0], ...Array.from({ length: 1000 }, (_, i) => so(100 + i, 'end', new Date(Date.UTC(2026, 4, 7, 0, i)).toISOString()))]
      const { r } = await run(big, prop('add_end', 1, '2026-05-06T10:00:00Z'), { failWhen: (q: Req) => q.kind === 'canonical' && q.range?.[0] === 1000 })
      expect(r).toMatchObject({ ok: false, code: 'unavailable' })
    })
  })
})

describe('previewRevertFingerprint', () => {
  const golden0 = golden.revertFingerprint[0]
  const rev = (rows: unknown[], c: Parameters<typeof previewRevertFingerprint>[1], extra = {}) => previewRevertFingerprint(fakeWith(rows as never, extra).client, c)
  const goldenCorrection = golden0.correction as Parameters<typeof previewRevertFingerprint>[1]

  it('golden (SQL twin = arm_rfp): a cross-window add_end includes the TARGET\'s window, and the hash equals the golden value', async () => {
    const r = await rev(golden0.rows, goldenCorrection)
    expect(r).toEqual({ ok: true, fingerprint: golden0.expected, windows: golden0.expectedWindows, warnings: [] })
  })

  it('golden: without the target snapshot\'s instant the windows (and the hash) would be different — the snapshot is what pulls its window in', async () => {
    const r = await rev(golden0.rows, { ...goldenCorrection, target_snapshot: golden0.correction.after[0] })
    expect(r).toMatchObject({ ok: true, fingerprint: golden0.withoutTargetInstant })
    expect(golden0.withoutTargetInstant).not.toBe(golden0.expected)
  })

  it('for the other kinds the target_snapshot is NOT an instant (only the before/after images are)', async () => {
    const rows = [so(1, 'start', '2026-05-06T00:00:00Z'), so(2, 'start', '2026-06-08T00:00:00Z')]
    const image = (n: number, at: string) => ({ id: uid(n), submitted_at: at, type: 'start', status: 'on_duty', shift: 'DS', deleted: false })
    const r = await rev(rows, { sa_id: SA, kind: 'correct_time', before: [image(1, '2026-05-06T00:00:00.000Z')], after: [image(1, '2026-05-06T02:00:00.000Z')], target_snapshot: image(2, '2026-06-08T00:00:00.000Z') })
    expect(r).toMatchObject({ ok: true, windows: [{ startDate: '2026-05-01', endDate: '2026-05-15' }] })
  })

  it('uses the same canonical loader: deleted rows are in the hash; the reads are one target-less pass over the windows', async () => {
    const rows = [...golden0.rows, so(40, 'end', '2026-06-03T00:00:00Z', { deleted_at: '2026-06-04T00:00:00Z' })]
    const f = fakeWith(rows as never)
    const r = await previewRevertFingerprint(f.client, goldenCorrection)
    expect(r).toMatchObject({ ok: true, fingerprint: soundoffFingerprint(rows as never) })
    expect(f.soundoffRequests('canonical')).toHaveLength(2)
    expect(f.soundoffRequests('target')).toHaveLength(0)
  })

  it.each<[string, (q: Req) => boolean]>([
    ['periods', (q) => q.table === 'payroll_periods'],
    ['a window read', (q) => q.kind === 'canonical'],
  ])('a failed %s is { ok: false }', async (_n, failWhen) => {
    expect(await rev(golden0.rows, goldenCorrection, { failWhen })).toEqual({ ok: false })
  })

  it('malformed stored images fail closed', async () => {
    for (const bad of [{ ...goldenCorrection, after: 'nope' }, { ...goldenCorrection, after: [{ id: 'x' }] }, { ...goldenCorrection, target_snapshot: null }]) {
      expect(await rev(golden0.rows, bad as never)).toEqual({ ok: false })
    }
  })

  describe('M9: a correct_time revert would restore an instant a live row now occupies', () => {
    const image = (n: number, at: string) => ({ id: uid(n), submitted_at: at, type: 'start', status: 'on_duty', shift: 'DS', deleted: false })
    const correction = { sa_id: SA, kind: 'correct_time' as const, before: [image(1, '2026-05-06T00:00:00.000Z')], after: [image(1, '2026-05-06T02:00:00.000Z')], target_snapshot: image(1, '2026-05-06T00:00:00.000Z') }
    const moved = so(1, 'start', '2026-05-06T02:00:00Z')

    it('warns (non-blocking: ok stays true) when another live row sits at the restored instant', async () => {
      const r = await rev([moved, so(2, 'end', '2026-05-06T00:00:00Z')], correction)
      expect(r).toMatchObject({ ok: true, warnings: [REVERT_CLASH_WARNING] })
    })
    it('a TRASH revert (restoring a deleted row) warns the same way when a live row took its instant', async () => {
      const trash = { sa_id: SA, kind: 'trash' as const, before: [image(1, '2026-05-06T00:00:00.000Z')], after: [{ ...image(1, '2026-05-06T00:00:00.000Z'), deleted: true }], target_snapshot: image(1, '2026-05-06T00:00:00.000Z') }
      const trashed = so(1, 'start', '2026-05-06T00:00:00Z', { deleted_at: '2026-05-07T00:00:00Z' })
      expect(await rev([trashed, so(2, 'end', '2026-05-06T00:00:00Z')], trash)).toMatchObject({ ok: true, warnings: [REVERT_CLASH_WARNING] })
      expect(await rev([trashed], trash)).toMatchObject({ ok: true, warnings: [] })
    })
    it('does not warn when the occupant is deleted, belongs to the same row, or nothing is there', async () => {
      expect(await rev([moved, so(2, 'end', '2026-05-06T00:00:00Z', { deleted_at: '2026-05-07T00:00:00Z' })], correction)).toMatchObject({ warnings: [] })
      expect(await rev([moved], correction)).toMatchObject({ warnings: [] })
    })
  })
})
