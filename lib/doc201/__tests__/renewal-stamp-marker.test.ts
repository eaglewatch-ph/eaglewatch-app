import { beforeEach, describe, expect, it, vi } from 'vitest'

// stampPendingMarker is ONE call of doc201_stamp_renewal_marker (migration 20270121100300, #2664). The pending check, the
// foreign-marker check and the write all happen in the function under the marker lock; its scenarios (late stamp after confirm /
// reject / withdraw / completed approve, foreign marker, stub insert) are proved in pgTAP section T and the sql-arms k13 arm.
// What the app owns, and what is pinned here: the call shape, the outcome mapping and the single retry on a failed call.
vi.mock('server-only', () => ({}))
const { audit } = vi.hoisted(() => ({ audit: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))

import { stampPendingMarker, stampPendingMarkerRaw, recoverPendingMarker } from '../renewal-server'

type Answer = { data?: unknown; error?: { message: string } | null } | 'throw'

function makeAdmin(answers: Answer[]) {
  const calls: Array<{ fn: string; args: unknown }> = []
  const queue = [...answers]
  const admin = {
    rpc: async (fn: string, args: unknown) => {
      calls.push({ fn, args })
      const next = queue.shift() ?? { data: null, error: null }
      if (next === 'throw') throw new Error('connection reset')
      return next
    },
  }
  return { admin, calls }
}

const ARGS = { submissionId: 'sub-1', actorUserId: 'user-1' }
const SAVE_FAILED = { error: 'Could not save the submission. Please try again.' }
const ERR = { data: null, error: { message: 'boom' } }

describe('stampPendingMarker', () => {
  it('calls the database function once with the submission and the actor', async () => {
    const { admin, calls } = makeAdmin([{ data: 'stamped', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual({ ok: true })
    expect(calls).toEqual([{ fn: 'doc201_stamp_renewal_marker', args: { p_submission: 'sub-1', p_actor: 'user-1' } }])
  })

  it.each(['stamped', 'already_stamped', 'not_pending'])('%s is ok and is not retried', async (outcome) => {
    const { admin, calls } = makeAdmin([{ data: outcome, error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
  })

  it.each(['marker_taken', 'not_found', 'something_new', null])('%s is the save error and is not retried', async (outcome) => {
    const { admin, calls } = makeAdmin([{ data: outcome, error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual(SAVE_FAILED)
    expect(calls).toHaveLength(1)
  })

  it('an error then an answer retries exactly once (a first call that committed with its response lost answers already_stamped)', async () => {
    const { admin, calls } = makeAdmin([ERR, { data: 'already_stamped', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  it('a throw then an answer retries exactly once', async () => {
    const { admin, calls } = makeAdmin(['throw', { data: 'stamped', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  it('a retry that finds the submission decided meanwhile is ok (the submit rollback deletes only a pending row)', async () => {
    const { admin } = makeAdmin([ERR, { data: 'not_pending', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual({ ok: true })
  })

  it('two failed calls are the save error, never a third call', async () => {
    const { admin, calls } = makeAdmin([ERR, ERR, { data: 'stamped', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual(SAVE_FAILED)
    expect(calls).toHaveLength(2)
  })

  it('a throw twice is the save error, never a thrown error', async () => {
    const { admin, calls } = makeAdmin(['throw', 'throw'])
    expect(await stampPendingMarker(admin, ARGS)).toEqual(SAVE_FAILED)
    expect(calls).toHaveLength(2)
  })

  it('a definitive refusal after a failed first call is the save error', async () => {
    const { admin } = makeAdmin([ERR, { data: 'marker_taken', error: null }])
    expect(await stampPendingMarker(admin, ARGS)).toEqual(SAVE_FAILED)
  })
})

// The raw variant exists for the undo paths (R4b): they must tell a repair (stamped / already_stamped) from a row that is gone or taken, which
// stampPendingMarker collapses into ok / error. Same call shape and the same single retry.
describe('stampPendingMarkerRaw', () => {
  it.each(['stamped', 'already_stamped', 'not_pending', 'not_found', 'marker_taken'])('returns the database answer %s as is', async (outcome) => {
    const { admin, calls } = makeAdmin([{ data: outcome, error: null }])
    expect(await stampPendingMarkerRaw(admin, ARGS)).toBe(outcome)
    expect(calls).toEqual([{ fn: 'doc201_stamp_renewal_marker', args: { p_submission: 'sub-1', p_actor: 'user-1' } }])
  })

  it('an unknown answer is failed; an error then an answer retries once; two failures are failed', async () => {
    expect(await stampPendingMarkerRaw(makeAdmin([{ data: 'something_new', error: null }]).admin, ARGS)).toBe('failed')
    const retried = makeAdmin([ERR, { data: 'already_stamped', error: null }])
    expect(await stampPendingMarkerRaw(retried.admin, ARGS)).toBe('already_stamped')
    expect(retried.calls).toHaveLength(2)
    const twice = makeAdmin(['throw', ERR])
    expect(await stampPendingMarkerRaw(twice.admin, ARGS)).toBe('failed')
    expect(twice.calls).toHaveLength(2)
  })
})

// Catches: a recovery that repairs a marker silently (no trace of why a submission got its marker back), or one that logs free text / says
// nothing when the repair could not be made (a pending row left without its marker, found by nobody).
describe('recoverPendingMarker', () => {
  beforeEach(() => { audit.mockReset(); audit.mockResolvedValue(undefined) })

  it.each(['stamped', 'already_stamped'])('%s: one constant audit event with the submission id only, and the outcome is returned', async (outcome) => {
    const { admin } = makeAdmin([{ data: outcome, error: null }])
    expect(await recoverPendingMarker(admin, ARGS)).toBe(outcome)
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith({ action: 'doc201_renewal.recovered', resourceType: 'doc201_renewal_submissions', resourceId: 'sub-1' })
  })

  it.each(['failed', 'not_found', 'marker_taken'] as const)('%s: a constant log with the submission id, no audit event', async (outcome) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const answers: Answer[] = outcome === 'failed' ? [ERR, ERR] : [{ data: outcome, error: null }]
    expect(await recoverPendingMarker(makeAdmin(answers).admin, ARGS)).toBe(outcome)
    expect(log).toHaveBeenCalledWith('[doc201] renewal marker recovery did not repair', { submissionId: 'sub-1', status: outcome })
    expect(audit).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('not_pending: nothing to repair, nothing logged or audited', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await recoverPendingMarker(makeAdmin([{ data: 'not_pending', error: null }]).admin, ARGS)).toBe('not_pending')
    expect(audit).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('an audit failure never changes the outcome', async () => {
    audit.mockRejectedValue(new Error('audit down'))
    expect(await recoverPendingMarker(makeAdmin([{ data: 'stamped', error: null }]).admin, ARGS)).toBe('stamped')
  })
})
