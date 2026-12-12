// lib/critical-incidents/owner.test.ts
import { describe, it, expect } from 'vitest'
import { ownerLabel, assignMode, uirsBeforeWindow } from './owner'

describe('ownerLabel', () => {
  it('names the owner, falls back to a neutral word, and marks the viewer', () => {
    expect(ownerLabel({ assignedTo: 'u1', ownerName: 'A. Claro' }, 'u2')).toBe('A. Claro')
    expect(ownerLabel({ assignedTo: 'u1', ownerName: null }, 'u2')).toBe('Owner')
    expect(ownerLabel({ assignedTo: 'u1', ownerName: 'A. Claro' }, 'u1')).toBe('You')
    expect(ownerLabel({ assignedTo: null, ownerName: null }, 'u1')).toBe('Unowned')
  })
})

describe('assignMode', () => {
  it('admins pick anyone, whoever filed the case', () => {
    expect(assignMode({ isAdmin: true, isSa: false, viewerId: 'u1', assignedTo: 'u1', submittedBy: 'u9' })).toBe('pick')
    expect(assignMode({ isAdmin: true, isSa: true, viewerId: 'u1', assignedTo: null, submittedBy: null })).toBe('pick')
  })

  it('an SA may take a case THEY FILED that is not already theirs (RLS: submitter arm)', () => {
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: 'u2', submittedBy: 'u1' })).toBe('take')
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: null, submittedBy: 'u1' })).toBe('take')
  })

  it('an SA who did not file the case gets no control (the UPDATE would match 0 rows)', () => {
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: 'u2', submittedBy: 'u2' })).toBe('none')
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: null, submittedBy: 'u3' })).toBe('none')
    // unknown filer (a surface that cannot tell) → fail closed
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: null, submittedBy: null })).toBe('none')
  })

  it('a case the SA already owns needs no control', () => {
    expect(assignMode({ isAdmin: false, isSa: true, viewerId: 'u1', assignedTo: 'u1', submittedBy: 'u1' })).toBe('none')
  })

  it('a viewer who is neither admin nor SA (e.g. a supervisor, D15b) gets no control at all', () => {
    expect(assignMode({ isAdmin: false, isSa: false, viewerId: 'u1', assignedTo: 'u2', submittedBy: 'u1' })).toBe('none')
    expect(assignMode({ isAdmin: false, isSa: false, viewerId: 'u1', assignedTo: null, submittedBy: 'u1' })).toBe('none')
    expect(assignMode({ isAdmin: false, isSa: false, viewerId: 'u1', assignedTo: 'u1', submittedBy: 'u1' })).toBe('none')
  })
})

describe('uirsBeforeWindow', () => {
  it('spans the seven days up to and including the incident instant', () => {
    expect(uirsBeforeWindow('2026-08-20T10:00:00.000Z')).toEqual({ from: '2026-08-13T10:00:00.000Z', to: '2026-08-20T10:00:00.000Z' })
  })
})
