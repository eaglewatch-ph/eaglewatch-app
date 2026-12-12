import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { commitGuardedTrash, trashedByActor } from '@/lib/sa-payroll/corrections/guarded-trash'
import { mapRpcResult } from '@/lib/sa-payroll/corrections/commit'

// Migration C (the function) and migration B (the shared actor helper whose refusals C returns as `jsonb_build_object('status', v_actor)`).
// readFileSync throws when a file is missing or renamed, so the parity tests below FAIL then (they are never skipped).
const MIGRATIONS = path.resolve(__dirname, '../../../../supabase/migrations')
const MIGRATION_C = path.join(MIGRATIONS, '20261010100200_sa_soundoff_guarded_trash.sql')
const MIGRATION_B = path.join(MIGRATIONS, '20261010100100_sa_soundoff_corrections_rpcs.sql')

// The functions log by design on a failed/rejected RPC or read; keep the run quiet and assert where it matters.
let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { errSpy.mockRestore() })
// tolerant of whitespace/newlines, like commit.test.ts
const STATUS_RE = /jsonb_build_object\(\s*'status',\s*'([a-z_]+)'/g

const TRASHED = { status: 'trashed', count: 2, windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
const map = (raw: unknown) => mapRpcResult(raw, 'trashed')
const rpcOf = (...replies: unknown[]) => {
  const rpc = vi.fn()
  for (const r of replies) rpc.mockImplementationOnce(() => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)))
  return { rpc, admin: { rpc } as never }
}
const args = { actorId: 'u1', saId: 'sa1', ids: ['a', 'b'], ts: ['2026-05-14T23:30:00Z', '2026-05-15T00:10:00Z'], expectedFingerprint: 'fp', reason: 'merge split duty' }
const deadlock = { data: null, error: { code: '40P01', message: 'deadlock detected' } }

describe('mapRpcResult with the guarded-trash success status', () => {
  it('trashed -> ok with the count and the windows', () => {
    expect(map(TRASHED)).toEqual({ ok: true, windows: TRASHED.windows, createdSoundoffId: null, count: 2 })
  })
  it('other functions\' success statuses are wrong-function replies and fail closed', () => {
    expect(map({ status: 'applied', windows: [] })).toMatchObject({ ok: false, code: 'unavailable' })
    expect(map({ status: 'reverted', windows: [] })).toMatchObject({ ok: false, code: 'unavailable' })
    expect(mapRpcResult(TRASHED, 'applied')).toMatchObject({ ok: false, code: 'unavailable' })
  })
  it.each([
    [{ status: 'forbidden' }, 'forbidden'],
    [{ status: 'own_record' }, 'own_record'],
    [{ status: 'invalid', detail: 'ids' }, 'invalid'],
    [{ status: 'conflict' }, 'conflict'],
    [{ status: 'submitted_window', periods: ['1526'] }, 'submitted_window'],
  ])('%j -> %s', (raw, code) => {
    expect(map(raw)).toMatchObject({ ok: false, code })
  })
  it.each([['unknown status', { status: 'brand_new' }], ['no status', {}], ['null', null], ['a string', 'trashed']])('%s -> unavailable', (_n, raw) => {
    expect(map(raw)).toMatchObject({ ok: false, code: 'unavailable' })
  })

  it('every status literal in the COMMITTED migration C is mapped (none falls through to unavailable)', () => {
    const sql = fs.readFileSync(MIGRATION_C, 'utf8')
    const statuses = [...new Set([...sql.matchAll(STATUS_RE)].map((m) => m[1]))].sort()
    expect(statuses).toEqual(expect.arrayContaining(['trashed', 'conflict', 'invalid', 'submitted_window']))
    for (const s of statuses) expect(map({ status: s, windows: [], periods: [], ids: [] }), s).not.toMatchObject({ code: 'unavailable' })
    // forbidden / own_record reach C through the shared helper's `v_actor` return, which STATUS_RE cannot see
    expect(sql).toMatch(/jsonb_build_object\(\s*'status',\s*v_actor\s*\)/)
  })
  it("migration B's sa_correction_actor_status still returns exactly forbidden and own_record (the statuses C passes through)", () => {
    const sql = fs.readFileSync(MIGRATION_B, 'utf8')
    const from = sql.indexOf('FUNCTION public.sa_correction_actor_status(')
    expect(from).toBeGreaterThan(-1)
    const body = sql.slice(from, sql.indexOf('\n$$;', from))
    const literals = [...body.matchAll(/THEN\s+'([a-z_]+)'/g)].map((m) => m[1])
    expect(literals).toEqual(['forbidden', 'own_record'])
    for (const lit of literals) expect(map({ status: lit }), lit).toMatchObject({ ok: false, code: lit })
  })
})

describe('commitGuardedTrash', () => {
  it('calls the RPC once with exactly these arguments and maps the reply', async () => {
    const { rpc, admin } = rpcOf({ data: TRASHED, error: null })
    const out = await commitGuardedTrash(admin, args)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('trash_sa_soundoffs_guarded', {
      p_actor: 'u1', p_sa_id: 'sa1', p_ids: ['a', 'b'], p_ts: args.ts, p_expected_fingerprint: 'fp', p_reason: 'merge split duty',
    })
    expect(out).toMatchObject({ ok: true, count: 2 })
  })
  it('retries exactly once on a deadlock, then succeeds', async () => {
    const { rpc, admin } = rpcOf(deadlock, { data: TRASHED, error: null })
    expect(await commitGuardedTrash(admin, args)).toMatchObject({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })
  it('a second deadlock is unavailable (no third call)', async () => {
    const { rpc, admin } = rpcOf(deadlock, deadlock, { data: TRASHED, error: null })
    expect(await commitGuardedTrash(admin, args)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] commit rpc failed', expect.objectContaining({ kind: 'trash_sa_soundoffs_guarded', attempt: 2 }))
  })
  it('a non-deadlock error is not retried', async () => {
    const { rpc, admin } = rpcOf({ data: null, error: { code: '22023', message: 'bad args' } }, { data: TRASHED, error: null })
    expect(await commitGuardedTrash(admin, args)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] commit rpc failed', expect.objectContaining({ code: '22023' }))
  })
  it('an rpc that REJECTS is unavailable (never a throw), not retried', async () => {
    const { rpc, admin } = rpcOf(new Error('fetch failed'), { data: TRASHED, error: null })
    expect(await commitGuardedTrash(admin, args)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] commit rpc threw', expect.objectContaining({ kind: 'trash_sa_soundoffs_guarded' }))
  })
  it('a plain (non-promise) builder reply is wrapped, so the call still resolves', async () => {
    const rpc = vi.fn(() => ({ data: TRASHED, error: null })) // supabase-js builders are thenables without .catch()
    expect(await commitGuardedTrash({ rpc } as never, args)).toMatchObject({ ok: true })
  })
})

describe('trashedByActor (lost-reply reconcile)', () => {
  const adminOf = (res: unknown) => ({ admin: { from: () => ({ select: () => ({ in: () => Promise.resolve(res) }) }) } as never })
  // the instant captured before the RPC call; trashes at/after it are this attempt's
  const SINCE = '2026-05-07T00:00:00Z'
  const row = (id: string, by: string | null, at: string | null = '2026-05-07T00:00:05Z') => ({ id, deleted_at: at, deleted_by: by })
  it('done only when EVERY id is trashed by this actor at or after the attempt start', async () => {
    expect(await trashedByActor(adminOf({ data: [row('a', 'u1'), row('b', 'u1')], error: null }).admin, ['a', 'b'], 'u1', SINCE)).toBe('done')
  })
  it('a trash exactly at the attempt start counts (at or after)', async () => {
    expect(await trashedByActor(adminOf({ data: [row('a', 'u1', SINCE)], error: null }).admin, ['a'], 'u1', SINCE)).toBe('done')
  })
  it('an EARLIER trash by the same admin is not this attempt (not re-audited)', async () => {
    expect(await trashedByActor(adminOf({ data: [row('a', 'u1', '2026-05-06T23:59:59Z'), row('b', 'u1')], error: null }).admin, ['a', 'b'], 'u1', SINCE)).toBe('not_done')
  })
  it.each([
    ['one still live', [row('a', 'u1'), row('b', null, null)]],
    ['one trashed by someone else', [row('a', 'u1'), row('b', 'u2')]],
    ['one missing', [row('a', 'u1')]],
    ['no rows', []],
    ['an unparseable deleted_at', [row('a', 'u1'), row('b', 'u1', 'garbage')]],
  ])('%s -> not_done', async (_n, rows) => {
    expect(await trashedByActor(adminOf({ data: rows, error: null }).admin, ['a', 'b'], 'u1', SINCE)).toBe('not_done')
  })
  it('an unparseable start instant is unknown (fail closed)', async () => {
    expect(await trashedByActor(adminOf({ data: [row('a', 'u1')], error: null }).admin, ['a'], 'u1', 'nope')).toBe('unknown')
  })
  it('a failed read is unknown, never done, and is logged', async () => {
    expect(await trashedByActor(adminOf({ data: null, error: { code: 'XX000', message: 'boom' } }).admin, ['a'], 'u1', SINCE)).toBe('unknown')
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] trash reconcile failed', expect.objectContaining({ code: 'XX000' }))
  })
  it('a rejected read is unknown and is logged', async () => {
    const admin = { from: () => ({ select: () => ({ in: () => Promise.reject(new Error('net')) }) }) } as never
    expect(await trashedByActor(admin, ['a'], 'u1', SINCE)).toBe('unknown')
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] trash reconcile threw', expect.anything())
  })
})
