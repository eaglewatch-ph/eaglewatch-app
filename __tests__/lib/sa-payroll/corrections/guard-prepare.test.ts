import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// prepareGuardedChange: periods -> windows -> ONE canonical read -> engine verdict -> fingerprint + instants. The reads and the engine
// verdict are faked here (the verdict has its own suite: guard-check.test.ts); what is pinned is the orchestration and its fail-closed
// behaviour: a failed read is read_failed, never "nothing there"; an engine refusal never yields a fingerprint to commit with.
const readSaPeriods = vi.fn()
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: (...a: unknown[]) => readSaPeriods(...a) }))
const loadCanonicalRows = vi.fn()
const loadEngineInputs = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/canonical', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/canonical')>()),
  loadCanonicalRows: (...a: unknown[]) => loadCanonicalRows(...a),
  loadEngineInputs: (...a: unknown[]) => loadEngineInputs(...a),
}))
const checkGuardedChange = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/guard-check', () => ({ checkGuardedChange: (...a: unknown[]) => checkGuardedChange(...a) }))

import { prepareGuardedChange, GUARD_CHANGED, GUARD_READ_FAILED } from '@/lib/sa-payroll/corrections/guard-prepare'
import { soundoffFingerprint } from '@/lib/sa-payroll/corrections/fingerprint'
import { guardedChangeRefusalMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import type { GuardChange, SoundoffRow } from '@/lib/sa-payroll/corrections/types'

const PERIODS = [{ id: 'p1', period_code: '0926', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 1 }]
const AT = '2026-05-10T03:00:00Z'
const row = (id: string, at = AT): SoundoffRow => ({ id, sa_id: 'sa1', submitted_at: at, type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null })
const CHANGE: GuardChange = { kind: 'edit', soundoffId: 'a', patch: { type: 'end' } }
const call = (change: GuardChange = CHANGE, named = [row('a')]) =>
  prepareGuardedChange({} as never, { saId: 'sa1', change, named, nowIso: '2026-05-11T00:00:00Z' })

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  readSaPeriods.mockReset().mockResolvedValue({ ok: true, periods: PERIODS })
  loadCanonicalRows.mockReset().mockResolvedValue([row('a'), row('b', '2026-05-10T09:00:00Z')])
  loadEngineInputs.mockReset().mockResolvedValue({ sources: [], settings: {} })
  checkGuardedChange.mockReset().mockReturnValue({ creates: false, created: [] })
})
afterEach(() => { errSpy.mockRestore() })

describe('prepareGuardedChange', () => {
  it('returns the fingerprint of the SAME canonical row set the engine judged, and the named instants', async () => {
    const all = [row('a'), row('b', '2026-05-10T09:00:00Z')]
    loadCanonicalRows.mockResolvedValue(all)
    expect(await call()).toEqual({ ok: true, fingerprint: soundoffFingerprint(all), ts: [AT] })
    const ctx = checkGuardedChange.mock.calls[0][0]
    expect(ctx.all).toBe(all)
    expect(ctx.windows).toEqual([{ startDate: '2026-05-01', endDate: '2026-05-15' }])
    expect(checkGuardedChange.mock.calls[0][2]).toEqual(CHANGE)
    expect(checkGuardedChange.mock.calls[0][3]).toBe('2026-05-11T00:00:00Z')
  })

  it('ENGINE REFUSAL: reason engine, the kinds, and fixed copy naming them; no fingerprint is returned', async () => {
    checkGuardedChange.mockReturnValue({ creates: true, created: [{ kind: 'unpaired_start', rowId: 'x' }, { kind: 'orphan_end', rowId: 'y' }] })
    const out = await call()
    expect(out).toEqual({
      ok: false, reason: 'engine', kinds: ['unpaired_start', 'orphan_end'],
      error: guardedChangeRefusalMessage(['unpaired_start', 'orphan_end']),
    })
    expect((out as { error: string }).error).toContain('leave a Start of Duty open')
    expect((out as { error: string }).error).toContain('End of Duty with no Start')
    expect(out).not.toHaveProperty('fingerprint')
  })

  it.each([
    ['periods unreadable', () => readSaPeriods.mockResolvedValue({ ok: false })],
    ['canonical read throws', () => loadCanonicalRows.mockRejectedValue(new Error('boom'))],
    ['engine inputs throw', () => loadEngineInputs.mockRejectedValue(new Error('boom'))],
  ])('FAIL CLOSED: %s -> read_failed with fixed copy, no verdict taken', async (_n, arm) => {
    arm()
    expect(await call()).toEqual({ ok: false, reason: 'read_failed', error: GUARD_READ_FAILED })
    expect(checkGuardedChange).not.toHaveBeenCalled()
  })

  it('the named row missing from the canonical set (it moved or was trashed meanwhile) -> changed', async () => {
    loadCanonicalRows.mockResolvedValue([row('zzz')])
    expect(await call()).toEqual({ ok: false, reason: 'changed', error: GUARD_CHANGED })
    expect(checkGuardedChange).not.toHaveBeenCalled()
  })

  it('a change that no longer applies (the engine helper throws on a trashed / missing row) -> changed, not a crash', async () => {
    checkGuardedChange.mockImplementation(() => { throw new Error('hypotheticalRows: a named row is already trashed') })
    expect(await call()).toEqual({ ok: false, reason: 'changed', error: GUARD_CHANGED })
  })

  it('a named row the caller did not supply -> changed', async () => {
    expect(await call({ kind: 'trash_many', ids: ['a', 'ghost'] }, [row('a')])).toEqual({ ok: false, reason: 'changed', error: GUARD_CHANGED })
  })

  it('NO WINDOW (a duty outside every seeded period): nothing to judge, the empty-set fingerprint the SQL computes, no canonical read', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    expect(await call()).toEqual({ ok: true, fingerprint: soundoffFingerprint([]), ts: [AT] })
    expect(loadCanonicalRows).not.toHaveBeenCalled()
    expect(checkGuardedChange).not.toHaveBeenCalled()
  })

  it('retag / trash_many take the instants of every named row', async () => {
    loadCanonicalRows.mockResolvedValue([row('a'), row('b', '2026-05-10T09:00:00Z')])
    const out = await call({ kind: 'retag', earlierId: 'a', laterId: 'b' }, [row('a'), row('b', '2026-05-10T09:00:00Z')])
    expect(out).toMatchObject({ ok: true, ts: [AT, '2026-05-10T09:00:00Z'] })
  })
})
