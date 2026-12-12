import { describe, it, expect } from 'vitest'
import { parseRequestRecordsParams, REQUEST_DEFAULT_PAGE_SIZE } from './records-params'

describe('parseRequestRecordsParams', () => {
  it('parses unprefixed params with defaults', () => {
    const p = parseRequestRecordsParams({ q: ' jaro ', type: 'vacation_leave', page: '3', pageSize: '100', sort: 'guard:asc' })
    expect(p).toMatchObject({ q: 'jaro', type: 'vacation_leave', page: 3, pageSize: 100, sort: { key: 'guard', dir: 'asc' } })
  })
  it('falls back on junk page/pageSize/sort', () => {
    const p = parseRequestRecordsParams({ page: '-2', pageSize: '33', sort: 'guard:sideways' })
    expect(p).toMatchObject({ page: 1, pageSize: REQUEST_DEFAULT_PAGE_SIZE, sort: null })
  })
  it('reads prefixed params and ignores foreign ones', () => {
    const p = parseRequestRecordsParams(
      { rq_q: 'x', rq_status: 'pending', rq_page: '2', mv_q: 'y', q: 'z' }, 'rq_', 25)
    expect(p).toMatchObject({ q: 'x', status: 'pending', page: 2, pageSize: 25 })
  })
})
