import { describe, expect, it } from 'vitest'
import { approvalSnapshotOf, parseApprovalSnapshot } from './approval-snapshot'

describe('approvalSnapshotOf', () => {
  it("copies the raw columns: '' stays '', a missing end_date / reason becomes null", () => {
    expect(approvalSnapshotOf({ start_date: '2030-01-01', end_date: null, reason: '' })).toEqual({ start_date: '2030-01-01', end_date: null, reason: '' })
    expect(approvalSnapshotOf({ start_date: '2030-01-01' })).toEqual({ start_date: '2030-01-01', end_date: null, reason: null })
  })
})

describe('parseApprovalSnapshot', () => {
  const ok = { start_date: '2030-01-01', end_date: '2030-01-05', reason: 'x' }

  it.each([
    ['full', ok],
    ['null end_date + null reason', { start_date: '2030-01-01', end_date: null, reason: null }],
    ["empty reason ('' is a value)", { start_date: '2030-01-01', end_date: null, reason: '' }],
  ])('accepts %s', (_n, v) => { expect(parseApprovalSnapshot(v)).toEqual(v) })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an array', []],
    ['a string', '2030-01-01'],
    ['a missing key', { start_date: '2030-01-01', end_date: null }],
    ['an extra key', { ...ok, id: 'x' }],
    ['a null start_date', { ...ok, start_date: null }],
    ['a malformed start_date', { ...ok, start_date: '1/1/2030' }],
    ['a malformed end_date', { ...ok, end_date: '2030-1-5' }],
    ['a date-time end_date', { ...ok, end_date: '2030-01-05T00:00:00Z' }],
    ['a numeric reason', { ...ok, reason: 5 }],
    ['an undefined reason', { start_date: '2030-01-01', end_date: null, reason: undefined }],
  ])('refuses %s', (_n, v) => { expect(parseApprovalSnapshot(v)).toBeNull() })
})
