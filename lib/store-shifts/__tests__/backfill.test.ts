import { describe, it, expect } from 'vitest'
import { planBackfill, validateBackfillItems, type BackfillItem } from '../backfill'

const current = (over: Partial<BackfillItem['current']>) => ({
  id: 'd1', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, ...over,
})
const window = { dsStart: '10:00', dsEnd: '22:00', nsStart: '22:00', nsEnd: '10:00' }

describe('planBackfill', () => {
  it('fills both DS and NS when all four columns are null (dayOnly=false)', () => {
    const plan = planBackfill([{ current: current({}), window }], false)
    expect(plan.updates).toHaveLength(1)
    expect(plan.updates[0].payload).toEqual({
      duty_ds_start: '10:00', duty_ds_end: '22:00', duty_ns_start: '22:00', duty_ns_end: '10:00',
    })
    expect(plan.updates[0].before).toEqual({
      duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
    })
    expect(plan.skipped).toHaveLength(0)
  })

  it('omits the NS pair entirely when dayOnly=true', () => {
    const plan = planBackfill([{ current: current({}), window }], true)
    expect(plan.updates[0].payload).toEqual({ duty_ds_start: '10:00', duty_ds_end: '22:00' })
    expect(plan.updates[0].before).toEqual({ duty_ds_start: null, duty_ds_end: null })
  })

  it('never overwrites an existing DS window; skips a site whose target shift is already set', () => {
    const plan = planBackfill(
      [{ current: current({ duty_ds_start: '08:00', duty_ds_end: '20:00' }), window }],
      true,
    )
    expect(plan.updates).toHaveLength(0)
    expect(plan.skipped).toEqual([{ id: 'd1', reason: 'already_set' }])
  })

  it('treats a half-filled shift as already set (never partial-fills)', () => {
    const plan = planBackfill([{ current: current({ duty_ds_start: '08:00' }), window }], true) // end still null
    expect(plan.updates).toHaveLength(0)
    expect(plan.skipped).toEqual([{ id: 'd1', reason: 'already_set' }])
  })

  it('fills DS but leaves an already-set NS untouched (dayOnly=false)', () => {
    const plan = planBackfill(
      [{ current: current({ duty_ns_start: '22:00', duty_ns_end: '06:00' }), window }],
      false,
    )
    expect(plan.updates[0].payload).toEqual({ duty_ds_start: '10:00', duty_ds_end: '22:00' })
    expect(plan.skipped).toHaveLength(0)
  })

  it('applies each site its own window', () => {
    const plan = planBackfill([
      { current: { id: 'a', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }, window: { dsStart: '06:00', dsEnd: '18:00' } },
      { current: { id: 'b', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }, window: { dsStart: '10:00', dsEnd: '22:00' } },
    ], true)
    expect(plan.updates.find((u) => u.id === 'a')?.payload).toEqual({ duty_ds_start: '06:00', duty_ds_end: '18:00' })
    expect(plan.updates.find((u) => u.id === 'b')?.payload).toEqual({ duty_ds_start: '10:00', duty_ds_end: '22:00' })
  })
})

describe('planBackfill — night-only items', () => {
  const blankRow = { id: 'g', duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: null, duty_ns_end: null }
  it('fills only NS when the item carries only an NS pair (Gapan case)', () => {
    const plan = planBackfill([{ current: blankRow, window: { nsStart: '18:00', nsEnd: '06:00' } }], false)
    expect(plan.updates).toStrictEqual([{ id: 'g', payload: { duty_ns_start: '18:00', duty_ns_end: '06:00' }, before: { duty_ns_start: null, duty_ns_end: null } }])
  })
  it('does not touch a blank DS when the item has no DS pair', () => {
    const row = { id: 'h', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }
    const plan = planBackfill([{ current: row, window: { nsStart: '18:00', nsEnd: '06:00' } }], false)
    expect(plan.updates[0].payload).toStrictEqual({ duty_ns_start: '18:00', duty_ns_end: '06:00' })
    expect(plan.updates[0].before).toStrictEqual({ duty_ns_start: null, duty_ns_end: null })
    expect(Object.keys(plan.updates[0].payload)).not.toContain('duty_ds_start')
    expect(Object.keys(plan.updates[0].payload)).not.toContain('duty_ds_end')
  })
})

describe('planBackfill — night-only guard with a BLANK day window', () => {
  const blank = (id: string) => ({ id, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null })
  it('an NS-only item leaves a blank DS untouched while a DS+NS item in the same batch fills both', () => {
    const plan = planBackfill([
      { current: blank('n'), window: { nsStart: '18:00', nsEnd: '06:00' } },
      { current: blank('b'), window: { dsStart: '06:00', dsEnd: '18:00', nsStart: '18:00', nsEnd: '06:00' } },
    ], false)
    expect(plan.skipped).toStrictEqual([])
    expect(plan.updates).toStrictEqual([
      { id: 'n', payload: { duty_ns_start: '18:00', duty_ns_end: '06:00' }, before: { duty_ns_start: null, duty_ns_end: null } },
      {
        id: 'b',
        payload: { duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: '18:00', duty_ns_end: '06:00' },
        before: { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null },
      },
    ])
  })
})

describe('validateBackfillItems', () => {
  it('accepts DS-only, NS-only and both', () => {
    expect(validateBackfillItems([{ detId: 'a', dsStart: '06:00', dsEnd: '18:00' }, { detId: 'b', nsStart: '18:00', nsEnd: '06:00' }], false)).toBeNull()
  })
  it('rejects an NS-only item for a day-only client (but accepts DS-only and DS+NS)', () => {
    const msg = 'This client has no night shift — send a day window.'
    expect(validateBackfillItems([{ detId: 'a', nsStart: '18:00', nsEnd: '06:00' }], true)).toBe(msg)
    expect(validateBackfillItems([{ detId: 'a', nsStart: '18:00', nsEnd: '06:00' }], false)).toBeNull()
    expect(validateBackfillItems([{ detId: 'a', dsStart: '06:00', dsEnd: '18:00' }], true)).toBeNull()
    expect(validateBackfillItems([{ detId: 'a', dsStart: '06:00', dsEnd: '18:00', nsStart: '18:00', nsEnd: '06:00' }], true)).toBeNull()
  })
  it('rejects a site with no complete pair, a half pair, or a bad time', () => {
    expect(validateBackfillItems([{ detId: 'a' }], false)).toMatch(/complete day or night window/)
    expect(validateBackfillItems([{ detId: 'a', dsStart: '06:00' }], false)).toMatch(/complete day or night window/)
    expect(validateBackfillItems([{ detId: 'a', nsStart: '18:00', nsEnd: '25:00' }], false)).toMatch(/HH:MM/)
    expect(validateBackfillItems([{ detId: '', dsStart: '06:00', dsEnd: '18:00' }], false)).toMatch(/complete day or night window/)
  })
})
