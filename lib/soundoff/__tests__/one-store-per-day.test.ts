// Owner ruling 2026-10-19: "guards shouldn't work two stores the same day".
// A guard's LIVE sound-offs (start / end / day-off) must not sit at two
// different detachments on one ANCHORED work date (an End anchors to its open
// Start's PHT date, so a night shift that ends on D+1 still belongs to D).
import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Result } from './fake-supabase'
import {
  checkOneStorePerDay, findOneStoreConflicts, oneStoreMessage, type OneStoreRow,
} from '../one-store-per-day'

// PHT = UTC+8. 10:00Z = 18:00 PHT; 22:00Z = 06:00 PHT the next day.
const row = (id: string, type: string, iso: string, det: string | null): OneStoreRow =>
  ({ id, type, submitted_at: iso, detachment_id: det })

const START_A = row('s1', 'start', '2026-10-12T10:00:00.000Z', 'dA') // 18:00 PHT 10-12
const NAMES = { data: [{ id: 'dA', name: 'Store A' }, { id: 'dB', name: 'Store B' }] }

// Select queue of the loader, in call order: window start/end rows, the latest
// Start before the window, the latest End before it, then the day-off rows.
function client(opts: { window?: OneStoreRow[]; dayOffs?: OneStoreRow[]; error?: boolean } = {}) {
  const failed: Result = { data: null, error: { message: 'boom' } }
  return fakeSupabase({
    tables: {
      guard_soundoffs: {
        select: opts.error
          ? failed
          : [{ data: opts.window ?? [] }, { data: [] }, { data: [] }, { data: opts.dayOffs ?? [] }],
      },
      detachments: { select: NAMES },
      employees: { select: { data: [{ id: 'g1', full_name: 'Juan Dela Cruz' }] } },
    },
  })
}

const base = { guardId: 'g1', subject: 'self' as const }

describe('findOneStoreConflicts (pure)', () => {
  const candidate = (over: Partial<OneStoreRow> = {}) => ({
    id: 'new', type: 'start', submitted_at: '2026-10-12T02:00:00.000Z', detachment_id: 'dB', ...over,
  })

  it('finds the other store on the same anchored date', () => {
    const r = findOneStoreConflicts([START_A], candidate())
    expect(r.workDate).toBe('2026-10-12')
    expect(r.conflicts.map((c) => c.id)).toEqual(['s1'])
  })

  it('ignores the same store', () => {
    expect(findOneStoreConflicts([START_A], candidate({ detachment_id: 'dA' })).conflicts).toEqual([])
  })

  it('ignores rows with no detachment (nothing to name)', () => {
    expect(findOneStoreConflicts([{ ...START_A, detachment_id: null }], candidate()).conflicts).toEqual([])
  })

  it('anchors a night-shift End on D+1 to its Start date', () => {
    const end = candidate({ type: 'end', submitted_at: '2026-10-12T22:00:00.000Z' }) // 06:00 PHT 10-13
    const r = findOneStoreConflicts([START_A], end)
    expect(r.workDate).toBe('2026-10-12')
    expect(r.conflicts.map((c) => c.id)).toEqual(['s1'])
  })

  it('does not treat the next day Start as the same day as a closed night shift', () => {
    const endA = row('e1', 'end', '2026-10-12T22:00:00.000Z', 'dA') // closes START_A, anchored 10-12
    const nextStart = candidate({ submitted_at: '2026-10-13T10:00:00.000Z' }) // 18:00 PHT 10-13
    const r = findOneStoreConflicts([START_A, endA], nextStart)
    expect(r.workDate).toBe('2026-10-13')
    expect(r.conflicts).toEqual([])
  })

  it('replaces the edited row instead of comparing it with itself', () => {
    const moved = candidate({ id: 's1', submitted_at: START_A.submitted_at, detachment_id: 'dB' })
    expect(findOneStoreConflicts([START_A], moved).conflicts).toEqual([])
  })

  // R12-F1: a day that already held two stores (filed before the rule) must not freeze its rows: only a conflict the EDIT creates is refused.
  describe('a legacy two-store day (R12-F1)', () => {
    const legacyA = row('l1', 'start', '2026-10-12T02:00:00.000Z', 'dA')   // 10:00 PHT 10-12
    const legacyB = row('l2', 'start', '2026-10-12T04:00:00.000Z', 'dB')   // 12:00 PHT 10-12: the guard already had two stores this day

    it('allows an edit that changes nothing about store, type or date (shift / hours only)', () => {
      const edit = { ...legacyA }
      const r = findOneStoreConflicts([legacyA, legacyB], edit)
      expect(r.conflicts).toEqual([])
      expect(r.workDate).toBe('2026-10-12')
      expect(findOneStoreConflicts([legacyA, legacyB], { ...legacyB }).conflicts).toEqual([])
    })

    it('still refuses a move that creates a new conflict (to a third store)', () => {
      const r = findOneStoreConflicts([legacyA, legacyB], { ...legacyA, detachment_id: 'dC' })
      expect(r.conflicts.map((c) => c.id).sort()).toEqual(['l2'])
    })

    it('still refuses a new row at a third store on that day', () => {
      const r = findOneStoreConflicts([legacyA, legacyB], row('new', 'start', '2026-10-12T06:00:00.000Z', 'dC'))
      expect(r.conflicts.map((c) => c.id).sort()).toEqual(['l1', 'l2'])
    })

    it('allows a move that resolves the conflict (to the other store)', () => {
      expect(findOneStoreConflicts([legacyA, legacyB], { ...legacyA, detachment_id: 'dB' }).conflicts).toEqual([])
    })

    it('a type change that re-anchors an End onto a legacy two-store day is still refused when that conflict is new', () => {
      // Start at A 10-12 night shift (22:00 PHT) + End 06:00 PHT 10-13; Start dB 10-13 evening. Turning the Start into a day-off at A re-anchors the End to 10-13 where dB sits.
      const sA = row('n1', 'start', '2026-10-12T14:00:00.000Z', 'dA')
      const eA = row('n2', 'end', '2026-10-12T22:00:00.000Z', 'dA')
      const sB = row('n3', 'start', '2026-10-13T10:00:00.000Z', 'dB')
      const r = findOneStoreConflicts([sA, eA, sB], { ...sA, type: 'day_off' })
      expect(r.conflicts.length).toBeGreaterThan(0)
    })

    it('checkOneStorePerDay lets a no-move edit of a legacy two-store day through (what updateGuardSoundoff calls)', async () => {
      const { client: c } = client({ window: [legacyA, legacyB] })
      const res = await checkOneStorePerDay(c, {
        ...base, type: 'start', detachmentId: 'dA', submittedAt: legacyA.submitted_at, excludeId: 'l1', typeChanged: false,
      })
      expect(res).toBeNull()
    })

    it('checkOneStorePerDay still refuses the edit that moves it to a third store', async () => {
      const { client: c } = client({ window: [legacyA, legacyB] })
      const res = await checkOneStorePerDay(c, {
        ...base, type: 'start', detachmentId: 'dC', submittedAt: legacyA.submitted_at, excludeId: 'l1', typeChanged: false,
      })
      expect(res?.error).toContain('Store B')
    })
  })

  // R1-B3: a type edit can re-anchor ANOTHER row onto a neighbouring work date.
  describe('an edit that shifts a neighbouring row onto another date (R1-B3)', () => {
    const END_A = row('e1', 'end', '2026-10-12T22:00:00.000Z', 'dA')        // 06:00 PHT 10-13, closes START_A -> anchored 10-12
    const START_B_NEXT = row('s2', 'start', '2026-10-13T10:00:00.000Z', 'dB') // 18:00 PHT 10-13 at Store B
    const asDayOff = (over: Partial<OneStoreRow> = {}) =>
      ({ id: 's1', type: 'day_off', submitted_at: START_A.submitted_at, detachment_id: 'dA', ...over })

    it('refuses Start -> day_off when its End then lands on D+1 in a different-store day', () => {
      const r = findOneStoreConflicts([START_A, END_A, START_B_NEXT], asDayOff())
      expect(r.workDate).toBe('2026-10-13')
      expect(r.conflicts.map((c) => c.id)).toEqual(['s2'])
    })

    it('allows the same edit when the day it shifts onto is at the same store', () => {
      const sameStore = { ...START_B_NEXT, detachment_id: 'dA' }
      expect(findOneStoreConflicts([START_A, END_A, sameStore], asDayOff()).conflicts).toEqual([])
    })

    it('allows the same edit when the day it shifts onto is empty', () => {
      expect(findOneStoreConflicts([START_A, END_A], asDayOff()).conflicts).toEqual([])
    })

    it('leaves unaffected edits alone (an End kept at its store, a far-away day-off turned Start)', () => {
      const endKept = { ...END_A }
      expect(findOneStoreConflicts([START_A, END_A, START_B_NEXT], endKept).conflicts).toEqual([])
      const farDayOff = row('d9', 'day_off', '2026-10-20T04:00:00.000Z', 'dA')
      const farStart = { ...farDayOff, type: 'start' }
      expect(findOneStoreConflicts([START_A, END_A, START_B_NEXT, farDayOff], farStart).conflicts).toEqual([])
    })

    it('does not block an edit over a conflict that already existed on another date', () => {
      const oldClash = row('c1', 'day_off', '2026-10-05T04:00:00.000Z', 'dB')
      const oldClash2 = row('c2', 'day_off', '2026-10-05T05:00:00.000Z', 'dA')
      const edit = { id: 's2', type: 'start', submitted_at: START_B_NEXT.submitted_at, detachment_id: 'dB' }
      expect(findOneStoreConflicts([START_A, END_A, START_B_NEXT, oldClash, oldClash2], edit).conflicts).toEqual([])
    })

    it('night shift: Start 22:00 PHT D, End 06:00 D+1, next Start at another store on D+1 - dropping the Start is refused', () => {
      const nsStart = row('n1', 'start', '2026-10-12T14:00:00.000Z', 'dA') // 22:00 PHT 10-12
      const nsEnd = row('n2', 'end', '2026-10-12T22:00:00.000Z', 'dA')     // 06:00 PHT 10-13
      const dayOff = { id: 'n1', type: 'day_off', submitted_at: nsStart.submitted_at, detachment_id: 'dA' }
      const r = findOneStoreConflicts([nsStart, nsEnd, START_B_NEXT], dayOff)
      expect(r.workDate).toBe('2026-10-13')
      expect(r.conflicts.map((c) => c.id)).toEqual(['s2'])
      // and the unchanged night shift is fine
      expect(findOneStoreConflicts([nsStart, nsEnd, START_B_NEXT], { ...nsStart }).conflicts).toEqual([])
    })

    it('checkOneStorePerDay refuses it, naming the store it would clash with, even with no store on the edited row', async () => {
      const fake = client({ window: [START_A, END_A, START_B_NEXT] })
      const res = await checkOneStorePerDay(fake.client, {
        ...base, type: 'day_off', detachmentId: null, submittedAt: START_A.submitted_at, excludeId: 's1', typeChanged: true,
      })
      expect(res?.error).toContain('Store B')
      expect(res?.error).toContain('October 13, 2026')
    })
  })
})

describe('oneStoreMessage', () => {
  it('names the other store and the date, in the guard\'s own voice', () => {
    const m = oneStoreMessage(['Store A'], '2026-10-12', 'You')
    expect(m).toContain('You already have a sound-off at Store A on October 12, 2026')
    expect(m).toContain('one store')
  })
  it('uses the guard name and lists up to three stores', () => {
    const m = oneStoreMessage(['A', 'B', 'C', 'D'], '2026-10-12', 'Juan Dela Cruz')
    expect(m).toContain('Juan Dela Cruz already has a sound-off at A, B and C +1 more on October 12, 2026')
  })
})

describe('checkOneStorePerDay', () => {
  it('allows a guard with no other sound-off that day', async () => {
    const { client: c } = client()
    expect(await checkOneStorePerDay(c, { ...base, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T02:00:00.000Z' })).toBeNull()
  })

  it('refuses a new Start at a second store, naming the first store and date', async () => {
    const { client: c } = client({ window: [START_A] })
    const res = await checkOneStorePerDay(c, { ...base, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T11:00:00.000Z' })
    expect(res?.error).toContain('Store A')
    expect(res?.error).toContain('October 12, 2026')
  })

  it('allows the same store twice (DS then NS)', async () => {
    const { client: c } = client({ window: [START_A] })
    expect(await checkOneStorePerDay(c, { ...base, type: 'start', detachmentId: 'dA', submittedAt: '2026-10-12T11:00:00.000Z' })).toBeNull()
  })

  it('refuses a night-shift End on D+1 at another store (anchored to D)', async () => {
    const { client: c } = client({ window: [START_A] })
    const res = await checkOneStorePerDay(c, { ...base, type: 'end', detachmentId: 'dB', submittedAt: '2026-10-12T22:00:00.000Z' })
    expect(res?.error).toContain('Store A')
    expect(res?.error).toContain('October 12, 2026')
  })

  it('refuses a Day-Off at a second store', async () => {
    const dayOff = row('d1', 'day_off', '2026-10-12T02:00:00.000Z', 'dA')
    const { client: c } = client({ dayOffs: [dayOff] })
    const res = await checkOneStorePerDay(c, { ...base, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T11:00:00.000Z' })
    expect(res?.error).toContain('Store A')
  })

  it('lets an edit move the guard\'s ONLY sound-off of the day to another store', async () => {
    const { client: c } = client({ window: [START_A] })
    const res = await checkOneStorePerDay(c, {
      ...base, type: 'start', detachmentId: 'dB', submittedAt: START_A.submitted_at, excludeId: 's1',
    })
    expect(res).toBeNull()
  })

  it('still refuses an edit that moves a row to a store the guard is not at, when another row is at a third store', async () => {
    const other = row('s2', 'start', '2026-10-12T02:00:00.000Z', 'dC')
    const { client: c } = client({ window: [other, START_A] })
    const res = await checkOneStorePerDay(c, {
      ...base, type: 'start', detachmentId: 'dB', submittedAt: START_A.submitted_at, excludeId: 's1',
    })
    expect(res?.error).toBeTruthy()
  })

  it('reads only live rows (soft-deleted rows are in Trash, not on the day)', async () => {
    const fake = client({ window: [] })
    await checkOneStorePerDay(fake.client, { ...base, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T02:00:00.000Z' })
    const reads = fake.calls.filter((c) => c.table === 'guard_soundoffs')
    expect(reads.length).toBeGreaterThan(0)
    for (const r of reads) expect(r.filters).toContainEqual(['is', 'deleted_at', null])
    for (const r of reads) expect(r.filters).toContainEqual(['eq', 'guard_id', 'g1'])
  })

  it('names the guard when the caller is not the guard', async () => {
    const { client: c } = client({ window: [START_A] })
    const res = await checkOneStorePerDay(c, {
      guardId: 'g1', subject: 'guard', type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T11:00:00.000Z',
    })
    expect(res?.error).toContain('Juan Dela Cruz already has a sound-off at Store A')
  })

  describe('out-of-scope stores are never named', () => {
    const args = {
      guardId: 'g1', subject: 'guard' as const, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T11:00:00.000Z',
    }

    it('says "another store" when the clash is outside the caller\'s scope', async () => {
      const { client: c } = client({ window: [START_A] })
      const res = await checkOneStorePerDay(c, { ...args, visibleDetachmentIds: ['dB'] })
      expect(res?.error).toContain('Juan Dela Cruz already has a sound-off at another store on October 12, 2026')
      expect(res?.error).not.toContain('Store A')
    })

    it('names the store when it is inside the caller\'s scope', async () => {
      const { client: c } = client({ window: [START_A] })
      const res = await checkOneStorePerDay(c, { ...args, visibleDetachmentIds: ['dA', 'dB'] })
      expect(res?.error).toContain('Store A')
    })

    it('resolves a lazy scope only when there is a clash', async () => {
      let calls = 0
      const lazy = async () => { calls++; return ['dB'] }
      const none = client()
      expect(await checkOneStorePerDay(none.client, { ...args, visibleDetachmentIds: lazy })).toBeNull()
      expect(calls).toBe(0)
      const { client: c } = client({ window: [START_A] })
      const res = await checkOneStorePerDay(c, { ...args, visibleDetachmentIds: lazy })
      expect(calls).toBe(1)
      expect(res?.error).toContain('another store')
    })

    it('returns only an error sentence (no row fields leave the helper)', async () => {
      const { client: c } = client({ window: [START_A] })
      const res = await checkOneStorePerDay(c, { ...args, visibleDetachmentIds: [] })
      expect(Object.keys(res ?? {})).toEqual(['error'])
      expect(res?.error).not.toContain('so-a')
      expect(res?.error).not.toContain('dA')
    })
  })

  it('fails CLOSED when the read fails (never waves the write through)', async () => {
    const { client: c } = client({ error: true })
    const res = await checkOneStorePerDay(c, { ...base, type: 'start', detachmentId: 'dB', submittedAt: '2026-10-12T02:00:00.000Z' })
    expect(res?.error).toMatch(/try again/i)
  })

  it('an edit with no store and no type change skips the reads too', async () => {
    const fake = client({ window: [START_A] })
    expect(await checkOneStorePerDay(fake.client, {
      ...base, type: 'start', detachmentId: null, submittedAt: START_A.submitted_at, excludeId: 's1', typeChanged: false,
    })).toBeNull()
    expect(fake.calls).toHaveLength(0)
  })

  it('skips the check when there is no detachment to compare', async () => {
    const fake = client({ window: [START_A] })
    expect(await checkOneStorePerDay(fake.client, { ...base, type: 'start', detachmentId: null, submittedAt: '2026-10-12T11:00:00.000Z' })).toBeNull()
    expect(fake.calls).toHaveLength(0)
  })
})
