import { describe, it, expect } from 'vitest'
import { parseMovementRecordsParams, MOVEMENT_DEFAULT_PAGE_SIZE } from './records-params'

describe('parseMovementRecordsParams', () => {
  it('parses unprefixed admin params with defaults', () => {
    const p = parseMovementRecordsParams({ q: ' jaro ', type: 'on_sick_leave', page: '3', pageSize: '100', sort: 'guard:asc' })
    expect(p).toMatchObject({ q: 'jaro', type: 'on_sick_leave', page: 3, pageSize: 100, sort: { key: 'guard', dir: 'asc' } })
  })
  it('falls back on junk page/pageSize/sort', () => {
    const p = parseMovementRecordsParams({ page: '-2', pageSize: '33', sort: 'guard:sideways' })
    expect(p).toMatchObject({ page: 1, pageSize: MOVEMENT_DEFAULT_PAGE_SIZE, sort: null })
  })
  it('reads prefixed params and ignores foreign ones', () => {
    const p = parseMovementRecordsParams(
      { mv_q: 'x', mv_status: 'pending', mv_page: '2', rq_q: 'y', q: 'z' }, 'mv_', 25)
    expect(p).toMatchObject({ q: 'x', status: 'pending', page: 2, pageSize: 25 })
  })
  it('parses trainingGap as a strict boolean toggle, unprefixed and prefixed', () => {
    expect(parseMovementRecordsParams({ trainingGap: '1' }).trainingGap).toBe(true)
    expect(parseMovementRecordsParams({}).trainingGap).toBe(false)
    expect(parseMovementRecordsParams({ trainingGap: 'true' }).trainingGap).toBe(false)
    expect(parseMovementRecordsParams({ trainingGap: '1' }, 'mv_').trainingGap).toBe(false)
    expect(parseMovementRecordsParams({ mv_trainingGap: '1' }, 'mv_').trainingGap).toBe(true)
  })
})
