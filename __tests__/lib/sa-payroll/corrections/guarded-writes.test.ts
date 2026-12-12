import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { commitGuardedEdit, commitGuardedRetag, commitGuardedOwnTrash, GUARDED_WRITE_FORBIDDEN } from '@/lib/sa-payroll/corrections/guarded-writes'
import { mapRpcResult } from '@/lib/sa-payroll/corrections/commit'
import { settledPeriodMessage, ownSubmittedChangeMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'

// The wrappers over edit_sa_soundoff_guarded / retag_sa_soundoff_pair_guarded / trash_own_sa_soundoffs_guarded (migration 20261020100001).
// The REAL callRpc + status mapper run over a stubbed `admin.rpc`.
const MIGRATION = path.resolve(__dirname, '../../../../supabase/migrations/20261020100001_sa_soundoff_guards.sql')

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { errSpy.mockRestore() })

const rpcOf = (...replies: unknown[]) => {
  const rpc = vi.fn()
  for (const r of replies) rpc.mockImplementationOnce(() => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)))
  return { rpc, admin: { rpc } as never }
}
const deadlock = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
const WIN = [{ start: '2026-05-01', end: '2026-05-15' }]

const edit = { ownRecord: false, actorId: 'u1', soundoffId: 's1', expectedVersion: 'v1', expectedFingerprint: 'fp', ts: ['2026-05-10T03:00:00Z'], status: 'on_duty' as const, type: 'end' as const, shift: 'DS' as const, cities: ['Tarlac'] }
const retag = { actorId: 'u1', startId: 's1', endId: 's2', expectedFingerprint: 'fp', ts: ['2026-05-10T01:00:00Z', '2026-05-10T09:00:00Z'] }
const trash = { actorId: 'u1', saId: 'sa1', ids: ['a', 'b'], expectedFingerprint: 'fp', ts: ['2026-05-10T03:00:00Z'] }

describe('RPC argument names (the SQL signatures)', () => {
  it('edit', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'edited', windows: WIN, before: { a: 1 }, after: { a: 2 } }, error: null })
    const out = await commitGuardedEdit(admin, edit)
    expect(rpc).toHaveBeenCalledWith('edit_sa_soundoff_guarded', {
      p_actor: 'u1', p_id: 's1', p_expected_version: 'v1', p_expected_fingerprint: 'fp', p_ts: edit.ts,
      p_status: 'on_duty', p_type: 'end', p_shift: 'DS', p_cities: ['Tarlac'],
    })
    expect(out).toEqual({ ok: true, windows: WIN, createdSoundoffId: null, images: { before: { a: 1 }, after: { a: 2 } } })
  })

  it('an empty / null version is sent as null (the SQL answers invalid/version), never ""', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'invalid', detail: 'version' }, error: null })
    const out = await commitGuardedEdit(admin, { ...edit, expectedVersion: '' })
    expect(rpc.mock.calls[0][1].p_expected_version).toBeNull()
    expect(out).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('out of date') })
  })

  it('retag', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'retagged', windows: WIN, before: [{}, {}], after: [{}, {}] }, error: null })
    const out = await commitGuardedRetag(admin, retag)
    expect(rpc).toHaveBeenCalledWith('retag_sa_soundoff_pair_guarded', {
      p_actor: 'u1', p_start_id: 's1', p_end_id: 's2', p_expected_fingerprint: 'fp', p_ts: retag.ts,
    })
    expect(out).toMatchObject({ ok: true, windows: WIN, images: { before: [{}, {}], after: [{}, {}] } })
  })

  it('own trash', async () => {
    const { rpc, admin } = rpcOf({ data: { status: 'trashed', count: 2, windows: WIN }, error: null })
    const out = await commitGuardedOwnTrash(admin, trash)
    expect(rpc).toHaveBeenCalledWith('trash_own_sa_soundoffs_guarded', {
      p_actor: 'u1', p_sa_id: 'sa1', p_ids: ['a', 'b'], p_expected_fingerprint: 'fp', p_ts: trash.ts,
    })
    expect(out).toMatchObject({ ok: true, count: 2, windows: WIN })
  })

  it('each wrapper accepts ONLY its own success status (a wrong-function reply fails closed)', async () => {
    expect(await commitGuardedEdit(rpcOf({ data: { status: 'trashed', count: 1, windows: [] }, error: null }).admin, edit)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(await commitGuardedRetag(rpcOf({ data: { status: 'edited', windows: [] }, error: null }).admin, retag)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(await commitGuardedOwnTrash(rpcOf({ data: { status: 'retagged', windows: [] }, error: null }).admin, trash)).toMatchObject({ ok: false, code: 'unavailable' })
  })
})

describe('own vs shared submitted_window copy', () => {
  const sw = { status: 'submitted_window', periods: ['2026-10-A', '2026-10-B'] }
  const reply = (r: unknown) => rpcOf({ data: r, error: null })

  it('an own Trash gets the own copy (Withdraw submission, then change it)', async () => {
    const out = await commitGuardedOwnTrash(reply(sw).admin, trash)
    expect(out).toMatchObject({ ok: false, code: 'submitted_window', message: ownSubmittedChangeMessage('2026-10-A, 2026-10-B'), periods: ['2026-10-A', '2026-10-B'] })
    expect(await commitGuardedOwnTrash(reply({ status: 'submitted_window' }).admin, trash)).toMatchObject({ message: ownSubmittedChangeMessage(null) })
  })
  it('an edit of the actor\'s own record gets the own copy; an admin edit keeps the shared copy', async () => {
    expect(await commitGuardedEdit(reply(sw).admin, { ...edit, ownRecord: true })).toMatchObject({ message: ownSubmittedChangeMessage('2026-10-A, 2026-10-B') })
    expect(await commitGuardedEdit(reply(sw).admin, { ...edit, ownRecord: false })).toMatchObject({ message: settledPeriodMessage('2026-10-A, 2026-10-B') })
  })
  it('a retag is a super-admin tool and keeps the shared copy', async () => {
    expect(await commitGuardedRetag(reply(sw).admin, retag)).toMatchObject({ message: settledPeriodMessage('2026-10-A, 2026-10-B') })
  })
  it('ownRecord is never sent to the RPC', async () => {
    const { rpc, admin } = reply({ status: 'edited', windows: WIN })
    await commitGuardedEdit(admin, { ...edit, ownRecord: true })
    expect(Object.keys(rpc.mock.calls[0][1]).sort()).toEqual(['p_actor', 'p_cities', 'p_expected_fingerprint', 'p_expected_version', 'p_id', 'p_shift', 'p_status', 'p_ts', 'p_type'])
  })
})

describe('fixed copy per status', () => {
  const run = (reply: unknown) => commitGuardedEdit(rpcOf({ data: reply, error: null }).admin, edit)

  it('submitted_window -> the period copy of soundoff-guard-errors (periods joined), the generic one when none', async () => {
    expect(await run({ status: 'submitted_window', periods: ['2026-10-A', '2026-10-B'] }))
      .toMatchObject({ ok: false, code: 'submitted_window', message: settledPeriodMessage('2026-10-A, 2026-10-B'), periods: ['2026-10-A', '2026-10-B'] })
    expect(await run({ status: 'submitted_window' })).toMatchObject({ message: settledPeriodMessage(null) })
  })

  it('forbidden -> the no-permission copy, not 4a\'s "Only an active admin can do this."', async () => {
    expect(await run({ status: 'forbidden' })).toMatchObject({ ok: false, code: 'forbidden', message: GUARDED_WRITE_FORBIDDEN })
  })

  it('one_day_off -> ONE_DAY_OFF_MESSAGE', async () => {
    expect(await run({ status: 'one_day_off' })).toMatchObject({ ok: false, code: 'one_day_off', message: ONE_DAY_OFF_MESSAGE })
  })

  it.each([
    ['version', 'changed since you opened it'],
    ['trashed', 'moved to Trash'],
    ['target_missing', 'changed or no longer exists'],
    ['sound-offs changed', 'Sound-offs changed'],
  ])('conflict/%s', async (detail, fragment) => {
    expect(await run({ status: 'conflict', detail })).toMatchObject({ ok: false, code: 'conflict', message: expect.stringContaining(fragment) })
  })

  it.each([['version', 'out of date'], ['shape', "can't be saved"], ['ids', 'no longer be changed']])('invalid/%s', async (detail, fragment) => {
    expect(await run({ status: 'invalid', detail })).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining(fragment) })
  })

  it('every refusal is a short fixed sentence: none echoes the SQL detail or a status token', async () => {
    for (const reply of [{ status: 'conflict', detail: 'zzz-raw' }, { status: 'invalid', detail: 'zzz-raw' }]) {
      const out = await run(reply)
      expect(JSON.stringify(out)).not.toContain('zzz-raw')
    }
  })
})

describe('retry and failure policy (callRpc)', () => {
  it('retries ONCE on 40P01 and returns the second reply', async () => {
    const { rpc, admin } = rpcOf(deadlock, { data: { status: 'trashed', count: 2, windows: WIN }, error: null })
    expect(await commitGuardedOwnTrash(admin, trash)).toMatchObject({ ok: true, count: 2 })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('two deadlocks -> unavailable, exactly two calls', async () => {
    const { rpc, admin } = rpcOf(deadlock, deadlock)
    expect(await commitGuardedRetag(admin, retag)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('a non-deadlock error is not retried and its text never reaches the outcome', async () => {
    const { rpc, admin } = rpcOf({ data: null, error: { code: '22023', message: 'edit_sa_soundoff_guarded: raw text' } })
    const out = await commitGuardedEdit(admin, edit)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ ok: false, code: 'unavailable' })
    expect(JSON.stringify(out)).not.toContain('raw text')
  })

  it('a thrown call (network drop) is unavailable, not an unhandled rejection', async () => {
    expect(await commitGuardedEdit(rpcOf(new Error('socket hang up')).admin, edit)).toMatchObject({ ok: false, code: 'unavailable' })
  })

  it('a malformed reply (null, string) is unavailable', async () => {
    expect(await commitGuardedEdit(rpcOf({ data: null, error: null }).admin, edit)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(await commitGuardedEdit(rpcOf({ data: 'edited', error: null }).admin, edit)).toMatchObject({ ok: false, code: 'unavailable' })
  })
})

// Parity with the SQL: every status the three locked-write functions can return must map to something other than "unavailable"
// (readFileSync throws if the file is renamed, so this never silently skips).
describe('SQL status parity (migration 20261020100001)', () => {
  const sql = fs.readFileSync(MIGRATION, 'utf8')
  const section = sql.slice(sql.indexOf('-- BEGIN LOCKED WRITES'), sql.indexOf('CREATE OR REPLACE FUNCTION public.soundoff_delete_quick_repeats'))
  const statuses = new Set([...section.matchAll(/jsonb_build_object\(\s*'status',\s*'([a-z_]+)'/g)].map((m) => m[1]))

  it('finds the statuses the SQL documents', () => {
    expect([...statuses].sort()).toEqual(['conflict', 'edited', 'forbidden', 'invalid', 'one_day_off', 'retagged', 'submitted_window', 'trashed'])
  })

  it.each([['edited'], ['retagged'], ['trashed']] as const)('success status %s maps ok under its own wrapper status', (status) => {
    expect(mapRpcResult({ status, windows: [] }, status)).toMatchObject({ ok: true })
  })

  it.each(['conflict', 'invalid', 'forbidden', 'submitted_window', 'one_day_off'])('failure status %s maps to a real code, not unavailable', (status) => {
    const out = mapRpcResult({ status, periods: [], detail: null }, 'edited')
    expect(out).toMatchObject({ ok: false })
    expect((out as { code: string }).code).not.toBe('unavailable')
  })
})
