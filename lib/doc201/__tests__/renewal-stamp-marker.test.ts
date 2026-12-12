import { describe, expect, it, vi } from 'vitest'

// stampPendingMarker is ONE call of doc201_stamp_renewal_marker (migration 20270121100300, #2664). The pending check, the
// foreign-marker check and the write all happen in the function under the marker lock; its scenarios (late stamp after confirm /
// reject / withdraw / completed approve, foreign marker, stub insert) are proved in pgTAP section T and the sql-arms k13 arm.
// What the app owns, and what is pinned here: the call shape, the outcome mapping and the single retry on a failed call.
vi.mock('server-only', () => ({}))

import { stampPendingMarker } from '../renewal-server'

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
