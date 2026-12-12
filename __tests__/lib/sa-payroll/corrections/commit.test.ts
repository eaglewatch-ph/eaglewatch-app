import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { commitApply, commitApplyAdjusted, commitRevert, mapRpcResult } from '@/lib/sa-payroll/corrections/commit'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'

const MIGRATION = fs.readFileSync(path.resolve(__dirname, '../../../../supabase/migrations/20261010100100_sa_soundoff_corrections_rpcs.sql'), 'utf8')

// tolerant of whitespace/newlines, so a reformatted new status still reds the test
const STATUS_RE = /jsonb_build_object\(\s*'status',\s*'([a-z_]+)'/g
const functionBody = (sql: string, name: string) => {
  const from = sql.indexOf('FUNCTION public.' + name + '(')
  if (from < 0) throw new Error('function not found: ' + name)
  return sql.slice(from, sql.indexOf('\n$$;', from))
}
const thenLiterals = (body: string) => [...body.matchAll(/THEN\s+'([a-z_]+)'/g)].map((m) => m[1])
// apply returns 'applied', revert returns 'reverted'; each wrapper tells the mapper which one it expects
const map = (raw: unknown, okStatus: 'applied' | 'reverted' = 'applied') => mapRpcResult(raw, okStatus)

describe('mapRpcResult', () => {
  const WINDOWS = [{ start: '2026-05-01', end: '2026-05-15' }, { start: '2026-05-16', end: '2026-05-31' }]
  it('applied -> ok with the windows and the created id', () => {
    expect(map({ status: 'applied', windows: WINDOWS, created_soundoff_id: 'new-id' })).toEqual({ ok: true, windows: WINDOWS, createdSoundoffId: 'new-id' })
    expect(map({ status: 'applied', windows: [], created_soundoff_id: null })).toEqual({ ok: true, windows: [], createdSoundoffId: null })
  })
  it('reverted -> ok with the windows and no created id', () => {
    expect(map({ status: 'reverted', windows: WINDOWS }, 'reverted')).toEqual({ ok: true, windows: WINDOWS, createdSoundoffId: null })
  })
  it('the OTHER success status is a wrong-function reply and fails closed, both ways', () => {
    expect(map({ status: 'reverted', windows: WINDOWS }, 'applied')).toMatchObject({ ok: false, code: 'unavailable' })
    expect(map({ status: 'applied', windows: WINDOWS }, 'reverted')).toMatchObject({ ok: false, code: 'unavailable' })
  })
  it('submitted_window carries the period codes into the copy and the outcome', () => {
    expect(map({ status: 'submitted_window', periods: ['1526', '1527'] })).toEqual({
      ok: false, code: 'submitted_window', message: 'Period 1526, 1527 is already submitted — send it back first.', periods: ['1526', '1527'],
    })
  })
  it('rows_changed carries the ids', () => {
    expect(map({ status: 'rows_changed', ids: ['a', 'b'] })).toMatchObject({ ok: false, code: 'rows_changed', ids: ['a', 'b'], message: expect.stringContaining('restored from Trash') })
  })

  // every (status, detail) the COMMITTED SQL can return, with the code and (where it matters) the copy
  it.each([
    [{ status: 'not_found' }, 'not_found'],
    [{ status: 'conflict', detail: 'target_missing' }, 'conflict'],
    [{ status: 'conflict', detail: 'target changed' }, 'conflict'],
    [{ status: 'conflict', detail: 'sound-offs changed' }, 'conflict'],
    [{ status: 'conflict', detail: 'correction moved' }, 'conflict'],
    [{ status: 'not_requested' }, 'not_requested'],
    [{ status: 'not_applied' }, 'not_applied'],
    [{ status: 'forbidden' }, 'forbidden'],
    [{ status: 'own_record' }, 'own_record'],
    [{ status: 'invalid', detail: 'time_in_future' }, 'invalid'],
    [{ status: 'invalid', detail: 'shape' }, 'invalid'],
    [{ status: 'time_clash' }, 'time_clash'],
    [{ status: 'day_off_conflict' }, 'day_off_conflict'],
    [{ status: 'later_correction' }, 'later_correction'],
    [{ status: 'rows_changed', ids: [] }, 'rows_changed'],
    [{ status: 'submitted_window', periods: ['1526'] }, 'submitted_window'],
  ])('%j -> %s', (raw, code) => {
    expect(map(raw)).toMatchObject({ ok: false, code })
  })

  it('uses the specific copy for the details that need it', () => {
    expect(map({ status: 'conflict', detail: 'sound-offs changed' })).toMatchObject({ message: 'Sound-offs changed — re-check and try again.' })
    expect(map({ status: 'invalid', detail: 'time_in_future' })).toMatchObject({ message: 'The time cannot be in the future.' })
    expect(map({ status: 'day_off_conflict' })).toMatchObject({ message: ONE_DAY_OFF_MESSAGE })
    expect(map({ status: 'later_correction' })).toMatchObject({ message: 'A later correction depends on this one — revert that first.' })
    expect(map({ status: 'conflict', detail: 'something new' })).toMatchObject({ code: 'conflict', message: 'Sound-offs changed — re-check and try again.' })
  })

  it('the SQL scanners themselves see a reformatted status and a THEN literal (self-test)', () => {
    expect([..."jsonb_build_object(\n    'status',\n   'brand_new')".matchAll(STATUS_RE)].map((m) => m[1])).toEqual(['brand_new'])
    expect(thenLiterals(functionBody("CREATE FUNCTION public.f(x)\nAS $$ CASE WHEN a\n  THEN 'one' WHEN b THEN\n   'three' ELSE 'two' END\n$$;", 'f'))).toEqual(['one', 'three'])
  })

  it('the table above is derived from the SQL: every status literal in the migration is mapped (none falls through to unavailable)', () => {
    const statuses = [...new Set([...MIGRATION.matchAll(STATUS_RE)].map((m) => m[1]))]
    expect(statuses.sort()).toEqual([
      'applied', 'conflict', 'day_off_conflict', 'invalid', 'later_correction', 'not_applied', 'not_found', 'not_requested',
      'reverted', 'rows_changed', 'submitted_window', 'time_clash',
    ])
    for (const s of statuses) expect(map({ status: s, windows: [], periods: [], ids: [] }, s === 'reverted' ? 'reverted' : 'applied'), s).not.toMatchObject({ code: 'unavailable' })
    // the actor helper's two refusals are returned as `'status', v_actor`
    expect(MIGRATION).toMatch(/jsonb_build_object\('status', v_actor\)/)
    expect(thenLiterals(functionBody(MIGRATION, 'sa_correction_actor_status'))).toEqual(['forbidden', 'own_record'])
    // every detail literal is one the copy table knows
    const details = [...new Set([...MIGRATION.matchAll(/'detail', '([^']+)'/g)].map((m) => m[1]))].sort()
    expect(details).toEqual(['correction moved', 'shape', 'sound-offs changed', 'target changed', 'target_missing', 'time_in_future'])
  })

  it('the adjusted function (M1): every status and detail literal it can return is mapped, and the two new details have their own copy', () => {
    const M1 = fs.readFileSync(path.resolve(__dirname, '../../../../supabase/migrations/20261029100000_sa_correction_reviewer_time.sql'), 'utf8')
    const body = functionBody(M1, 'apply_sa_soundoff_correction_adjusted')
    const statuses = [...new Set([...body.matchAll(STATUS_RE)].map((m) => m[1]))]
    for (const s of statuses) expect(map({ status: s, windows: [], periods: [], ids: [] }), s).not.toMatchObject({ code: 'unavailable' })
    const details = [...new Set([...body.matchAll(/'detail', '([^']+)'/g)].map((m) => m[1]))].sort()
    expect(details).toEqual(['no_time_to_adjust', 'note_required', 'shape', 'sound-offs changed', 'target changed', 'target_missing', 'time_in_future'])
    expect(map({ status: 'invalid', detail: 'note_required' })).toMatchObject({ ok: false, code: 'invalid', message: 'Add a note so the SA knows why the time changed.' })
    expect(map({ status: 'invalid', detail: 'no_time_to_adjust' })).toMatchObject({ ok: false, code: 'invalid', message: 'This fix does not take a time.' })
  })

  it.each([
    ['an unknown status', { status: 'brand_new' }],
    ['no status', {}],
    ['null', null],
    ['a string', 'applied'],
    ['an array', ['applied']],
    ['the word unavailable', { status: 'unavailable' }],
    ['a non-string status', { status: 5 }],
  ])('%s -> unavailable (fail closed): never ok, never a throw', (_n, raw) => {
    expect(map(raw)).toMatchObject({ ok: false, code: 'unavailable' })
  })
})

describe('commit wrappers', () => {
  const APPLIED = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }], created_soundoff_id: null }
  const rpcOf = (...replies: unknown[]) => {
    const rpc = vi.fn()
    for (const r of replies) rpc.mockImplementationOnce(() => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)))
    return { rpc, admin: { rpc } as never }
  }
  const apply = { correctionId: 'c1', actorId: 'u1', expectedFingerprint: 'fp', note: null }
  const deadlock = { data: null, error: { code: '40P01', message: 'deadlock detected' } }

  it('commitApply calls the RPC with exactly these arguments', async () => {
    const { rpc, admin } = rpcOf({ data: APPLIED, error: null })
    const out = await commitApply(admin, { ...apply, note: 'looks right' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('apply_sa_soundoff_correction', { p_correction_id: 'c1', p_actor: 'u1', p_expected_fingerprint: 'fp', p_decision_note: 'looks right' })
    expect(out).toMatchObject({ ok: true })
  })

  it('commitApplyAdjusted calls the ADJUSTED rpc with exactly these arguments (the plain hash, the note, the reviewer instant)', async () => {
    const { rpc, admin } = rpcOf({ data: { ...APPLIED, adjusted: true }, error: null })
    const out = await commitApplyAdjusted(admin, { ...apply, note: 'logbook', reviewerProposedAt: '2026-05-05T11:30:00.000Z' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('apply_sa_soundoff_correction_adjusted', {
      p_correction_id: 'c1', p_actor: 'u1', p_expected_fingerprint: 'fp', p_decision_note: 'logbook', p_reviewer_proposed_at: '2026-05-05T11:30:00.000Z',
    })
    expect(out).toMatchObject({ ok: true })
  })

  it('commitApplyAdjusted retries ONCE on a deadlock, like commitApply', async () => {
    const { rpc, admin } = rpcOf(deadlock, { data: APPLIED, error: null })
    expect(await commitApplyAdjusted(admin, { ...apply, reviewerProposedAt: '2026-05-05T11:30:00.000Z' })).toMatchObject({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('commitRevert calls the revert RPC with p_reason', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'reverted', windows: [] }, error: null })
    const out = await commitRevert(admin, { correctionId: 'c1', actorId: 'u1', expectedFingerprint: 'fp', reason: 'wrong person' })
    expect(rpc).toHaveBeenCalledWith('revert_sa_soundoff_correction', { p_correction_id: 'c1', p_actor: 'u1', p_expected_fingerprint: 'fp', p_reason: 'wrong person' })
    expect(out).toMatchObject({ ok: true })
  })

  it('retries ONCE on SQLSTATE 40P01, then succeeds', async () => {
    const { rpc, admin } = rpcOf(deadlock, { data: APPLIED, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('retries once on a message that says "deadlock detected" without a code', async () => {
    const { rpc, admin } = rpcOf({ data: null, error: { message: 'ERROR: deadlock detected' } }, { data: { status: 'reverted', windows: [] }, error: null })
    expect(await commitRevert(admin, { correctionId: 'c', actorId: 'u', expectedFingerprint: 'f', reason: 'r' })).toMatchObject({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('a second deadlock is unavailable (two calls, no third)', async () => {
    const { rpc, admin } = rpcOf(deadlock, deadlock, { data: APPLIED, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('a non-deadlock error is NOT retried and is unavailable', async () => {
    const { rpc, admin } = rpcOf({ data: null, error: { code: '22023', message: 'actor and fingerprint are required' } }, { data: APPLIED, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('an rpc that REJECTS (network) is unavailable, not a throw, and is not retried', async () => {
    const { rpc, admin } = rpcOf(new Error('fetch failed'), { data: APPLIED, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('a refusal from the SQL comes back mapped (not an error)', async () => {
    const { admin } = rpcOf({ data: { status: 'submitted_window', periods: ['1526'] }, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: false, code: 'submitted_window', periods: ['1526'] })
  })

  it('an unrecognised reply is unavailable, never ok', async () => {
    const { admin } = rpcOf({ data: { status: 'mystery' }, error: null })
    expect(await commitApply(admin, apply)).toMatchObject({ ok: false, code: 'unavailable' })
  })
})
