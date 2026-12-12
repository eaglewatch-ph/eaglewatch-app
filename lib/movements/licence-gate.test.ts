import { describe, expect, it } from 'vitest'
import {
  LICENCE_CHECK_FAILED_MESSAGE,
  LICENCE_UNDO_REFUSED_MESSAGE,
  licenceBlockMessage,
  licenceBulkSkippedMessage,
  normalizeLicenceReason,
  parseLicenceConflict,
  precheckLicencePosting,
} from '@/lib/movements/licence-gate'
import { mapCommitResult } from '@/lib/movements/status-transitions'
import { mapReturnBorrowedResult } from '@/lib/movements/return-borrowed'
import { mapRestoreReply } from '@/lib/movements/restore-reply'

const unprovable = (over: Record<string, unknown> = {}) => ({
  status: 'conflict', reason: 'licence_unprovable', licence_state: 'expired', licence_expiry_date: '2026-03-05', can_override: true, ...over,
})

describe('the fixed licence sentences (the trigger\'s own text, so a screen and a raised EWL01 read the same)', () => {
  it('words the refusal exactly', () => {
    expect(licenceBlockMessage('expired', '2026-03-05')).toBe('Licence expired on 5 Mar 2026')
    expect(licenceBlockMessage('missing', null)).toBe('No licence expiry date on file')
    // an expired state whose date did not arrive must not print "on null"
    expect(licenceBlockMessage('expired', null)).toBe('No licence expiry date on file')
  })
  it('the undo sentence points at the reason', () => {
    expect(LICENCE_UNDO_REFUSED_MESSAGE).toBe(
      "This person's security licence is expired and this cannot be undone automatically. A Deployment editor can undo it by giving a reason.",
    )
  })
  it('a blank reason is never forwarded (an empty reason reaching the RPC as a value)', () => {
    expect(normalizeLicenceReason('   ')).toBeUndefined()
    expect(normalizeLicenceReason(null)).toBeUndefined()
    expect(normalizeLicenceReason('  renewal filed ')).toBe('renewal filed')
  })
  it('the bulk toast counts only undone rows and names the skipped ones', () => {
    expect(licenceBulkSkippedMessage(3, 2)).toBe(
      "3 undone, 2 left as they are: the person's security licence is expired and the undo cannot be proven. A Deployment editor can undo them by giving a reason.",
    )
  })
})

describe('precheckLicencePosting', () => {
  const client = (reply: unknown) => ({ rpc: async () => reply as never })
  it('reads the documented reply: blocked only when it is a posting of an expired / missing person; enforced only in enforce mode', async () => {
    const r = await precheckLicencePosting(
      client({ data: { mode: 'enforce', posting: true, state: 'missing', licence_expiry_date: null, can_override: true }, error: null }), 'g1', { status: 'on_duty' })
    expect(r).toEqual({ ok: true, check: { mode: 'enforce', posting: true, state: 'missing', date: null, canOverride: true, blocked: true, enforced: true } })
    const off = await precheckLicencePosting(
      client({ data: { mode: 'enforce', posting: false, state: 'expired', licence_expiry_date: '2026-01-01', can_override: false }, error: null }), 'g1', { status: 'reserve' })
    expect(off.ok && off.check.blocked).toBe(false) // taking someone off duty is never blocked
  })
  it('a failed, thrown or unrecognisable check fails CLOSED, never "not blocked"', async () => {
    for (const c of [client({ data: null, error: { code: '57014' } }), client(null), { rpc: async () => { throw new Error('x') } }, client({ data: { state: 'valid' }, error: null })]) {
      expect(await precheckLicencePosting(c as never, 'g1', {})).toEqual({ ok: false, message: LICENCE_CHECK_FAILED_MESSAGE })
    }
  })
})

describe('reading the writers\' replies', () => {
  it('parseLicenceConflict reads both licence conflicts and nothing else', () => {
    expect(parseLicenceConflict(unprovable())).toEqual({ kind: 'unprovable', info: { state: 'expired', date: '2026-03-05', canOverride: true } })
    expect(parseLicenceConflict({ status: 'conflict', reason: 'licence_blocked', licence_state: 'missing', licence_expiry_date: null, can_override: false }))
      .toEqual({ kind: 'blocked', info: { state: 'missing', date: null, canOverride: false } })
    expect(parseLicenceConflict({ status: 'conflict', reason: 'store_closed' })).toBeNull()
  })

  it('mapCommitResult: a licence_unprovable revert reply is a licence outcome with the box flag, not the generic conflict [an unknown conflict reason falling back to "concurrent update"]', () => {
    const out = mapCommitResult({ data: unprovable(), error: null, status: 200 }, { reverting: true })
    expect(out).toEqual({ kind: 'licence', unprovable: true, info: { state: 'expired', date: '2026-03-05', canOverride: true }, message: LICENCE_UNDO_REFUSED_MESSAGE })
    expect(mapCommitResult({ data: { status: 'conflict', reason: 'something_new' }, error: null, status: 200 })).toEqual({ kind: 'conflict' })
  })
  it('mapCommitResult: a RAISED EWL01 on a revert is the fixed undo sentence, not the generic refusal [mislabelled refusal]', () => {
    const out = mapCommitResult({ data: null, error: { code: 'EWL01', message: 'Licence expired on 5 Mar 2026' }, status: 400 }, { reverting: true })
    expect(out).toEqual({ kind: 'licence', unprovable: true, info: null, message: LICENCE_UNDO_REFUSED_MESSAGE })
    const apply = mapCommitResult({ data: null, error: { code: 'EWL01', message: 'Licence expired on 5 Mar 2026' }, status: 400 }, { reverting: false })
    expect(apply).toMatchObject({ kind: 'licence', unprovable: false, message: 'Licence expired on 5 Mar 2026' })
  })
  it('return-borrowed and the request-revert reader map the unprovable reply and a raised EWL01', () => {
    expect(mapReturnBorrowedResult({ data: unprovable(), error: null, status: 200 })).toMatchObject({ kind: 'licence', info: { canOverride: true } })
    expect(mapReturnBorrowedResult({ data: null, error: { code: 'EWL01', message: 'x' }, status: 400 })).toMatchObject({ kind: 'licence', info: null })
    expect(mapRestoreReply({ data: unprovable({ can_override: false }), error: null, status: 200 })).toEqual({ kind: 'licence', info: { state: 'expired', date: '2026-03-05', canOverride: false } })
    expect(mapRestoreReply({ data: null, error: { code: 'EWL01', message: 'x' }, status: 400 })).toEqual({ kind: 'licence', info: null })
  })
})
