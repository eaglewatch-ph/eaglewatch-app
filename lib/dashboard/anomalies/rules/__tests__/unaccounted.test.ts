import { describe, it, expect } from 'vitest'
import { summarizeOverdue } from '../unaccounted'

describe('summarizeOverdue', () => {
  it('counts rows and is danger when any exist', () => {
    expect(summarizeOverdue([{ id: 'm1' }, { id: 'm2' }])).toEqual({ count: 2, severity: 'danger' })
  })
  it('is ok with zero rows', () => {
    expect(summarizeOverdue([])).toEqual({ count: 0, severity: 'ok' })
  })
})
