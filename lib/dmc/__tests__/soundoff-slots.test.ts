import { describe, it, expect } from 'vitest'
import { buildSoundoffSlots, slotSoundoffIds, soundoffSlotKey, type SlotSoundoff } from '../soundoff-slots'

// PHT = UTC+8: 10:00Z = 18:00 PHT; 22:00Z = 06:00 PHT the next day.
const so = (id: string, guard: string, det: string, type: string, iso: string): SlotSoundoff =>
  ({ id, guard_id: guard, detachment_id: det, type, submitted_at: iso })

describe('buildSoundoffSlots', () => {
  it('two stores on the same day get separate slots (a cell shows only its own store)', () => {
    const slots = buildSoundoffSlots([
      so('a1', 'g1', 'dA', 'start', '2026-10-12T00:00:00Z'),
      so('b1', 'g1', 'dB', 'start', '2026-10-12T05:00:00Z'),
    ])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA')).toEqual({ start: 'a1', end: null, dayOff: null })
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dB')).toEqual({ start: 'b1', end: null, dayOff: null })
  })

  it('a night-shift End on D+1 lands on its Start date, not its own date', () => {
    const slots = buildSoundoffSlots([
      so('s1', 'g1', 'dA', 'start', '2026-10-12T10:00:00Z'), // 18:00 PHT 10-12
      so('e1', 'g1', 'dA', 'end', '2026-10-12T22:00:00Z'),   // 06:00 PHT 10-13
    ])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA')).toEqual({ start: 's1', end: 'e1', dayOff: null })
    expect(slotSoundoffIds(slots, 'g1', '2026-10-13', 'dA')).toEqual({ start: null, end: null, dayOff: null })
  })

  it('the next night\'s Start gets its own date', () => {
    const slots = buildSoundoffSlots([
      so('s1', 'g1', 'dA', 'start', '2026-10-12T10:00:00Z'),
      so('e1', 'g1', 'dA', 'end', '2026-10-12T22:00:00Z'),
      so('s2', 'g1', 'dA', 'start', '2026-10-13T10:00:00Z'),
    ])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-13', 'dA').start).toBe('s2')
  })

  it('an orphan End (no Start in the list) stays on its own date', () => {
    const slots = buildSoundoffSlots([so('e1', 'g1', 'dA', 'end', '2026-10-12T22:00:00Z')])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-13', 'dA').end).toBe('e1')
  })

  it('a day-off takes its own date and keeps guards apart', () => {
    const slots = buildSoundoffSlots([
      so('d1', 'g1', 'dA', 'day_off', '2026-10-12T02:00:00Z'),
      so('d2', 'g2', 'dA', 'day_off', '2026-10-12T02:00:00Z'),
    ])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA').dayOff).toBe('d1')
    expect(slotSoundoffIds(slots, 'g2', '2026-10-12', 'dA').dayOff).toBe('d2')
  })

  it('a backfilled Start and End stamped at the same noon do not pair (the End is its own orphan)', () => {
    const slots = buildSoundoffSlots([
      so('s1', 'g1', 'dA', 'start', '2026-10-12T04:00:00Z'),
      so('e1', 'g1', 'dA', 'end', '2026-10-12T04:00:00Z'),
    ])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA')).toEqual({ start: 's1', end: 'e1', dayOff: null })
  })

  // R1-B4: SQL soundoff_work_date lets a closing End be only STRICTLY later than the Start, so a tied End never closes it and a LATER End
  // still belongs to the Start's date. Both input orders of the tied pair must give the same slots (decided by timestamps, not position).
  describe('a tied backfill (Start and End at the same PHT noon) followed by a night End', () => {
    const S = so('s1', 'g1', 'dA', 'start', '2026-10-12T04:00:00Z')        // noon PHT 10-12
    const TIED = so('e1', 'g1', 'dA', 'end', '2026-10-12T04:00:00Z')       // the same noon
    const LATE = so('e2', 'g1', 'dA', 'end', '2026-10-12T22:00:00Z')       // 06:00 PHT 10-13
    for (const [label, input] of [['Start first', [S, TIED, LATE]], ['End first', [TIED, S, LATE]]] as const) {
      it(`${label}: the later End stays on the Start's date like SQL (none on D+1)`, () => {
        const slots = buildSoundoffSlots([...input])
        expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA')).toEqual({ start: 's1', end: 'e2', dayOff: null })
        expect(slotSoundoffIds(slots, 'g1', '2026-10-13', 'dA')).toEqual({ start: null, end: null, dayOff: null })
      })
    }
  })

  it('anchor rows from another store decide an End\'s date but never land in a cell', () => {
    // The Start is at dB (not shown on this page); the End at dA closes it, so it sits on the Start's date at dA.
    const startB = so('sB', 'g1', 'dB', 'start', '2026-10-12T10:00:00Z') // 18:00 PHT 10-12
    const endA = so('eA', 'g1', 'dA', 'end', '2026-10-12T22:00:00Z')     // 06:00 PHT 10-13
    const slots = buildSoundoffSlots([endA], [startB, endA])
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dA')).toEqual({ start: null, end: 'eA', dayOff: null })
    expect(slotSoundoffIds(slots, 'g1', '2026-10-12', 'dB')).toEqual({ start: null, end: null, dayOff: null })
    expect(slotSoundoffIds(slots, 'g1', '2026-10-13', 'dA').end).toBeNull()
    // Without the anchor rows the same End is an orphan on its own date.
    expect(slotSoundoffIds(buildSoundoffSlots([endA]), 'g1', '2026-10-13', 'dA').end).toBe('eA')
  })

  it('does not reorder the caller\'s array', () => {
    const rows = [so('b', 'g1', 'dA', 'start', '2026-10-13T00:00:00Z'), so('a', 'g1', 'dA', 'start', '2026-10-12T00:00:00Z')]
    buildSoundoffSlots(rows)
    expect(rows.map((r) => r.id)).toEqual(['b', 'a'])
  })

  it('keys a slot by guard | date | detachment', () => {
    expect(soundoffSlotKey('g', '2026-10-12', 'd')).toBe('g|2026-10-12|d')
  })
})
