import { describe, it, expect } from 'vitest'
import { notableChanges, type Insight } from './insights'
import { NBSP } from './format'
import { FIXTURE } from './__fixtures__/result'
import type { CiStatsResult, CiStatsNow } from './types'

// notableChanges now takes the viewer (L2 is admin-only — D3). Every case below
// is written from an ADMIN viewer, which is the only one that sees all the rules,
// so 'nc' supplies that and the assertions stay about the RULES. The admin gate
// itself is covered by its own two cases in the L2 block.
type NC = typeof notableChanges
const nc = (cur: Parameters<NC>[0], prev: Parameters<NC>[1], now: Parameters<NC>[2]) => notableChanges(cur, prev, now, { isAdmin: true })

const NOW: CiStatsNow = { generated_at: '2026-09-04T00:00:00Z', targets: { resolve_days: 14, email_days: 2 },
  tiles: { open: 0, past_target: 0, past_30d: 0, oldest_days: 0, oldest_ref: null, oldest_id: null, median_age_days: 0, awaiting_email: 0, awaiting_past_target: 0, cctv_outstanding: 0, cctv_no_form: 0 },
  owners: [], age_buckets: { lt7: 0, d7_14: 0, d14_30: 0, gt30: 0 }, cases: [], awaiting: [] }
const quiet: CiStatsResult = { ...FIXTURE, kpis: { ...FIXTURE.kpis, open_past_30d: 0, given_no_form: 0, cctv_outstanding: 0 }, series_risk: [], cctv: { ...FIXTURE.cctv, outstanding: [] }, delivery: { ...FIXTURE.delivery, status: { ...FIXTURE.delivery.status, bounced: 0, failed: 0 }, awaiting: [] }, repeat_sites: [], by_sa: [], type_totals: [] }
const ids = (xs: Insight[]) => xs.map((x) => x.rule)

describe('live rules', () => {
  it('L1 Code Blue', () => {
    expect(ids(nc({ ...quiet, series_risk: [{ bucket: '2026-08-01', risk: 'blue', n: 1 }] }, null, NOW))).toContain('L1')
    expect(ids(nc(quiet, null, NOW))).not.toContain('L1')
  })
  it('L2 is ADMIN-ONLY — an SA or supervisor must not be told a report bounced', () => {
    // D3: delivery data is internal. ci_delivery_status is SECURITY DEFINER, so
    // ci_stats() hands real delivery counts to every viewer and each consumer
    // self-gates; this rule did not, so Notable changes printed 'N reports
    // bounced or failed to send' to non-admins (Codex review 2026-09-11).
    const withBounces = { ...quiet, delivery: { ...quiet.delivery, status: { ...quiet.delivery.status, bounced: 3 } } }
    expect(ids(notableChanges(withBounces, null, NOW, { isAdmin: true }))).toContain('L2')
    expect(ids(notableChanges(withBounces, null, NOW, { isAdmin: false }))).not.toContain('L2')
  })
  it('L2 bounced or failed report', () => {
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, status: { ...quiet.delivery.status, bounced: 1 } } }, null, NOW))).toContain('L2')
    expect(ids(nc(quiet, null, NOW))).not.toContain('L2')
  })
  it('L3 open past 30 days, with count and oldest', () => {
    const r = nc({ ...quiet, kpis: { ...quiet.kpis, open_past_30d: 15, oldest_open_days: 50, oldest_open_site: 'McDo Guiguinto' } }, null, NOW)
    expect(r.find((x) => x.rule === 'L3')?.text).toBe(`15 open cases past 30 days · oldest 50${NBSP}d at McDo Guiguinto`)
    expect(ids(nc(quiet, null, NOW))).not.toContain('L3')
  })
  it('L4 CCTV outstanding more than 7 days or unknown date', () => {
    const o = { id: 'a', ref: 'INC-1', site: 'S', detachment_id: 'd', stage: 'open' as const, requested_at: null, days_since: null, form: false }
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [o] } }, null, NOW))).toContain('L4')
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [{ ...o, requested_at: '2026-09-01', days_since: 3 }] } }, null, NOW))).not.toContain('L4')
  })
  it('L4 boundary: exactly 7 days must not fire (fires on > 7, not >= 7)', () => {
    // NOW.generated_at is the anchor, so the boundary is set by requested_at — the
    // rounded `days_since` beside it is display only and is no longer read.
    const o = { id: 'a', ref: 'INC-1', site: 'S', detachment_id: 'd', stage: 'open' as const, requested_at: '2026-08-28T00:00:00Z', days_since: 7, form: false }
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [o] } }, null, NOW))).not.toContain('L4')
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [{ ...o, requested_at: '2026-08-27T00:00:00Z', days_since: 8 }] } }, null, NOW))).toContain('L4')
  })
  it('L4 counts EXACT elapsed days from requested_at, not the ROUNDED days_since (regression)', () => {
    // The finding-9 shape on a third field. NOW.generated_at is 2026-09-04T00:00:00Z and
    // this request is 7.4 days old, which ci_stats ROUNDS to a days_since of 7 — so the
    // old `days_since > 7` was 7 > 7 and the request read as on time, while it is four
    // tenths of a day past the seven-day line. days_since is set to the value the RPC
    // really would emit, so a rule that reads it again fails here.
    const o = { id: 'a', ref: 'INC-1', site: 'S', detachment_id: 'd', stage: 'open' as const, requested_at: '2026-08-27T14:24:00Z', days_since: 7, form: false }
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [o] } }, null, NOW))).toContain('L4')
    // Still a boundary and not a mute: six tenths of a day short of the line, same
    // rounded 7, must not fire.
    const early = { ...o, requested_at: '2026-08-28T09:36:00Z' }
    expect(ids(nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [early] } }, null, NOW))).not.toContain('L4')
  })
  it('L4 counts an unknown request date off requested_at, the field the count comes from', () => {
    // Both columns are null together in the RPC, so this cannot diverge in production —
    // it pins that the rule reads the timestamp, which is what the count now derives from.
    const o = { id: 'a', ref: 'INC-1', site: 'S', detachment_id: 'd', stage: 'open' as const, requested_at: null, days_since: 3, form: false }
    const r = nc({ ...quiet, cctv: { ...quiet.cctv, outstanding: [o] } }, null, NOW)
    expect(ids(r)).toContain('L4')
    expect(r.find((x) => x.rule === 'L4')?.text).toContain('1 with no request date')
  })
  it('L5 resolved but not emailed past the email target', () => {
    const a = { id: 'a', ref: 'INC-2', site: 'S', detachment_id: 'd', resolved_at: '2026-08-20T00:00:00Z', days: 15 }
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [a] } }, null, NOW))).toContain('L5')
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [{ ...a, resolved_at: '2026-09-03T00:00:00Z', days: 1 }] } }, null, NOW))).not.toContain('L5')
  })
  it('L5 boundary: exactly email_days must not fire (fires on >, not >=)', () => {
    // quiet.meta.targets.email_days (from FIXTURE) is 2, and NOW.generated_at is the
    // anchor — so the boundary is set by resolved_at, not by the rounded `days`.
    const a = { id: 'a', ref: 'INC-2', site: 'S', detachment_id: 'd', resolved_at: '2026-09-02T00:00:00Z', days: quiet.meta.targets.email_days }
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [a] } }, null, NOW))).not.toContain('L5')
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [{ ...a, resolved_at: '2026-09-01T21:36:00Z' }] } }, null, NOW))).toContain('L5')
  })
  it('L5 counts EXACT elapsed days from resolved_at, not the ROUNDED days (regression)', () => {
    // 2.04 days past resolution against a 2-day target. ci_stats rounds `days` to one
    // decimal, so the payload says 2.0, the old `days > email_days` was 2 > 2, and a
    // report an hour past the delivery target read as on target — while the
    // `awaiting_past_target` tile beside it, counted in SQL from the exact interval,
    // was already counting it. This is the expression that tile uses.
    const a = { id: 'a', ref: 'INC-2', site: 'S', detachment_id: 'd', resolved_at: '2026-09-01T23:02:24Z', days: 2 }
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [a] } }, null, NOW))).toContain('L5')
    // An hour the other side of the line, same rounded 2: must not fire.
    const early = { ...a, resolved_at: '2026-09-02T00:57:36Z' }
    expect(ids(nc({ ...quiet, delivery: { ...quiet.delivery, awaiting: [early] } }, null, NOW))).not.toContain('L5')
  })
  it('L6 a site with two or more incidents in the last 30 days', () => {
    const now = { ...NOW, cases: [
      { id: '1', ref: 'a', age_days: 3, past_target: false, criticality: 5, risk: 'red' as const, type: 'T', site: 'X', detachment_id: 'd1', owner_id: null, owner_name: null, sa_name: null, cctv_state: 'none' as const, created_at: '2026-09-01', blockers: [] },
      { id: '2', ref: 'b', age_days: 9, past_target: false, criticality: 5, risk: 'red' as const, type: 'T', site: 'X', detachment_id: 'd1', owner_id: null, owner_name: null, sa_name: null, cctv_state: 'none' as const, created_at: '2026-08-26', blockers: [] } ] }
    expect(ids(nc(quiet, null, now))).toContain('L6')
    expect(ids(nc(quiet, null, { ...now, cases: now.cases.slice(0, 1) }))).not.toContain('L6')
  })
  it('L6 open-cases arm counts calendar days from created_at, not the ROUNDED age_days (regression)', () => {
    // NOW.generated_at is 2026-09-04T00:00:00Z = 2026-09-04 08:00 PHT. Both cases were
    // created 2026-08-04 23:00 PHT — 30.4 days earlier, which ci_stats_now ROUNDS to an
    // age_days of 30. Reading the threshold off that display value let them through
    // `age_days <= 30`; counting PHT calendar days puts them 31 days back, which is what
    // "two or more incidents in the last 30 days" actually means.
    const base = { ref: 'a', age_days: 30, past_target: false, criticality: 5, risk: 'red' as const, type: 'T', site: 'X',
      detachment_id: 'd1', owner_id: null, owner_name: null, sa_name: null, cctv_state: 'none' as const, blockers: [] }
    const tooOld = { ...NOW, cases: [
      { ...base, id: '1', created_at: '2026-08-04T15:00:00Z' },
      { ...base, id: '2', created_at: '2026-08-04T15:00:00Z' } ] }
    expect(ids(nc(quiet, null, tooOld))).not.toContain('L6')
    // One PHT day later is inside the window, so the rule still fires — the fix is a
    // boundary correction, not a mute.
    const inside = { ...NOW, cases: tooOld.cases.map((c) => ({ ...c, created_at: '2026-08-05T15:00:00Z' })) }
    expect(ids(nc(quiet, null, inside))).toContain('L6')
  })
  it('L6 repeat_sites arm gates on last_day recency, not just span_days clustering (regression, spec §5)', () => {
    // quiet.meta.to (from FIXTURE) is 2026-08-30. A cluster whose incidents
    // are close together (span_days <= 30) but long resolved (last_day ~66
    // days before meta.to) must NOT read as "N incidents in 30 days" — that
    // is the false alert the bug produced by testing clustering, not recency.
    const staleCluster = { detachment_id: 'd2', site: 'Y', n: 2, open: 0, same_type: false, top_type: 'T', span_days: 10, last_day: '2026-06-25' }
    expect(ids(nc({ ...quiet, repeat_sites: [staleCluster] }, null, NOW))).not.toContain('L6')
    // Same shape, but the cluster's last incident is recent (within 30 days
    // of meta.to) — must fire.
    const recentCluster = { ...staleCluster, last_day: '2026-08-25' }
    expect(ids(nc({ ...quiet, repeat_sites: [recentCluster] }, null, NOW))).toContain('L6')
  })
  it('L7 an SA whose median filing lag exceeds 48 h on ≥ 3 incidents', () => {
    const sa = { sa_id: 's', name: 'D. Aquino', filed: 3, open: 0, lag_p50_h: 87, over_24h: 3, cctv_requested: 0, form_missing: 0, crit_med: 5, agency_med: 1, guard_med: 5, hours: 0, time_missing: 0 }
    expect(nc({ ...quiet, by_sa: [sa] }, null, NOW).find((x) => x.rule === 'L7')?.text).toBe(`Filing lag · D. Aquino median 87${NBSP}h vs 24${NBSP}h target`)
    expect(ids(nc({ ...quiet, by_sa: [{ ...sa, filed: 2 }] }, null, NOW))).not.toContain('L7')
  })
})

describe('comparative rules (cmp only)', () => {
  const prev: CiStatsResult = { ...quiet, type_totals: [{ type: 'Robbery', risk: 'blue', n: 3 }], kpis: { ...quiet.kpis, ttr_p50_d: 8, resolved_n: 10 } }
  it('C1 a type at ≥ 2× the previous window on a base ≥ 3; C2 median time to resolve up ≥ 50 % on ≥ 5 resolved', () => {
    const cur = { ...quiet, type_totals: [{ type: 'Robbery', risk: 'blue' as const, n: 6 }], kpis: { ...quiet.kpis, ttr_p50_d: 12, resolved_n: 10 } }
    const r = ids(nc(cur, prev, NOW))
    expect(r).toContain('C1'); expect(r).toContain('C2')
    expect(ids(nc(cur, null, NOW))).not.toContain('C1')
    expect(ids(nc({ ...cur, type_totals: [{ type: 'Robbery', risk: 'blue', n: 5 }], kpis: { ...cur.kpis, ttr_p50_d: 11 } }, prev, NOW))).toEqual(expect.not.arrayContaining(['C1', 'C2']))
  })
})

it('orders by severity and caps at six', () => {
  // Trigger all nine rules (L1-L7 + C1/C2) so the cap is genuinely exercised —
  // deleting .slice(0, 6) from notableChanges would make this test fail.
  const busy: CiStatsResult = { ...quiet,
    series_risk: [{ bucket: 'b', risk: 'blue', n: 1 }],
    delivery: { ...quiet.delivery, status: { ...quiet.delivery.status, failed: 1 }, awaiting: [{ id: 'a', ref: 'r', site: 's', detachment_id: 'd', resolved_at: '2026-08-26T00:00:00Z', days: 9 }] },
    kpis: { ...quiet.kpis, open_past_30d: 2, oldest_open_days: 40, ttr_p50_d: 12, resolved_n: 10 },
    cctv: { ...quiet.cctv, outstanding: [{ id: 'c', ref: 'r', site: 's', detachment_id: 'd', stage: 'open', requested_at: null, days_since: null, form: false }] },
    repeat_sites: [{ detachment_id: 'd3', site: 'Z', n: 2, open: 0, same_type: false, top_type: 'T', span_days: 5, last_day: '2026-08-28' }],
    type_totals: [{ type: 'T', risk: 'red', n: 6 }],
    by_sa: [{ sa_id: 's', name: 'X', filed: 3, open: 0, lag_p50_h: 60, over_24h: 3, cctv_requested: 0, form_missing: 0, crit_med: 5, agency_med: 5, guard_med: 5, hours: 0, time_missing: 0 }] }
  const prev = { ...quiet, type_totals: [{ type: 'T', risk: 'red' as const, n: 3 }], kpis: { ...quiet.kpis, ttr_p50_d: 8, resolved_n: 10 } }
  const r = nc(busy, prev, NOW)
  // All nine (L1-L7, C1, C2) fire on these fixtures — proof the cap is
  // genuinely exercised. ORDER keeps the six highest-priority and drops
  // C1, L7, C2; deleting .slice(0, 6) would make r.length 9, not 6.
  expect(r.length).toBe(6)
  expect(ids(r)).toEqual(['L1', 'L2', 'L3', 'L4', 'L5', 'L6'])
  expect(ids(r)).not.toContain('C1')
  expect(ids(r)).not.toContain('L7')
  expect(ids(r)).not.toContain('C2')

  // L5 counts `delivery.awaiting` (resolved, not emailed). Opening the lag card with no
  // bar named re-queried on the emailed basis, whose only allowed stage is `emailed` —
  // the population the insight names could not appear in the drill it opened.
  expect(r.find((i) => i.rule === 'L5')?.view).toBe('lag|bar=awaiting')
})
