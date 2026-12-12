// Parity of the TS duty engine (buildDutyLedger) with the SQL helper sa_engine_open_start_at (migration 20261020100001), which the
// SA insert trigger and the own-Trash function use to find the Start an End pairs with. The SQL side runs the SAME golden timelines in
// scripts/sql-arms/20261020100001-sa-soundoff-guards.mjs, so the two pairing rules (first-of-consecutive-Starts, the 24h replace /
// pair rules, the inclusive 24h boundary) cannot drift apart.
//
// Ties are deliberately NOT a golden case: two Ends at the same instant are paired only once by buildDutyLedger, and WHICH of them is
// loader-dependent (ledger-loader reads sa_soundoffs unordered), so the engine has no deterministic tie answer to compare against. This
// harness also filters to rows strictly before the probe, so it cannot see a tie at all. The tie rule lives in the own-Trash function
// (a sibling live End at the same millisecond that stays keeps the settled duty closed) and is proved by the "3c tied Ends [R4-B1]" arms
// and their control in scripts/sql-arms/20261020100001-sa-soundoff-guards-writes.mjs.
import { describe, it, expect } from 'vitest'
import golden from '../../../scripts/sql-arms/fixtures/20261020-sa-open-start-parity.json'
import { buildDutyLedger, PAIRING_SETTINGS, type SoundoffInput } from '@/lib/sa-payroll/duty-ledger'

type Ev = { id: string; type: string; at: string; deleted?: boolean }

/** Which Start does an End filed at `at` pair with, according to the engine? null = none. */
function pairedStartId(events: Ev[], at: string): string | null {
  const seen = events.filter((e) => !e.deleted && Date.parse(e.at) < Date.parse(at))
  const soundoffs: Array<SoundoffInput & { id: string }> = seen.map((e) => ({
    id: e.id,
    submittedAt: e.at,
    // the engine drops status 'day_off' rows from the pairing stream whatever their type
    type: e.type === 'end' ? 'end' : 'start',
    status: e.type === 'day_off' ? 'day_off' : 'on_duty',
    shift: 'DS',
  }))
  soundoffs.push({ id: '__probe', submittedAt: at, type: 'end', status: 'on_duty', shift: 'DS' })
  const ledger = buildDutyLedger({
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    soundoffs,
    activities: [],
    coverups: [],
    settings: PAIRING_SETTINGS,
  })
  const duty = ledger.duties.find((d) => d.endAt === at)
  if (!duty) return null
  const start = seen.find((e) => e.type === 'start' && e.at === duty.startAt)
  return start ? start.id : null
}

describe('buildDutyLedger vs sa_engine_open_start_at golden timelines', () => {
  for (const t of golden.timelines) {
    for (const q of t.queries) {
      it(`${t.name}: an End at ${q.at} pairs with ${q.expect ?? 'nothing'}`, () => {
        expect(pairedStartId(t.events as Ev[], q.at)).toBe(q.expect)
      })
    }
  }
})
