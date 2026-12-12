import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ownTrashSoundoffs: per SA -> engine check -> trash_own_sa_soundoffs_guarded. The REAL commitGuardedOwnTrash / callRpc / status mapper run
// over a stubbed `admin.rpc`; the canonical read + engine verdict (guard-prepare) is scripted.
const prepare = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: (...a: unknown[]) => prepare(...a) }))
const trashedByActor = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/guarded-trash', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/guarded-trash')>()),
  trashedByActor: (...a: unknown[]) => trashedByActor(...a),
}))

import { ownTrashSoundoffs } from '@/lib/sa-payroll/corrections/own-trash'
import { ADMIN_TRASH_UNCONFIRMED } from '@/lib/sa-payroll/corrections/admin-trash'
import { guardedChangeRefusalMessage, ownSubmittedChangeMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

const row = (id: string, sa = 'sa1', at = '2026-05-10T03:00:00Z') => ({ id, sa_id: sa, submitted_at: at })
const trashed = (n: number) => ({ data: { status: 'trashed', count: n, windows: [] }, error: null })
const rpcOf = (...replies: unknown[]) => {
  const rpc = vi.fn()
  for (const r of replies) rpc.mockImplementationOnce(() => Promise.resolve(r))
  return { rpc, admin: { rpc } as never }
}

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp', ts: ['2026-05-10T03:00:00Z'] })
  trashedByActor.mockReset()
})
afterEach(() => { errSpy.mockRestore() })

describe('ownTrashSoundoffs', () => {
  it('judges the whole set as one trash_many change, then calls the own-Trash RPC with the actor, SA, ids, fingerprint and instants', async () => {
    const { rpc, admin } = rpcOf(trashed(2))
    expect(await ownTrashSoundoffs(admin, 'me', [row('a'), row('b')])).toEqual({ ok: true, count: 2, movedIds: ['a', 'b'] })
    expect(prepare).toHaveBeenCalledWith(admin, expect.objectContaining({ saId: 'sa1', change: { kind: 'trash_many', ids: ['a', 'b'] } }))
    expect(rpc).toHaveBeenCalledWith('trash_own_sa_soundoffs_guarded', {
      p_actor: 'me', p_sa_id: 'sa1', p_ids: ['a', 'b'], p_expected_fingerprint: 'fp', p_ts: ['2026-05-10T03:00:00Z'],
    })
  })

  it('ENGINE REFUSAL: would_break_duty with the kinds, the RPC is never called, nothing moved', async () => {
    prepare.mockResolvedValue({ ok: false, reason: 'engine', error: guardedChangeRefusalMessage(['orphan_end']), kinds: ['orphan_end'] })
    const { rpc, admin } = rpcOf()
    expect(await ownTrashSoundoffs(admin, 'me', [row('a')])).toMatchObject({ ok: false, code: 'would_break_duty', kinds: ['orphan_end'], trashed: 0, movedIds: [] })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an unreadable canonical set -> trash_failed, the RPC is never called', async () => {
    prepare.mockResolvedValue({ ok: false, reason: 'read_failed', error: 'x' })
    const { rpc, admin } = rpcOf()
    expect(await ownTrashSoundoffs(admin, 'me', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('submitted_window -> payroll_submitted with the codes and the own copy (Withdraw submission)', async () => {
    const { admin } = rpcOf({ data: { status: 'submitted_window', periods: ['0926'] }, error: null })
    expect(await ownTrashSoundoffs(admin, 'me', [row('a')])).toMatchObject({
      ok: false, code: 'payroll_submitted', periods: ['0926'], error: ownSubmittedChangeMessage('0926'),
    })
  })

  it.each([
    [{ status: 'conflict', detail: 'sound-offs changed' }, 'Sound-offs changed'],
    [{ status: 'invalid', detail: 'ids' }, 'no longer be changed'],
    [{ status: 'forbidden' }, "don't have permission"],
  ])('%j -> trash_failed with fixed copy "%s"', async (reply, fragment) => {
    const { admin } = rpcOf({ data: reply, error: null })
    expect(await ownTrashSoundoffs(admin, 'me', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: expect.stringContaining(fragment) })
  })

  it('one RPC per SA: a later SA refused keeps the earlier SA\'s trash committed and says so', async () => {
    const { rpc, admin } = rpcOf(trashed(1), { data: { status: 'submitted_window', periods: ['0926'] }, error: null })
    const out = await ownTrashSoundoffs(admin, 'me', [row('a', 'saA'), row('b', 'saB')])
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(out).toMatchObject({ ok: false, code: 'payroll_submitted', trashed: 1, movedIds: ['a'], error: expect.stringContaining('1 sound-off was already moved to Trash first.') })
  })

  it('an AMBIGUOUS reply (rpc error) is re-read: done -> counted, anything else -> the unconfirmed sentence', async () => {
    const err = { data: null, error: { code: '57014', message: 'canceling' } }
    trashedByActor.mockResolvedValueOnce('done')
    expect(await ownTrashSoundoffs(rpcOf(err).admin, 'me', [row('a')])).toEqual({ ok: true, count: 1, movedIds: ['a'] })
    trashedByActor.mockResolvedValueOnce('not_done')
    expect(await ownTrashSoundoffs(rpcOf(err).admin, 'me', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_UNCONFIRMED })
    trashedByActor.mockResolvedValueOnce('unknown')
    expect(await ownTrashSoundoffs(rpcOf(err).admin, 'me', [row('a')])).toMatchObject({ ok: false, code: 'trash_failed', error: ADMIN_TRASH_UNCONFIRMED })
  })

  it('retries ONCE on a deadlock', async () => {
    const { rpc, admin } = rpcOf({ data: null, error: { code: '40P01', message: 'deadlock detected' } }, trashed(1))
    expect(await ownTrashSoundoffs(admin, 'me', [row('a')])).toEqual({ ok: true, count: 1, movedIds: ['a'] })
    expect(rpc).toHaveBeenCalledTimes(2)
  })
})
