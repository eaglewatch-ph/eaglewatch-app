import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import fixturesJson from './__fixtures__/pool-fixtures.json'
import { fixtureWorld, DEFAULT_START_OFFSET, type FixtureFile } from './__fixtures__/pool-fixtures'
import {
  renderParityTap, renderStatsRollbackTap, assertNoTopLevelTxControl, stripOuterTransaction, oldSnapshotWriterSql, statsCopyProblems,
  DEFAULT_START_OFFSET as GENERATOR_START_OFFSET,
} from '../../scripts/sub-detachments/gen-tap.mjs'
import { buildPoolAtom } from './pool-inputs'
import { computePoolFigures } from './relievers'

// The JSON import's inferred union (optional keys as `undefined` on other members) is not assignable to the
// index-signature `expect`; the FixtureFile interface (__fixtures__/pool-fixtures.ts) is the contract.
const file = fixturesJson as unknown as FixtureFile

describe('pool fixtures — TS core matches the expected §4 figures', () => {
  for (const fx of file.fixtures) {
    for (const [mainKey, e] of Object.entries(fx.expect)) {
      it(`${fx.name} · ${mainKey}`, () => {
        const w = fixtureWorld(fx)
        const dets = fx.detachments
        const memberIds = dets.filter((d) => d.key === mainKey || d.parent === mainKey).map((d) => d.key)
        const atom = buildPoolAtom({
          mainId: mainKey, memberIds,
          relieverRatio: dets.find((d) => d.key === mainKey)?.ratio ?? null,
          idofRows: memberIds.flatMap((m) => w.ledgerByDet.get(m) ?? []),
          staff: w.staff.filter((s) => s.detachment_id !== null && memberIds.includes(s.detachment_id)),
          overdueIds: w.overdueIds, mainOfficeId: w.mainOfficeId, today: w.today,
        })
        const f = computePoolFigures(atom)
        expect({ onDuty: atom.onDuty, incoming: atom.incoming, regDs: atom.regDs, regNs: atom.regNs, augDs: atom.augDs, augNs: atom.augNs,
          weekPeakDs: atom.weekPeakDs, weekPeakNs: atom.weekPeakNs, weekRed: atom.weekRed, todayRed: atom.todayRedDs + atom.todayRedNs,
          k: atom.k, memberCount: atom.memberIds.length })
          .toEqual({ onDuty: e.onDuty, incoming: e.incoming, regDs: e.regDs, regNs: e.regNs, augDs: e.augDs, augNs: e.augNs,
            weekPeakDs: e.weekPeakDs, weekPeakNs: e.weekPeakNs, weekRed: e.weekRed, todayRed: e.todayRed, k: e.k, memberCount: e.memberCount })
        expect(f.neededToday).toBe(e.neededToday)
        expect(f.regularGap).toBe(e.regularGap)
        expect(f.cushion).toBe(e.cushion)
        expect(f.relieverDemandFrac).toBeCloseTo(e.relieverDemandFrac, 9)
        expect(f.relieversNeeded).toBe(e.relieversNeeded)
        expect(f.lackingRelievers).toBe(e.lackingRelievers)
        expect(f.status).toBe(e.status)
      })
    }
  }

  it('the over-reduction fixture really exceeds the posts on BOTH shifts (so the clamp is exercised)', () => {
    const fx = file.fixtures.find((f) => f.name === 'over-reduction-both-shifts')!
    const w = fixtureWorld(fx)
    const atom = buildPoolAtom({
      mainId: 'ov', memberIds: ['ov'], relieverRatio: '4:1', idofRows: w.idofByDet.get('ov') ?? [],
      staff: w.staff, overdueIds: w.overdueIds, mainOfficeId: w.mainOfficeId, today: w.today,
    })
    expect(atom.weekPeakDs).toBeLessThan(5)
    expect(atom.weekPeakNs).toBeLessThan(4)
    expect(atom.regDs + atom.regNs).toBe(0)
    const f = computePoolFigures(atom)
    expect(f.neededToday).toBe(0)
    expect(f.regularGap).toBe(atom.onDuty)
  })
})

describe('generated parity pgTAP is fresh', () => {
  it('supabase/tests/sub_detachments_parity.test.sql matches the fixtures', () => {
    const onDisk = readFileSync(join(process.cwd(), 'supabase/tests/sub_detachments_parity.test.sql'), 'utf8')
    expect(onDisk).toBe(renderParityTap(file.fixtures))
  })

  it('the generator and the TS world apply the same default start offset', () => {
    expect(GENERATOR_START_OFFSET).toBe(DEFAULT_START_OFFSET)
  })
})

describe('generated stats + rollback pgTAP is fresh', () => {
  const readRepo = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
  const rollback = () => readRepo('docs/runbooks/2026-10-12-sub-detachments-rollback.sql')

  it('supabase/tests/sub_detachments_stats_rollback.test.sql matches the rollback file', () => {
    const onDisk = readRepo('supabase/tests/sub_detachments_stats_rollback.test.sql')
    expect(onDisk).toBe(renderStatsRollbackTap(rollback()))
  })

  it('the rollback file restores the OLD snapshot writer byte for byte, and carries no placeholder', () => {
    expect(rollback()).toContain(oldSnapshotWriterSql())
    expect(rollback()).not.toMatch(/<PASTE|TODO|PLACEHOLDER/i)
  })

  it('compute_deployment_stats in the migration is the live body copied verbatim, only section 2b changed', () => {
    expect(statsCopyProblems()).toEqual([])
  })
})

describe('rollback file transaction control', () => {
  const rb = readFileSync(join(process.cwd(), 'docs/runbooks/2026-10-12-sub-detachments-rollback.sql'), 'utf8')

  it('passes once the two outer lines are removed (the restored function’s own BEGIN / END; are dollar-quoted)', () => {
    const stripped = stripOuterTransaction(rb)
    expect(stripped).toContain('RETURN v_count;\nEND;')
    expect(() => assertNoTopLevelTxControl(stripped)).not.toThrow()
  })

  it('throws when a top-level COMMIT; survives', () => {
    expect(() => assertNoTopLevelTxControl(stripOuterTransaction(rb) + '\n  COMMIT;\n')).toThrow(/top-level COMMIT/)
    expect(() => renderStatsRollbackTap(rb.replace('COMMIT;', 'COMMIT; -- done\nCOMMIT;'))).toThrow(/top-level/i)
  })

  it('throws on ROLLBACK;, END; and START TRANSACTION; at the top level, and on an unstripped BEGIN;', () => {
    for (const stmt of ['ROLLBACK;', 'END;', 'start transaction;', 'BEGIN;']) {
      expect(() => assertNoTopLevelTxControl(`select 1;\n${stmt}\n`)).toThrow()
    }
    expect(() => renderStatsRollbackTap(rb + '\nROLLBACK;\n')).toThrow(/ROLLBACK/)
  })

  it('catches every spelling of a top-level transaction statement, also after another statement on the line', () => {
    for (const stmt of [
      'COMMIT TRANSACTION;', 'COMMIT WORK;', 'commit and chain;', 'COMMIT AND NO CHAIN;', 'END TRANSACTION;', 'ABORT;', 'ROLLBACK WORK;',
      'BEGIN TRANSACTION;', 'BEGIN ISOLATION LEVEL SERIALIZABLE;', 'START TRANSACTION READ ONLY;', 'select 1; COMMIT;', 'update t set a = 1;COMMIT;',
      'select 1; -- $$ is only a comment\nCOMMIT;', '/* $$ */ select 1;\nCOMMIT;', "select 'it''s'; -- it's\nCOMMIT;", 'select 1;\nCOMMIT',
    ]) {
      expect(() => assertNoTopLevelTxControl(stmt), stmt).toThrow(/top-level/i)
    }
  })

  it('does not flag CASE ... END, quoted or commented keywords', () => {
    for (const ok of [
      'select case when a then 1 else 2 end as x, y from t;', 'select case when a then 1 else 2 end;', 'select case when a then 1 end\n, b from t;',
      "select 'COMMIT;' as s;", 'select 1 as "end";', '-- COMMIT;\nselect 1;', '/* ROLLBACK; */ select 1;', 'select 1; -- BEGIN;\nselect 2;',
      'do $$ begin perform 1; commit; end $$;',
    ]) {
      expect(() => assertNoTopLevelTxControl(ok), ok).not.toThrow()
    }
  })

  it('ignores an END; that sits inside a dollar-quoted body', () => {
    expect(() => assertNoTopLevelTxControl('create function f() returns int language plpgsql as $function$\nBEGIN\n  return 1;\nEND;\n$function$;\nselect 1;')).not.toThrow()
    expect(() => assertNoTopLevelTxControl('do $$ begin perform 1; end; $$;')).not.toThrow()
  })

  it('needs exactly one outer BEGIN; and COMMIT; line', () => {
    expect(() => stripOuterTransaction('select 1;')).toThrow(/exactly one/)
    expect(() => stripOuterTransaction(rb + '\nBEGIN;\n')).toThrow(/exactly one/)
  })
})
