import { describe, it, expect } from 'vitest'
import { canonicalLedger, fingerprintLedger, LEDGER_FINGERPRINT_VERSION } from '@/lib/sa-payroll/ledger-fingerprint'
import { buildDutyLedger, type LedgerInput } from '@/lib/sa-payroll/duty-ledger'
import { splitOnDutyNow } from '@/lib/sa-payroll/on-duty-now'

// May 1–15 2026 (PHT). 00:00Z = 08:00 PHT.
function base(): LedgerInput {
  return {
    periodStart: '2026-05-01',
    periodEnd: '2026-05-15',
    settings: { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 },
    soundoffs: [
      { id: 's1', submittedAt: '2026-05-02T00:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },
      { id: 's2', submittedAt: '2026-05-02T10:00:00+00:00', type: 'end', status: 'on_duty', shift: 'DS' },
    ],
    activities: [
      { kind: 'inspection_sp', bucket: 'mcdo', startAt: '2026-05-02T01:00:00.000Z', endAt: '2026-05-02T02:00:00+00:00' },
      { kind: 'incident', bucket: 'operation', startAt: '2026-05-02T03:00:00+00:00', endAt: null },
    ],
    coverups: [
      { dtrEntryId: 'd1', workDate: '2026-05-03', detachmentName: 'McDo X', clientName: "McDonald's", shift: 'DS',
        timeIn: '2026-05-03T00:00:00+00:00', timeOut: '2026-05-03T12:00:00+00:00', hoursWorked: 12, deepLink: '/x', scopeKey: 'det-1|store-1' },
    ],
  }
}
const fp = (i: LedgerInput) => fingerprintLedger({ periodStart: i.periodStart, periodEnd: i.periodEnd, summary: buildDutyLedger(i) })

// GOLDEN: a fixed ledger pinned as canonical JSON AND its sha-256. If this fails you changed
// the canonical form or the engine's output shape: that invalidates every stored fingerprint,
// so BUMP LEDGER_FINGERPRINT_VERSION (and update both pins) in the same change. Every
// pending DMC stored under the old version is then sent back to re-submit (approval-check.ts).
// The activities below are chronological in the engine's output but the canonical form sorts
// them (admin < mcdo < operation by serialised key), so dropping the array sort fails this.
function golden(): LedgerInput {
  const b = base()
  b.soundoffs.push({ id: 's3', submittedAt: '2026-05-04T14:00:00+00:00', type: 'start', status: 'on_duty', shift: 'NS' })
  b.activities.push({ kind: 'other_activity', bucket: 'admin', startAt: '2026-05-04T01:00:00Z', endAt: '2026-05-04T02:00:00Z' })
  return b
}
const GOLDEN_VERSION = 1
const GOLDEN_CANONICAL = "[1,\"2026-05-01\",\"2026-05-15\",{\"activities\":[{\"bucket\":\"admin\",\"endAt\":1777860000000,\"kind\":\"other_activity\",\"mins\":60,\"offDuty\":true,\"startAt\":1777856400000},{\"bucket\":\"mcdo\",\"endAt\":1777687200000,\"kind\":\"inspection_sp\",\"mins\":60,\"offDuty\":false,\"startAt\":1777683600000},{\"bucket\":\"operation\",\"endAt\":1777694400000,\"kind\":\"incident\",\"mins\":60,\"offDuty\":false,\"startAt\":1777690800000}],\"coverUps\":[{\"clientName\":\"McDonald's\",\"detachmentName\":\"McDo X\",\"hours\":12,\"shift\":\"DS\",\"timeIn\":1777766400000,\"timeOut\":1777809600000,\"workDate\":\"2026-05-03\"}],\"dayOffs\":[],\"duties\":[{\"activeMins\":120,\"coverupOverlapMins\":0,\"durationMins\":600,\"endAt\":1777716000000,\"flags\":[],\"idleGaps\":[{\"endAt\":1777683600000,\"mins\":60,\"startAt\":1777680000000},{\"endAt\":1777690800000,\"mins\":60,\"startAt\":1777687200000},{\"endAt\":1777716000000,\"mins\":360,\"startAt\":1777694400000}],\"idleMins\":480,\"otMins\":0,\"regularMins\":600,\"shift\":\"DS\",\"startAt\":1777680000000,\"workDate\":\"2026-05-02\"}],\"openDuties\":[{\"at\":1777903200000,\"kind\":\"unpaired_start\",\"workDate\":\"2026-05-04\"}],\"totals\":{\"activeMins\":120,\"bucketMins\":{\"admin\":60,\"mcdo\":60,\"operation\":60},\"coverupCount\":1,\"coverupMins\":720,\"dayOffCount\":0,\"dayOffWorkMins\":0,\"idleMins\":480,\"openDutyCount\":1,\"otMins\":0,\"regularMins\":600,\"workedMins\":600}}]"
const GOLDEN_SHA256 = 'b17dd88c131f71457b1548c88d62ff79a162a7f419c29cbcb51d4317fd2877be'

describe('fingerprintLedger golden (bump LEDGER_FINGERPRINT_VERSION if this changes)', () => {
  it('pins the version, the canonical JSON and the sha-256 of a fixed ledger', () => {
    const g = golden()
    const args = { periodStart: g.periodStart, periodEnd: g.periodEnd, summary: buildDutyLedger(g) }
    expect(LEDGER_FINGERPRINT_VERSION).toBe(GOLDEN_VERSION)
    expect(canonicalLedger(args)).toBe(GOLDEN_CANONICAL)
    expect(fingerprintLedger(args)).toBe(GOLDEN_SHA256)
  })
  it('the golden JSON leads with the version (a bump always changes the digest)', () => {
    expect(JSON.parse(GOLDEN_CANONICAL)[0]).toBe(LEDGER_FINGERPRINT_VERSION)
  })
})

describe('fingerprintLedger', () => {
  it('is a sha-256 hex digest and the version is 1', () => {
    expect(fp(base())).toMatch(/^[0-9a-f]{64}$/)
    expect(LEDGER_FINGERPRINT_VERSION).toBe(1)
  })
  it('is stable across input order', () => {
    const b = base(); b.soundoffs.reverse(); b.activities.reverse()
    expect(fp(b)).toBe(fp(base()))
  })
  it('timestamp format: the same instant as +00:00 and Z hashes the same', () => {
    const b = base()
    b.soundoffs[0] = { ...b.soundoffs[0], submittedAt: '2026-05-02T00:00:00.000Z' }
    expect(fp(b)).toBe(fp(base()))
  })
  it('changes when an in-period duty changes (End time moved)', () => {
    const b = base(); b.soundoffs[1] = { ...b.soundoffs[1], submittedAt: '2026-05-02T11:00:00+00:00' }
    expect(fp(b)).not.toBe(fp(base()))
  })
  it('changes when an in-period sound-off is soft-deleted (row leaves the input → open duty)', () => {
    const b = base(); b.soundoffs.pop()
    expect(fp(b)).not.toBe(fp(base()))
  })
  it('changes when a sound-off becomes a day-off', () => {
    const b = base(); b.soundoffs[0] = { ...b.soundoffs[0], status: 'day_off' }
    expect(fp(b)).not.toBe(fp(base()))
  })
  it('changes when an in-period activity interval or bucket changes, or one is added', () => {
    const b1 = base(); b1.activities[0] = { ...b1.activities[0], endAt: '2026-05-02T02:30:00Z' }
    const b2 = base(); b2.activities[0] = { ...b2.activities[0], bucket: 'operation' }
    const b3 = base(); b3.activities.push({ kind: 'other_activity', bucket: 'admin', startAt: '2026-05-04T01:00:00Z', endAt: '2026-05-04T02:00:00Z' })
    for (const b of [b1, b2, b3]) expect(fp(b)).not.toBe(fp(base()))
  })
  it('changes when an in-period cover-up changes', () => {
    const b = base(); b.coverups[0] = { ...b.coverups[0], hoursWorked: 8 }
    expect(fp(b)).not.toBe(fp(base()))
  })
  it('settings change that moves the numbers → changes (regular/OT split)', () => {
    const b = base(); b.settings = { ...b.settings, regularDutyHours: 8 }   // the 10h duty now has OT
    expect(fp(b)).not.toBe(fp(base()))
  })
  it('PAD ZONE: a next-period sound-off filed on end+1 that pairs with nothing does NOT change it', () => {
    const b = base()
    b.soundoffs.push({ id: 'n1', submittedAt: '2026-05-16T00:30:00Z', type: 'start', status: 'on_duty', shift: 'DS' })
    b.activities.push({ kind: 'inspection_sp', bucket: 'mcdo', startAt: '2026-05-16T02:00:00Z', endAt: '2026-05-16T03:00:00Z' })
    expect(fp(b)).toBe(fp(base()))
  })
  it('PAD ZONE (start edge): a complete duty and an activity on start−1 do NOT change it', () => {
    const b = base()
    b.soundoffs.push({ id: 'p1', submittedAt: '2026-04-30T14:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' }) // 22:00 PHT Apr 30
    b.soundoffs.push({ id: 'p2', submittedAt: '2026-04-30T15:30:00Z', type: 'end', status: 'on_duty', shift: 'NS' })
    b.activities.push({ kind: 'inspection_sp', bucket: 'mcdo', startAt: '2026-04-30T02:00:00Z', endAt: '2026-04-30T03:00:00Z' })
    expect(fp(b)).toBe(fp(base()))
  })
  it('PAD ZONE (start edge): an overnight duty that starts on start−1 and ends in the period pairs, belongs to start−1, and does NOT change it', () => {
    const b = base()
    b.soundoffs.push({ id: 'o1', submittedAt: '2026-04-30T14:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' }) // 22:00 PHT Apr 30
    b.soundoffs.push({ id: 'o2', submittedAt: '2026-04-30T22:00:00Z', type: 'end', status: 'on_duty', shift: 'NS' })   // 06:00 PHT May 1
    expect(fp(b)).toBe(fp(base()))
    // …but an unpaired End on May 1 (its Start missing) IS an in-period open duty.
    const orphan = base()
    orphan.soundoffs.push({ id: 'o2', submittedAt: '2026-04-30T22:00:00Z', type: 'end', status: 'on_duty', shift: 'NS' })
    expect(fp(orphan)).not.toBe(fp(base()))
  })
  it('PAD ZONE: an End on end+1 that closes an in-period Start DOES change it', () => {
    const b = base()
    b.soundoffs.push({ id: 'late-start', submittedAt: '2026-05-15T14:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' }) // 22:00 PHT 15th
    const withOpen = fp(b)
    b.soundoffs.push({ id: 'late-end', submittedAt: '2026-05-15T23:00:00Z', type: 'end', status: 'on_duty', shift: 'NS' })   // 07:00 PHT 16th
    expect(fp(b)).not.toBe(withOpen)
  })
  it('a cover-up the Day-Off / Start moved to another post or store (scopeKey only) does NOT change it: a moved cell is not a pay change (#2947 R3-B1)', () => {
    const b = base()
    b.coverups = b.coverups.map((c) => ({ ...c, scopeKey: '|store-2' }))
    expect(fp(b)).toBe(fp(base()))
  })
  it('delete-and-refile with identical content (new ids) does NOT change it', () => {
    const b = base()
    b.soundoffs = b.soundoffs.map((s) => ({ ...s, id: `${s.id}-refiled` }))
    b.coverups = b.coverups.map((c) => ({ ...c, dtrEntryId: 'd1-new', deepLink: '/y' }))
    expect(fp(b)).toBe(fp(base()))
  })
  it('changes when the period window changes', () => {
    const b = base()
    expect(fingerprintLedger({ periodStart: '2026-05-01', periodEnd: '2026-05-16', summary: buildDutyLedger(b) }))
      .not.toBe(fp(b))
  })
})

describe('fingerprintLedger ignores the "On duty now" view', () => {
  // golden() ends on an unpaired Start (2026-05-04 14:00Z) — the one splitOnDutyNow lifts out.
  const args = (summary: ReturnType<typeof buildDutyLedger>) => ({ periodStart: '2026-05-01', periodEnd: '2026-05-15', summary })
  it('is identical with and without the on-duty marker, whatever the clock says', () => {
    const raw = buildDutyLedger(golden())
    expect(raw.pairableOpenIdx).toBe(0)
    const marked = { ...raw, onDutyNow: raw.openDuties[0] }
    expect(fingerprintLedger(args(marked))).toBe(fingerprintLedger(args(raw)))
    expect(canonicalLedger(args(marked))).toBe(canonicalLedger(args(raw)))
    expect(canonicalLedger(args(raw))).toBe(GOLDEN_CANONICAL)
    // the engine output is clock-free: building twice gives the same digest
    expect(fingerprintLedger(args(buildDutyLedger(golden())))).toBe(GOLDEN_SHA256)
  })
  it('the raw summary stays the fingerprint input: splitting it changes only the counts, not the engine output', () => {
    const raw = buildDutyLedger(golden())
    const split = splitOnDutyNow(raw, '2026-05-04T15:00:00.000Z')
    expect(split.onDutyNow).not.toBeNull()
    expect(raw.openDuties).toHaveLength(1)
    expect(fingerprintLedger(args(raw))).toBe(GOLDEN_SHA256)
  })
})
