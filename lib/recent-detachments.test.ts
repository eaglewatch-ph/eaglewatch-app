/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { getRecentDetachments, pushRecentDetachment } from './recent-detachments'

beforeEach(() => localStorage.clear())

describe('recent-detachments', () => {
  it('returns empty when none', () => expect(getRecentDetachments('k')).toEqual([]))

  it('pushes newest-first and dedupes', () => {
    pushRecentDetachment('k', { id: '1', name: 'A' })
    pushRecentDetachment('k', { id: '2', name: 'B' })
    pushRecentDetachment('k', { id: '1', name: 'A' })
    expect(getRecentDetachments('k').map((d) => d.id)).toEqual(['1', '2'])
  })

  it('caps at 6', () => {
    for (let i = 0; i < 9; i++) pushRecentDetachment('k', { id: String(i), name: String(i) })
    expect(getRecentDetachments('k')).toHaveLength(6)
  })

  it('keys are independent', () => {
    pushRecentDetachment('a', { id: '1', name: 'A' })
    pushRecentDetachment('b', { id: '2', name: 'B' })
    expect(getRecentDetachments('a').map((d) => d.id)).toEqual(['1'])
    expect(getRecentDetachments('b').map((d) => d.id)).toEqual(['2'])
  })

  it('persists status', () => {
    pushRecentDetachment('k', { id: '1', name: 'Alpha', status: 'operational' })
    expect(getRecentDetachments('k')[0].status).toBe('operational')
  })
})
