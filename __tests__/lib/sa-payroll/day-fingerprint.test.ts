import { describe, it, expect } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import {
  DAY_FINGERPRINT_VERSION, canonicalDay, fingerprintDay, sliceLedgerForDay, type DayVisit,
} from '@/lib/sa-payroll/day-fingerprint'

const SUMMARY = {
  duties: [
    { startAt: '2026-05-04T00:00:00+00:00', endAt: '2026-05-04T10:00:00+00:00', workDate: '2026-05-04', shift: 'DS', durationMins: 600, regularMins: 600, otMins: 0, activeMins: 90, idleMins: 0, idleGaps: [], coverupOverlapMins: 0, flags: [] },
    { startAt: '2026-05-05T00:00:00+00:00', endAt: '2026-05-05T10:00:00+00:00', workDate: '2026-05-05', shift: 'DS', durationMins: 600, regularMins: 600, otMins: 0, activeMins: 0, idleMins: 0, idleGaps: [], coverupOverlapMins: 0, flags: [] },
  ],
  openDuties: [{ id: 'so-9', at: '2026-05-06T00:00:00+00:00', kind: 'unpaired_start', workDate: '2026-05-06' }],
  pairableOpenIdx: 0,
  dayOffs: [{ workDate: '2026-05-07' }],
  coverUps: [{ workDate: '2026-05-04', detachmentName: 'McDo X', clientName: "McDonald's", shift: 'DS', timeIn: null, timeOut: null, hours: 2, dtrEntryId: 'd1', deepLink: '/x' }],
  activities: [
    { bucket: 'mcdo', kind: 'inspection_sp', startAt: '2026-05-04T01:00:00.000Z', endAt: '2026-05-04T02:30:00.000Z', mins: 90, offDuty: false },
    // 23:30 PHT on the 4th, ends 00:30 PHT on the 5th: belongs to its START day
    { bucket: 'admin', kind: 'other_activity', startAt: '2026-05-04T15:30:00.000Z', endAt: '2026-05-04T16:30:00.000Z', mins: 60, offDuty: true },
    { bucket: 'operation', kind: 'incident', startAt: '2026-05-05T03:00:00.000Z', endAt: '2026-05-05T04:00:00.000Z', mins: 60, offDuty: false },
  ],
  totals: {},
} as unknown as LedgerSummary

const VISITS: DayVisit[] = [{
  source: 'sp_mcdo', id: 'v1', workDate: '2026-05-04', storeId: 'det-1', storeName: 'McDo X', guardName: 'Juan Dela Cruz',
  arrivedAt: '2026-05-04T01:00:00.000Z', departedAt: '2026-05-04T02:30:00.000Z', travelMins: 15, spentMins: 90,
  checks: { travelPathSigned: true, noUniformDeviations: true }, ratings: { logbook: 4 }, findings: 'All in order', label: null,
}]

const DAY = '2026-05-04'
const GOLDEN_CANONICAL = '[2,"2026-05-04",{"activities":[{"bucket":"admin","endAt":1777912200000,"kind":"other_activity","mins":60,"offDuty":true,"startAt":1777908600000},{"bucket":"mcdo","endAt":1777861800000,"kind":"inspection_sp","mins":90,"offDuty":false,"startAt":1777856400000}],"coverUps":[{"clientName":"McDonald\'s","detachmentName":"McDo X","hours":2,"shift":"DS","timeIn":null,"timeOut":null,"workDate":"2026-05-04"}],"dayOffs":[],"duties":[{"activeMins":90,"coverupOverlapMins":0,"durationMins":600,"endAt":1777888800000,"flags":[],"idleGaps":[],"idleMins":0,"otMins":0,"regularMins":600,"shift":"DS","startAt":1777852800000,"workDate":"2026-05-04"}],"openDuties":[],"totals":{"activeMins":90,"bucketMins":{"admin":60,"mcdo":90,"operation":0},"coverupHours":2,"dutyMins":600,"idleMins":0,"otMins":0,"regularMins":600},"workDate":"2026-05-04"},[{"arrivedAt":1777856400000,"checks":{"noUniformDeviations":true,"travelPathSigned":true},"departedAt":1777861800000,"findings":"All in order","guardName":"Juan Dela Cruz","label":null,"ratings":{"logbook":4},"source":"sp_mcdo","spentMins":90,"storeId":"det-1","travelMins":15,"workDate":"2026-05-04"}]]'
// v2 (storeName no longer hashed): the v1 string with the version bumped and "storeName" removed, hashed with node:crypto; the test also asserts the
// real canonicalDay output equals this string, so the pin is checked against the TS, not just the hand edit.
const GOLDEN_SHA = 'b2c23576e66647a7e4b394ef9282991eb46ce0c9e1a13665d4ce85d84fad3f54'

const fp = (s = SUMMARY, v = VISITS, d = DAY) => fingerprintDay(s, v, d)
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T

describe('day fingerprint', () => {
  it('GOLDEN: canonical form and sha-256 are pinned (bump DAY_FINGERPRINT_VERSION and both pins together if this fails)', () => {
    expect(DAY_FINGERPRINT_VERSION).toBe(2)
    expect(canonicalDay(SUMMARY, VISITS, DAY)).toBe(GOLDEN_CANONICAL)
    expect(fp()).toBe(GOLDEN_SHA)
  })
  it('is stable: the same input twice, and visit order does not matter', () => {
    const two: DayVisit[] = [VISITS[0], { ...VISITS[0], id: 'v2', source: 'det_mcdo', findings: 'x' }]
    expect(fp()).toBe(fp())
    expect(fp(SUMMARY, two)).toBe(fp(SUMMARY, [...two].reverse()))
  })
  it('flips when pay data on that day changes (a duty minute) but not when ANOTHER day changes', () => {
    const paid = clone(SUMMARY); paid.duties[0].durationMins = 601
    expect(fp(paid)).not.toBe(fp())
    const otherDay = clone(SUMMARY); otherDay.duties[1].durationMins = 1
    otherDay.dayOffs.push({ workDate: '2026-05-09' })
    expect(fp(otherDay)).toBe(fp())
  })
  it('flips when a finding (or any shown visit field) is edited', () => {
    expect(fp(SUMMARY, [{ ...VISITS[0], findings: 'All in order!' }])).not.toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], storeId: 'det-2' }])).not.toBe(fp())   // re-pointed to another detachment (same display name) -> stale
    expect(fp(SUMMARY, [{ ...VISITS[0], storeId: null }])).not.toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], checks: { ...VISITS[0].checks, travelPathSigned: false } }])).not.toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], spentMins: 91 }])).not.toBe(fp())
    expect(fp(SUMMARY, [])).not.toBe(fp())
  })
  it('v2: a store RENAME (same storeId, new storeName) is not a change to the day; storeId, guardName and label still are', () => {
    expect(fp(SUMMARY, [{ ...VISITS[0], storeName: 'McDo X (renamed)' }])).toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], storeName: null }])).toBe(fp())
    expect(canonicalDay(SUMMARY, [{ ...VISITS[0], storeName: 'McDo X (renamed)' }], DAY)).not.toContain('storeName')
    expect(fp(SUMMARY, [{ ...VISITS[0], storeId: 'det-2', storeName: 'McDo X' }])).not.toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], guardName: 'Juana Dela Cruz' }])).not.toBe(fp())
    expect(fp(SUMMARY, [{ ...VISITS[0], label: 'start · on_duty · DS' }])).not.toBe(fp())
  })
  it('ignores identity and display-only keys', () => {
    const noisy = clone(SUMMARY) as unknown as Record<string, unknown>
    noisy.pairableOpenIdx = 5
    noisy.onDutyNow = { id: 'x', at: '2026-05-04T00:00:00Z', kind: 'unpaired_start', workDate: DAY }
    ;(noisy.coverUps as Array<Record<string, unknown>>)[0].dtrEntryId = 'other'
    ;(noisy.coverUps as Array<Record<string, unknown>>)[0].deepLink = '/y'
    expect(fp(noisy as unknown as LedgerSummary, [{ ...VISITS[0], id: 'a-different-row-id' }])).toBe(fp())
  })
  it('DELETE + RE-CREATE with identical content (a NEW row id) keeps the day fingerprint (spec §3: ids are not part of the hash)', () => {
    const recreated: DayVisit[] = [{ ...VISITS[0], id: 'v1-recreated-after-delete' }]
    expect(fp(SUMMARY, recreated)).toBe(fp())
    expect(canonicalDay(SUMMARY, recreated, DAY)).toBe(GOLDEN_CANONICAL)
    // ...but the same re-created row with ANY shown content changed is a change
    expect(fp(SUMMARY, [{ ...recreated[0], findings: 'edited on re-file' }])).not.toBe(fp())
  })
  it('an activity crossing midnight belongs to its START day', () => {
    expect(sliceLedgerForDay(SUMMARY, '2026-05-04').activities.map((a) => a.kind).sort()).toEqual(['inspection_sp', 'other_activity'])
    expect(sliceLedgerForDay(SUMMARY, '2026-05-05').activities.map((a) => a.kind)).toEqual(['incident'])
  })
  it('next-period filings (a day outside this period) never enter a day of this period', () => {
    const withNext = clone(SUMMARY)
    withNext.activities.push({ bucket: 'mcdo', kind: 'inspection_sp', startAt: '2026-05-16T02:00:00.000Z', endAt: '2026-05-16T03:00:00.000Z', mins: 60, offDuty: false })
    withNext.duties.push({ ...clone(SUMMARY.duties[0]), startAt: '2026-05-16T00:00:00+00:00', workDate: '2026-05-16' })
    expect(fp(withNext)).toBe(fp())
  })
  it('a different workDate gives a different hash even for an empty day', () => {
    expect(fp(SUMMARY, [], '2026-05-08')).not.toBe(fp(SUMMARY, [], '2026-05-09'))
  })
})
