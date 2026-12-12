import { describe, it, expect } from 'vitest'
import { isMissingCreatedAtColumn, makeStampSource, withFreshCreatedAt } from '../lib/e2e-seed-created-at.mjs'

const STAMP = '2026-11-04T10:00:00.000Z'

describe('withFreshCreatedAt', () => {
  it('adds created_at to rows that have none', () => {
    expect(withFreshCreatedAt([{ id: 'a' }, { id: 'b' }], { hasCreatedAt: true, stamp: STAMP })).toEqual([
      { id: 'a', created_at: STAMP },
      { id: 'b', created_at: STAMP },
    ])
  })
  it('keeps an explicit created_at, row by row', () => {
    const old = '2020-01-01T00:00:00.000Z'
    expect(withFreshCreatedAt([{ id: 'a', created_at: old }, { id: 'b' }], { hasCreatedAt: true, stamp: STAMP })).toEqual([
      { id: 'a', created_at: old },
      { id: 'b', created_at: STAMP },
    ])
  })
  it('leaves a table without a created_at column untouched', () => {
    const rows = [{ id: 'a' }]
    expect(withFreshCreatedAt(rows, { hasCreatedAt: false, stamp: STAMP })).toEqual([{ id: 'a' }])
  })
  it('leaves rows untouched with the keepCreatedAt opt-out', () => {
    expect(withFreshCreatedAt([{ id: 'a' }], { hasCreatedAt: true, stamp: STAMP, keepCreatedAt: true })).toEqual([{ id: 'a' }])
  })
  it('does not mutate its input', () => {
    const rows = [{ id: 'a' }]
    withFreshCreatedAt(rows, { hasCreatedAt: true, stamp: STAMP })
    expect(rows).toEqual([{ id: 'a' }])
  })
})

describe('makeStampSource', () => {
  it('takes the clock reading per call and stays strictly increasing within one millisecond', () => {
    const next = makeStampSource(() => 1_000)
    const [a, b, c] = [next(), next(), next()]
    expect(a).toBe(new Date(1_000).toISOString())
    expect(new Date(b).getTime()).toBe(1_001)
    expect(new Date(c).getTime()).toBe(1_002)
  })
  it('follows the clock when it moves forward', () => {
    let t = 1_000
    const next = makeStampSource(() => t)
    next()
    t = 5_000
    expect(next()).toBe(new Date(5_000).toISOString())
  })
})

describe('isMissingCreatedAtColumn', () => {
  it('recognises the missing-column error', () => {
    expect(isMissingCreatedAtColumn({ code: '42703', message: 'column demand_snapshots.created_at does not exist' })).toBe(true)
    expect(isMissingCreatedAtColumn({ message: 'column x.created_at does not exist' })).toBe(true)
  })
  it('treats no error and other errors as "column present / not our business"', () => {
    expect(isMissingCreatedAtColumn(null)).toBe(false)
    expect(isMissingCreatedAtColumn({ code: '42P01', message: 'relation "x" does not exist' })).toBe(false)
  })
})
