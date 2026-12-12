import { describe, it, expect } from 'vitest'
import {
  bindPlanEvents, chunkCommitCalls, COMMIT_CHUNK_ITEMS, COMMIT_CONFIRM_CHUNK_IDS,
} from './commit-writes'
import type { Doc201EventWrite, Doc201LicenseWrite, Doc201RecordWrite } from './diff'

const REC_TYPES = ['t-nbi', 't-police']
const LESC = 't-lesc'

const rw = (employeeId: string, documentTypeId = 't-nbi', over: Partial<Doc201RecordWrite> = {}): Doc201RecordWrite =>
  ({ employeeId, documentTypeId, expiry: '2027-01-01', op: 'update', remindedThresholds: [], prevExpiry: '2025-01-01', ...over })
const lw = (employeeId: string, over: Partial<Doc201LicenseWrite> = {}): Doc201LicenseWrite =>
  ({ employeeId, expiry: '2030-01-01', prevExpiry: '2026-01-01', ...over })
const ev = (employeeId: string, documentTypeId = 't-nbi', over: Partial<Doc201EventWrite> = {}): Doc201EventWrite =>
  ({ employeeId, documentTypeId, kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2027-01-01', ...over })

describe('bindPlanEvents', () => {
  it('binds a record event to the write for the same employee and type', () => {
    const b = bindPlanEvents({ recordWrites: [rw('e1'), rw('e1', 't-police')], events: [ev('e1', 't-police')] }, REC_TYPES)
    expect(b.recordWrites[0].event).toBeUndefined()
    expect(b.recordWrites[1].event).toEqual({ kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2027-01-01' })
    expect(b.unboundEvents).toEqual([])
  })

  it('leaves an event with no write (newly_expired on an unchanged date) unbound', () => {
    const e = ev('e2', 't-nbi', { kind: 'newly_expired', oldExpiry: '2026-01-01', newExpiry: '2026-01-01' })
    const b = bindPlanEvents({ recordWrites: [rw('e1')], events: [e] }, REC_TYPES)
    expect(b.unboundEvents).toEqual([e])
    expect(b.recordWrites[0].event).toBeUndefined()
  })

  it('binds a licence event by the staged lescTypeId', () => {
    const b = bindPlanEvents(
      { lescTypeId: LESC, recordWrites: [], licenseWrites: [lw('e1')], events: [ev('e1', LESC, { newExpiry: '2030-01-01' })] },
      REC_TYPES,
    )
    expect(b.licenseWrites[0].event).toEqual({ kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2030-01-01', documentTypeId: LESC })
    expect(b.unboundEvents).toEqual([])
    expect(b.lescTypeId).toBe(LESC)
  })

  it('a licence event for an employee without a licence write stays unbound', () => {
    const e = ev('e9', LESC, { kind: 'newly_expired' })
    const b = bindPlanEvents({ lescTypeId: LESC, recordWrites: [], licenseWrites: [lw('e1')], events: [e] }, REC_TYPES)
    expect(b.unboundEvents).toEqual([e])
    expect(b.licenseWrites[0].event).toBeUndefined()
  })

  it('a plan staged before lescTypeId existed binds the licence event as the one that is not a record type', () => {
    const b = bindPlanEvents(
      { recordWrites: [rw('e1')], licenseWrites: [lw('e1')], events: [ev('e1', 't-nbi'), ev('e1', LESC, { newExpiry: '2030-01-01' })] },
      REC_TYPES,
    )
    expect(b.recordWrites[0].event).toMatchObject({ kind: 'renewed', newExpiry: '2027-01-01' })
    expect(b.licenseWrites[0].event).toMatchObject({ kind: 'renewed', newExpiry: '2030-01-01', documentTypeId: LESC })
    expect(b.unboundEvents).toEqual([])
    // the type id comes from the plan's own event, never from a lookup
    expect(b.lescTypeId).toBe(LESC)
  })

  it('a plan staged before lescTypeId existed never leaves a licence event unbound while a licence write exists', () => {
    const b = bindPlanEvents(
      { recordWrites: [], licenseWrites: [lw('e1'), lw('e2')], events: [ev('e2', LESC), ev('e1', LESC)] },
      REC_TYPES,
    )
    expect(b.unboundEvents).toEqual([])
    expect(b.licenseWrites.every((w) => w.event)).toBe(true)
  })

  it('null lescTypeId and no licence writes: nothing licence-shaped is bound', () => {
    const b = bindPlanEvents({ lescTypeId: null, recordWrites: [rw('e1')], events: [ev('e1')] }, REC_TYPES)
    expect(b.lescTypeId).toBeNull()
    expect(b.licenseWrites).toEqual([])
  })

  it('keeps prevExpiry absent for a legacy write and present-null for "had no expiry"', () => {
    const legacy = rw('e1')
    delete legacy.prevExpiry
    const b = bindPlanEvents({ recordWrites: [legacy, rw('e2', 't-nbi', { prevExpiry: null })], events: [] }, REC_TYPES)
    expect('prevExpiry' in b.recordWrites[0]).toBe(false)
    expect(b.recordWrites[1].prevExpiry).toBeNull()
    expect(JSON.parse(JSON.stringify(b.recordWrites[0]))).not.toHaveProperty('prevExpiry')
  })

  it('does not mutate the plan', () => {
    const plan = { recordWrites: [rw('e1')], events: [ev('e1')] }
    bindPlanEvents(plan, REC_TYPES)
    expect(plan.recordWrites[0]).not.toHaveProperty('event')
  })
})

describe('chunkCommitCalls', () => {
  const bound = (n: number, unbound = 0) => ({
    recordWrites: Array.from({ length: n }, (_, i) => rw(`e${i}`)),
    licenseWrites: [],
    unboundEvents: Array.from({ length: unbound }, (_, i) => ev(`u${i}`)),
  })
  const items = (c: { recordWrites: unknown[]; licenseWrites: unknown[]; events: unknown[] }) =>
    c.recordWrites.length + c.licenseWrites.length + c.events.length

  it('chunk size is at most 1,000 items and 200 ids', () => {
    expect(COMMIT_CHUNK_ITEMS).toBeLessThanOrEqual(1000)
    expect(COMMIT_CONFIRM_CHUNK_IDS).toBeLessThanOrEqual(200)
  })

  it('an empty plan makes no calls', () => {
    expect(chunkCommitCalls(bound(0), [])).toEqual([])
  })

  it('splits 2,500 writes into 1,000 / 1,000 / 500, none over the limit, order kept', () => {
    const calls = chunkCommitCalls(bound(2500), [])
    expect(calls.map(items)).toEqual([1000, 1000, 500])
    expect(calls.flatMap((c) => c.recordWrites.map((w) => w.employeeId))).toEqual(Array.from({ length: 2500 }, (_, i) => `e${i}`))
  })

  it('record and licence writes share the 1,000-item budget', () => {
    const calls = chunkCommitCalls({ recordWrites: bound(990).recordWrites, licenseWrites: Array.from({ length: 20 }, (_, i) => lw(`l${i}`)), unboundEvents: [] }, [])
    expect(calls.map(items)).toEqual([1000, 10])
  })

  it('write chunks come first, then unbound-event chunks, then confirmation-only chunks of at most 200', () => {
    const ids = Array.from({ length: 450 }, (_, i) => `s${i}`)
    const calls = chunkCommitCalls(bound(1200, 1500), ids)
    expect(calls.map((c) => [c.recordWrites.length, c.events.length, c.confirmSubmissionIds.length])).toEqual([
      [1000, 0, 0], [200, 0, 0],
      [0, 1000, 0], [0, 500, 0],
      [0, 0, 200], [0, 0, 200], [0, 0, 50],
    ])
  })

  it('attaches each chunk\'s staging fences to its confirmation call; a legacy plan (no fences) sends none and a partly fenced chunk carries only its own', () => {
    const ids = Array.from({ length: 250 }, (_, i) => `s${i}`)
    const fences = { s0: '2026-11-27T10:00:00.12+00:00', s199: '2026-11-27T10:00:00+00:00', s200: '2026-11-27T10:00:00.123456+00:00' }
    const fenced = chunkCommitCalls(bound(0), ids, fences)
    expect(fenced.map((c) => c.confirmSubmissionFences)).toEqual([
      { s0: fences.s0, s199: fences.s199 },
      { s200: fences.s200 },
    ])
    // a restarted Finish replays the persisted plan: legacy plan -> the key is absent (the function reads absent as "unfenced")
    for (const c of chunkCommitCalls(bound(0), ids)) expect('confirmSubmissionFences' in c).toBe(false)
    for (const c of chunkCommitCalls(bound(0), ids, {})) expect('confirmSubmissionFences' in c).toBe(false)
  })

  it('a plan that only confirms renewals still makes confirmation calls', () => {
    const calls = chunkCommitCalls(bound(0), ['s1', 's2'])
    expect(calls).toEqual([{ recordWrites: [], licenseWrites: [], events: [], confirmSubmissionIds: ['s1', 's2'] }])
  })
})
