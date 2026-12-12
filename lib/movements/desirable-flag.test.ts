// PR3 "Desirable?" checkbox (resignations) and its dismissal mirror, the
// "May re-apply?" checkbox: parseMovementPayload must coerce EVERY filing of
// the flag's own type to a real boolean (unticked/absent = false =
// undesirable / blacklisted) — NULL in the DB is reserved for rows that
// predate each checkbox, so a post-ship filing that leaves it unanswered
// would silently under-count the Deployment Statistics split dims.
import { describe, expect, it } from 'vitest'
import { parseMovementPayload } from './payload'

function baseForm(movementType: string): FormData {
  const fd = new FormData()
  fd.set('guardId', 'g-1')
  fd.set('detachmentId', 'd-1')
  fd.set('movementType', movementType)
  fd.set('effectiveDate', '2026-08-18')
  return fd
}

describe('parseMovementPayload — desirable flag', () => {
  it('captures true when the checkbox is ticked', () => {
    const fd = baseForm('resigned')
    fd.set('desirable', 'true')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.desirable).toBe(true)
  })

  it('coerces an explicit false to false', () => {
    const fd = baseForm('resigned')
    fd.set('desirable', 'false')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.desirable).toBe(false)
  })

  it('coerces an ABSENT field to false — a resignation is never left unanswered', () => {
    const res = parseMovementPayload(baseForm('resigned'))
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.desirable).toBe(false)
  })

  it('coerces an empty-string field to false', () => {
    const fd = baseForm('resigned')
    fd.set('desirable', '')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.desirable).toBe(false)
  })

  it('never writes the flag for non-resignation types (the DB CHECK would reject it)', () => {
    for (const type of ['dismissed', 'backout', 'deceased']) {
      const fd = baseForm(type)
      fd.set('desirable', 'true')
      const res = parseMovementPayload(fd)
      if (!res.ok) throw new Error(res.error)
      expect('desirable' in res.payload).toBe(false)
    }
  })
})

describe('parseMovementPayload — may-reapply flag', () => {
  it('captures true when the checkbox is ticked', () => {
    const fd = baseForm('dismissed')
    fd.set('mayReapply', 'true')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.may_reapply).toBe(true)
  })

  it('coerces an explicit false to false', () => {
    const fd = baseForm('dismissed')
    fd.set('mayReapply', 'false')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.may_reapply).toBe(false)
  })

  it('coerces an ABSENT field to false — a dismissal is never left unanswered', () => {
    const res = parseMovementPayload(baseForm('dismissed'))
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.may_reapply).toBe(false)
  })

  it('coerces an empty-string field to false', () => {
    const fd = baseForm('dismissed')
    fd.set('mayReapply', '')
    const res = parseMovementPayload(fd)
    if (!res.ok) throw new Error(res.error)
    expect(res.payload.may_reapply).toBe(false)
  })

  it('never writes the flag for non-dismissal types (the DB CHECK would reject it)', () => {
    for (const type of ['resigned', 'backout', 'deceased']) {
      const fd = baseForm(type)
      fd.set('mayReapply', 'true')
      const res = parseMovementPayload(fd)
      if (!res.ok) throw new Error(res.error)
      expect('may_reapply' in res.payload).toBe(false)
    }
  })
})
