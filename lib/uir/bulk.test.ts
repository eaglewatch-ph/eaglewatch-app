import { describe, it, expect } from 'vitest'
import {
  BULK_CAP,
  buildUirStatusPatch,
  isLegalUirTransition,
  partitionUirBulk,
  updateUirsOneStatementEach,
  UIR_WRITE_WAVE,
  type UirBulkRow,
} from './bulk'

const NOW = '2026-06-20T08:00:00.000Z'
const ACTOR = 'actor-uuid'

describe('BULK_CAP', () => {
  it('is 200', () => expect(BULK_CAP).toBe(200))
})

describe('buildUirStatusPatch', () => {
  it('approved sets reviewer + approver + timestamps', () => {
    const { patch, error } = buildUirStatusPatch('approved', ACTOR, { now: NOW })
    expect(error).toBeUndefined()
    expect(patch).toMatchObject({
      review_status: 'approved', reviewed_at: NOW,
      reviewer_id: ACTOR, approved_by: ACTOR, approved_at: NOW, reviewer_notes: null,
    })
  })

  it('for_revision carries reviewer notes', () => {
    const { patch } = buildUirStatusPatch('for_revision', ACTOR, { now: NOW, reviewerNotes: 'fix photo' })
    expect(patch).toMatchObject({ review_status: 'for_revision', reviewer_id: ACTOR, reviewer_notes: 'fix photo' })
  })

  it('rejected requires a non-empty reason', () => {
    expect(buildUirStatusPatch('rejected', ACTOR, { now: NOW }).error).toBe('Rejection reason is required.')
    expect(buildUirStatusPatch('rejected', ACTOR, { now: NOW, rejectionReason: '   ' }).error).toBe('Rejection reason is required.')
  })

  it('rejected trims the reason and stamps rejecter', () => {
    const { patch } = buildUirStatusPatch('rejected', ACTOR, { now: NOW, rejectionReason: '  blurry  ' })
    expect(patch).toMatchObject({ review_status: 'rejected', rejected_by: ACTOR, rejected_at: NOW, rejection_reason: 'blurry' })
  })

  it('pending clears all reviewer/approver/rejection fields', () => {
    const { patch } = buildUirStatusPatch('pending', ACTOR, { now: NOW })
    expect(patch).toMatchObject({
      review_status: 'pending', reviewed_at: null, reviewer_id: null, reviewer_notes: null,
      approved_by: null, approved_at: null, rejected_by: null, rejected_at: null, rejection_reason: null,
    })
  })
})

describe('isLegalUirTransition', () => {
  it('allows the queue review transitions', () => {
    expect(isLegalUirTransition('pending', 'approved')).toBe(true)
    expect(isLegalUirTransition('pending', 'for_revision')).toBe(true)
    expect(isLegalUirTransition('pending', 'rejected')).toBe(true)
    expect(isLegalUirTransition('for_revision', 'approved')).toBe(true)
    expect(isLegalUirTransition('for_revision', 'pending')).toBe(true)
    expect(isLegalUirTransition('for_revision', 'for_revision')).toBe(true) // re-issue revision note
    expect(isLegalUirTransition('rejected', 'pending')).toBe(true)
    expect(isLegalUirTransition('approved', 'pending')).toBe(true)
  })
  it('rejects no-op + unknown transitions', () => {
    expect(isLegalUirTransition('approved', 'approved')).toBe(false)
    expect(isLegalUirTransition('rejected', 'approved')).toBe(false)
    expect(isLegalUirTransition('garbage', 'pending')).toBe(false)
  })
})

describe('partitionUirBulk', () => {
  const rows: UirBulkRow[] = [
    { id: 'a', store_id: 's1', detachment_id: null, review_status: 'pending' },
    { id: 'b', store_id: 's2', detachment_id: null, review_status: 'pending' },     // no access
    { id: 'c', store_id: 's1', detachment_id: null, review_status: 'approved' },    // stale → illegal for approve
  ]
  const canAccess = (s: string | null) => s === 's1'

  it('splits updatable vs skipped by access + legality', () => {
    const { updatable, skipped } = partitionUirBulk(rows, 'approved', (s) => canAccess(s))
    expect(updatable).toEqual(['a'])
    expect(skipped).toEqual([
      { id: 'b', reason: 'no_access' },
      { id: 'c', reason: 'illegal' },
    ])
  })
})

describe('updateUirsOneStatementEach', () => {
  const ok = async (id: string) => ({ value: id.toUpperCase(), error: null as string | null })

  it('runs ids ascending and de-duplicated, one statement each', async () => {
    const seen: string[] = []
    const r = await updateUirsOneStatementEach(['c', 'a', 'b', 'a'], async (id) => { seen.push(id); return ok(id) }, 1)
    expect(seen).toEqual(['a', 'b', 'c'])
    expect(r.done.map((d) => d.id)).toEqual(['a', 'b', 'c'])
    expect(r.error).toBeNull()
  })

  it('never has more than a wave in flight and waits for a wave before starting the next', async () => {
    let inFlight = 0
    let max = 0
    const ids = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0'))
    const r = await updateUirsOneStatementEach(ids, async (id) => {
      inFlight++; max = Math.max(max, inFlight)
      await new Promise((res) => setTimeout(res, 2))
      inFlight--
      return ok(id)
    })
    expect(max).toBe(UIR_WRITE_WAVE)
    expect(r.done).toHaveLength(20)
  })

  it('stops after the wave with an error, reports its successes and the first error in id order', async () => {
    const seen: string[] = []
    const ids = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
    const r = await updateUirsOneStatementEach(ids, async (id) => {
      seen.push(id)
      return id === '09' || id === '12' ? { value: '', error: `boom ${id}` } : ok(id)
    })
    expect(seen).toHaveLength(16)                       // waves 1 and 2 ran, wave 3 did not
    expect(r.error).toBe('boom 09')
    expect(r.done.map((d) => d.id)).toEqual(ids.slice(0, 16).filter((id) => id !== '09' && id !== '12'))
  })
})
