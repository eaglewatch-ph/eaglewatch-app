import { describe, it, expect } from 'vitest'
import { rosterRowActions } from './row-actions'

describe('rosterRowActions', () => {
  it('On Duty + supervisor → File movement, File request, and Movements & Requests history', () => {
    const items = rosterRowActions({ section: 'on_duty', isAdmin: false, canFileMovement: true })
    expect(items.map((i) => i.key)).toEqual(['movement', 'request', 'history'])
  })

  it('On Duty + admin → File movement, File request, and Movements & Requests history (admins file via the same shortcut)', () => {
    const items = rosterRowActions({ section: 'on_duty', isAdmin: true, canFileMovement: true })
    expect(items.map((i) => i.key)).toEqual(['movement', 'request', 'history'])
  })

  it('Out Guards (on_leave) + supervisor → File movement + history (no new-request types for out guards)', () => {
    const items = rosterRowActions({ section: 'on_leave', isAdmin: false, canFileMovement: true })
    expect(items.map((i) => i.key)).toEqual(['movement', 'history'])
  })

  it('Permanent Out + supervisor without movement rights → history only', () => {
    const items = rosterRowActions({ section: 'out', isAdmin: false, canFileMovement: false })
    expect(items.map((i) => i.key)).toEqual(['history'])
  })

  it('Permanent Out + admin (movement allowed) → File movement + history', () => {
    const items = rosterRowActions({ section: 'out', isAdmin: true, canFileMovement: true })
    expect(items.map((i) => i.key)).toEqual(['movement', 'history'])
  })

  it('labels are user-facing', () => {
    const items = rosterRowActions({ section: 'on_duty', isAdmin: false, canFileMovement: true })
    expect(items.find((i) => i.key === 'movement')?.label).toBe('File movement')
    expect(items.find((i) => i.key === 'request')?.label).toBe('File request')
    expect(items.find((i) => i.key === 'history')?.label).toBe('Movements & Requests')
  })
})
