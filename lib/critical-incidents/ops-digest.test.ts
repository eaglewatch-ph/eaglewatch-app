// lib/critical-incidents/ops-digest.test.ts
import { describe, it, expect } from 'vitest'
import { buildOpsDigest, buildOwnerDigests } from './ops-digest'
import type { CiStatsNow } from '@/lib/ci-stats/types'

// past_target is a SQL-computed field now (exact age vs resolve_days), not
// something a reader derives from the ROUNDED age_days — see CiCase. This builder
// DERIVES the default from whatever age_days a case is given so every existing
// case below keeps the meaning it had, and a case can still state past_target
// explicitly to model the divergence the production bug turned on.
const c = (o: Partial<CiStatsNow['cases'][number]>): CiStatsNow['cases'][number] => {
  const age_days = o.age_days ?? 20
  return {
    id: 'x', ref: 'INC-1', age_days, past_target: age_days > 14, criticality: 8, risk: 'red', type: 'Robbery', site: 'McDo A', detachment_id: 'd',
    owner_id: 'u1', owner_name: 'A. Claro', sa_name: 'B. Gemma', cctv_state: 'requested', created_at: '2026-08-15', blockers: ['cctv_not_given'], ...o,
  }
}
const now = (over: Partial<CiStatsNow>): CiStatsNow => ({
  generated_at: '2026-09-04T23:00:00Z', targets: { resolve_days: 14, email_days: 2 },
  tiles: { open: 1, past_target: 1, past_30d: 0, oldest_days: 20, oldest_ref: 'INC-1', oldest_id: 'x', median_age_days: 20, awaiting_email: 0, awaiting_past_target: 0, cctv_outstanding: 1, cctv_no_form: 1 },
  owners: [], age_buckets: { lt7: 0, d7_14: 0, d14_30: 1, gt30: 0 }, cases: [c({})], awaiting: [], ...over,
})

describe('buildOpsDigest', () => {
  it('returns null when nothing is outstanding', () => {
    expect(buildOpsDigest(now({ cases: [c({ age_days: 3, blockers: [], cctv_state: 'none' })], tiles: { ...now({}).tiles, past_target: 0, cctv_outstanding: 0 } }), 'https://app')).toBeNull()
  })
  it('lists the three sections with one line per case and a board link', () => {
    const d = buildOpsDigest(now({ awaiting: [{ id: 'y', ref: 'INC-2', site: 'McDo B', detachment_id: 'e', type: 'Theft', risk: 'orange', criticality: 5, resolved_at: '2026-08-30', days: 5 }] }), 'https://app')!
    expect(d.title).toBe('Critical incidents — 1 past target · 1 awaiting email · 1 CCTV outstanding')
    expect(d.body).toContain('OPEN PAST TARGET (1)')
    expect(d.body).toContain('INC-1 · McDo A · Robbery · R · crit 8 · 20 d · A. Claro · CCTV not given')
    expect(d.body).toContain('AWAITING EMAIL (1)')
    expect(d.body).toContain('INC-2 · McDo B · Theft · 5 d since resolved')
    expect(d.body).toContain('https://app/dashboard/reports/securityassistant/critical-incident/stats?view=board')
  })
  // Coordinator review: every prior fixture used cctv_state 'requested' and age_days
  // 20 vs a target of 14 — deleting the 'form' arm, or loosening age_days > target to
  // >=, kept the suite green. These two pin exactly those branches (positive-controlled
  // by hand: each mutation below was applied, confirmed red, then reverted — see the
  // commit message for the transcript).
  it('the cctv_state "form" arm counts as outstanding, same as "requested" — and is not counted as past target on its own', () => {
    const d = buildOpsDigest(now({ cases: [c({ id: 'f', ref: 'INC-F', age_days: 3, blockers: ['cctv_form_missing'], cctv_state: 'form' })] }), 'https://app')!
    expect(d.body).toContain('OPEN PAST TARGET (0)')
    expect(d.body).toContain('CCTV OUTSTANDING (1)')
    expect(d.body).toContain('INC-F · McDo A · Robbery · R · crit 8 · 3 d · A. Claro · CCTV form missing')
  })
  it('trusts SQL past_target over the ROUNDED age_days (the finding-9 regression)', () => {
    // The production shape: a case aged 14.25 days. ci_stats_now rounds age_days
    // to 14 for display, so the old `c.age_days > target` test said 14 > 14 =
    // false and dropped it — while tiles.past_target, which uses the exact age,
    // counted it. If it was the only outstanding case the cron reported
    // "nothing outstanding". age_days here is the rounded 14, past_target the
    // truth from SQL; the digest must list it.
    const d = buildOpsDigest(now({ cases: [c({ id: 'r', ref: 'INC-R', age_days: 14, past_target: true, blockers: [], cctv_state: 'none' })] }), 'https://app')
    expect(d).not.toBeNull()
    expect(d!.body).toContain('OPEN PAST TARGET (1)')
    expect(d!.body).toContain('INC-R')
  })
  it('an owner digest is raised on SQL past_target too, not the rounded age', () => {
    const ds = buildOwnerDigests(now({ cases: [c({ id: 'r', ref: 'INC-R', age_days: 14, past_target: true, blockers: [], cctv_state: 'none', owner_id: 'u9', owner_name: 'C. Owner' })] }), 'https://app')
    expect(ds.map((d) => d.ownerId)).toEqual(['u9'])
  })
  it('a case exactly at the resolve-days target is not "past" it — only strictly older counts', () => {
    const d = buildOpsDigest(now({ cases: [c({ id: 'e', ref: 'INC-E', age_days: 14, blockers: [], cctv_state: 'form' })] }), 'https://app')!
    // age_days (14) === targets.resolve_days (14): must NOT land in OPEN PAST TARGET.
    // cctv_state 'form' keeps the digest non-null (and legitimately puts INC-E in the
    // CCTV OUTSTANDING section below) without touching the age boundary under test —
    // so the check is "no case line follows the OPEN PAST TARGET header", not "INC-E
    // never appears in the body anywhere".
    expect(d.body).toContain('OPEN PAST TARGET (0)')
    const lines = d.body.split('\n')
    const headerIdx = lines.findIndex((l) => l.startsWith('OPEN PAST TARGET'))
    expect(lines[headerIdx + 1]).toBe('')   // straight to the blank separator — no case line was pushed
  })
})
describe('buildOwnerDigests', () => {
  it('one per owner with a case past target or CCTV outstanding; unowned cases go to nobody', () => {
    const out = buildOwnerDigests(now({ cases: [c({}), c({ id: 'z', ref: 'INC-3', owner_id: 'u2', owner_name: 'J. Floro', age_days: 5, blockers: [], cctv_state: 'none' }), c({ id: 'w', ref: 'INC-4', owner_id: null, owner_name: null })] }), 'https://app')
    expect(out.map((o) => o.ownerId)).toEqual(['u1'])
    // Fixture case x is both past target (age 20 > 14) AND cctv_state 'requested' — the
    // plan's test literally expected only the first clause, but buildOwnerDigests joins
    // both reasons when both are true (that's the point of the "or" in the summary logic).
    expect(out[0].caseIds).toEqual(['x']); expect(out[0].summary).toBe('1 case past target, 1 CCTV hand-over outstanding')
  })
  it('the cctv_state "form" arm alone qualifies an owner, not just "requested"', () => {
    const out = buildOwnerDigests(now({ cases: [c({ id: 'f', ref: 'INC-F', owner_id: 'u3', owner_name: 'K. Reyes', age_days: 3, blockers: ['cctv_form_missing'], cctv_state: 'form' })] }), 'https://app')
    expect(out.map((o) => o.ownerId)).toEqual(['u3'])
    expect(out[0].summary).toBe('1 CCTV hand-over outstanding')   // not "case past target" — age 3 is well under the 14-day target
  })
  it('a case exactly at the resolve-days target does not qualify an owner on its own', () => {
    const out = buildOwnerDigests(now({ cases: [c({ id: 'e', ref: 'INC-E', owner_id: 'u4', owner_name: 'M. Cruz', age_days: 14, blockers: [], cctv_state: 'none' })] }), 'https://app')
    expect(out).toEqual([])   // age 14 === target 14 (not >), and cctv_state 'none' — neither disjunct is true
  })
})
