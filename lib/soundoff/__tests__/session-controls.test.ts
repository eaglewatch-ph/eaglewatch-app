import { describe, it, expect } from 'vitest'
import { sessionControls, type LegRights } from '../session-controls'
import type { SoundoffWriteRight } from '../staff-write-access'

const r = (edit: SoundoffWriteRight, del: SoundoffWriteRight = edit === 'cover' ? null : edit): LegRights => ({ edit, delete: del })
const rights = (o: Record<string, LegRights>) => new Map(Object.entries(o))
const pair = { start: { id: 'S' }, end: { id: 'E' }, day_off: null }

describe('sessionControls', () => {
  it('no right on any leg: no controls, no bulk checkbox', () => {
    expect(sessionControls(pair, rights({}))).toEqual({ groups: [], bulkSelectable: false })
  })

  it('both legs the same admin right keeps today\'s single control on the Start, and bulk is on', () => {
    expect(sessionControls(pair, rights({ S: r('admin'), E: r('admin') }))).toEqual({
      groups: [{ leg: 'start', label: null, id: 'S', canEdit: true, canDelete: true }],
      bulkSelectable: true,
    })
  })

  // R1-F1. Catches: a guard seeing a Delete (or a bulk checkbox) that the database always refuses: an own End (end_locked) and an own Start that has an End after it (start_has_end).
  // R2-B1. Catches: History having no route to the End's edit page for a completed own session (the one place the in-window own End edit lives): the End needs its own labelled control.
  it('a guard\'s own completed session: Edit on the Start AND on the End (labelled, pointing at the End\'s id), no Delete and no bulk checkbox', () => {
    expect(sessionControls(pair, rights({ S: r('own-report'), E: r('own-report') }))).toEqual({
      groups: [
        { leg: 'start', label: 'Start', id: 'S', canEdit: true, canDelete: false },
        { leg: 'end', label: 'End', id: 'E', canEdit: true, canDelete: false },
      ],
      bulkSelectable: false,
    })
  })

  it('a guard\'s own End alone (an orphan End) has no Delete and no bulk checkbox; their own open Start keeps both', () => {
    expect(sessionControls({ start: null, end: { id: 'E' }, day_off: null }, rights({ E: r('own-report') }))).toEqual({
      groups: [{ leg: 'end', label: null, id: 'E', canEdit: true, canDelete: false }],
      bulkSelectable: false,
    })
    expect(sessionControls({ start: { id: 'S' }, end: null, day_off: null }, rights({ S: r('own-report') }))).toEqual({
      groups: [{ leg: 'start', label: null, id: 'S', canEdit: true, canDelete: true }],
      bulkSelectable: true,
    })
  })

  it('one actionable leg (the End only) keeps a single unlabelled control on THAT leg; no bulk (the Start is not theirs)', () => {
    expect(sessionControls(pair, rights({ E: r('own-site') }))).toEqual({
      groups: [{ leg: 'end', label: null, id: 'E', canEdit: true, canDelete: true }],
      bulkSelectable: false,
    })
  })

  it('both legs staff-editable at their site: per-leg controls (editable and deletable independently), and bulk is on (own-site is bulk-selectable)', () => {
    const out = sessionControls(pair, rights({ S: r('own-site'), E: r('own-site') }))
    expect(out.groups).toEqual([
      { leg: 'start', label: 'Start', id: 'S', canEdit: true, canDelete: true },
      { leg: 'end', label: 'End', id: 'E', canEdit: true, canDelete: true },
    ])
    expect(out.bulkSelectable).toBe(true)
  })

  it('mixed rights (Start the guard\'s own report, End own-site): per leg; the own Start has no Delete (an End follows it), so no bulk checkbox', () => {
    const out = sessionControls(pair, rights({ S: r('own-report'), E: r('own-site') }))
    expect(out.groups.map((g) => [g.label, g.canDelete])).toEqual([['Start', false], ['End', true]])
    expect(out.bulkSelectable).toBe(false)
  })

  it('a covering supervisor: Edit only (no Delete) on each covered leg', () => {
    const out = sessionControls(pair, rights({ S: r('cover'), E: r('cover') }))
    expect(out.groups).toEqual([
      { leg: 'start', label: 'Start', id: 'S', canEdit: true, canDelete: false },
      { leg: 'end', label: 'End', id: 'E', canEdit: true, canDelete: false },
    ])
  })

  it('bulk needs EVERY leg admin / own-report: an own-report Start with an unactionable End is not selectable', () => {
    const out = sessionControls(pair, rights({ S: r('own-report') }))
    expect(out.groups).toEqual([{ leg: 'start', label: null, id: 'S', canEdit: true, canDelete: false }])
    expect(out.bulkSelectable).toBe(false)
  })

  it('an open session (Start only) and an orphan End (End only) with their own report are bulk-selectable', () => {
    expect(sessionControls({ start: { id: 'S' }, end: null, day_off: null }, rights({ S: r('own-report') })).bulkSelectable).toBe(true)
    expect(sessionControls({ start: null, end: { id: 'E' }, day_off: null }, rights({ E: r('admin') })).bulkSelectable).toBe(true)
  })

  it('a day-off gets the single control', () => {
    expect(sessionControls({ start: null, end: null, day_off: { id: 'D' } }, rights({ D: r('own-site') }))).toEqual({
      groups: [{ leg: 'day_off', label: null, id: 'D', canEdit: true, canDelete: true }],
      bulkSelectable: true,
    })
  })

  it('bulk is on only when every leg\'s delete right is admin / own-site / own-report; a cover or null leg turns it off', () => {
    expect(sessionControls(pair, rights({ S: r('own-site'), E: r('cover') })).bulkSelectable).toBe(false)
    expect(sessionControls(pair, rights({ S: r('own-site'), E: r(null) })).bulkSelectable).toBe(false)
  })

  it('a cover-only leg is never bulk-selectable', () => {
    expect(sessionControls({ start: { id: 'S' }, end: null, day_off: null }, rights({ S: r('cover') })).bulkSelectable).toBe(false)
  })
})
