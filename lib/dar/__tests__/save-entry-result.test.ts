import { describe, it, expect } from 'vitest'
import {
  resultFromRpcRow,
  firstRow,
  toSnapshot,
  type DarSaveRpcRow,
} from '../save-entry-result'

// A successful save, as dar_save_entry_locked returns it after 20260911090000.
const saved: DarSaveRpcRow = {
  updated_at: '2026-09-04T04:32:47.254317+00:00',
  conflict: false,
  guard_id: '770944fe-32c5-4661-93ce-ded26293a319',
  status_code: 'present',
  time_in: '2026-09-04T14:04:00+00:00',
  time_out: null,
  unmanned_reason: null,
}

// The same call arm that ran ~100x/second for six days: a stale lock against a
// row that has moved on. It used to be a 40001 that rolled the transaction back.
const conflicted: DarSaveRpcRow = { ...saved, conflict: true, status_code: 'VL' }

describe('lib/dar/save-entry-result firstRow', () => {
  it('reads the first row of an array (the RETURNS TABLE shape)', () => {
    expect(firstRow([saved, { ...saved, status_code: 'ignored' }])?.status_code).toBe('present')
  })

  it('tolerates a bare object', () => {
    expect(firstRow(saved)?.status_code).toBe('present')
  })

  it('is null for an empty array, null and undefined', () => {
    expect(firstRow([])).toBeNull()
    expect(firstRow(null)).toBeNull()
    expect(firstRow(undefined)).toBeNull()
  })
})

describe('lib/dar/save-entry-result toSnapshot', () => {
  it('maps the wire row onto the camelCase snapshot the card re-arms from', () => {
    expect(toSnapshot(conflicted)).toEqual({
      updatedAt: '2026-09-04T04:32:47.254317+00:00',
      guardId: '770944fe-32c5-4661-93ce-ded26293a319',
      statusCode: 'VL',
      timeIn: '2026-09-04T14:04:00+00:00',
      timeOut: null,
      unmannedReason: null,
    })
  })

  it('is null without a lock value — there would be nothing to re-arm from', () => {
    expect(toSnapshot({ ...conflicted, updated_at: null })).toBeNull()
  })

  it('normalises a missing guard to null rather than undefined', () => {
    expect(toSnapshot({ updated_at: 'x' })).toEqual({
      updatedAt: 'x',
      guardId: null,
      statusCode: '',
      timeIn: null,
      timeOut: null,
      unmannedReason: null,
    })
  })
})

describe('lib/dar/save-entry-result resultFromRpcRow', () => {
  it('a clean save is ok, and carries the lock forward', () => {
    const r = resultFromRpcRow([saved], false)
    expect(r).toEqual({ ok: true, updatedAt: '2026-09-04T04:32:47.254317+00:00', isLate: false })
  })

  it('passes isLate through untouched', () => {
    expect(resultFromRpcRow([saved], true)).toMatchObject({ ok: true, isLate: true })
  })

  it('a conflict is NOT ok, and hands back the row as the server holds it', () => {
    const r = resultFromRpcRow([conflicted], false)
    expect(r.ok).toBeUndefined()
    expect(r).toMatchObject({
      conflict: true,
      current: { updatedAt: '2026-09-04T04:32:47.254317+00:00', statusCode: 'VL' },
    })
  })

  // The bug this file exists to prevent. A conflict now looks like a success on
  // the wire — same 200, same populated updated_at — so anything softer than an
  // exact `=== true` test could read it as a clean save and report "saved" for a
  // write that never happened, adopting the other writer's timestamp as our own.
  it('never reports a conflict as a successful save', () => {
    expect(resultFromRpcRow([conflicted], false).ok).not.toBe(true)
  })

  // ...and the mirror: `conflict` must be strictly true to BE a conflict, so a
  // null/absent column from an older deployed function cannot manufacture one.
  it('an absent or null conflict column is not a conflict', () => {
    expect(resultFromRpcRow([{ updated_at: 'x' }], false)).toEqual({
      ok: true, updatedAt: 'x', isLate: false,
    })
    expect(resultFromRpcRow([{ updated_at: 'x', conflict: null }], false)).toMatchObject({ ok: true })
  })

  it('a truthy-but-not-true conflict value is not trusted into a save', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = resultFromRpcRow([{ ...saved, conflict: 'true' as any }], false)
    expect(r).toMatchObject({ ok: true })
  })

  it('a conflict with no readable lock falls back to the reload advice', () => {
    const r = resultFromRpcRow([{ conflict: true, status_code: 'VL' }], false)
    expect(r).toEqual({ error: 'Another user updated this row. Please reload.', conflict: true })
    // No `current`: the card's recovery loop breaks on that and shows the banner
    // instead of replaying against a lock we invented.
    expect((r as { current?: unknown }).current).toBeUndefined()
  })

  it('no row at all is an error, not a silent success', () => {
    expect(resultFromRpcRow([], false)).toEqual({ error: 'Could not save this post. Reload the page and try again.' })
    expect(resultFromRpcRow(null, false)).toEqual({ error: 'Could not save this post. Reload the page and try again.' })
  })

  it('a row with neither conflict nor updated_at is an error', () => {
    expect(resultFromRpcRow([{ conflict: false }], false)).toEqual({
      error: 'Could not save this post. Reload the page and try again.',
    })
  })
})
