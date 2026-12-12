// Proofs for 20270205100000_demand_snapshot_pool_member_ids_backfill.sql (EW #3418 / #3054 repair of old pool-main rows).
//
// The failure each arm catches (production): a backfill that writes a wrong member list on a pool main makes the demand chart show a split that
// does not add up, or hides/invents a site (a listed member with no row reads as 0 posts), and merge_detachment trusts that list. So:
//  - allow arms: every shape the rule is meant to repair is repaired to the exact sorted list (exact, single, a proven (main, sub, linked_from) pair on/after
//    its date, the main with two proven subs);
//  - deny arms: every shape the rule must NOT guess stays NULL (the day BEFORE a pair's linked_from, a #3418-shaped pool whose main is not in the pair list, a date after the verified bound, a pair sub that is no longer the main's child or was merged away,
//    a pair sub with its own row that date, a count the proven pairs do not explain, a main a detachment_merges row touches);
//  - untouched arms: flagged / already-listed rows, sub rows, pool_member_count and pool_split_unknown are never written;
//  - a re-run changes nothing; the empty payload leaves the list NULL (the fixture is the pre-repair world); and a payload that writes the inferred list
//    without checking it against pool_member_count trips the postcondition.
// The fixture holds only the three tables the migration reads, with the columns it reads or writes; every arm inserts its own synthetic rows in `setup`.
// The pair cases use the migration's real (opaque) ids with synthetic rows.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20270205100000_demand_snapshot_pool_member_ids_backfill.sql'
const payload = fs.readFileSync(MIG, 'utf8')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const DAY = '2026-11-10'
const CALC = '2026-11-10T23:55:00+08' // the main row's computed_at

// Main ids sort AFTER their subs, so a list that is not sorted would read {main, sub}.
const M = id(900), S = id(100)
const OTHER = id(800), O_SUB = id(200)

// The proven pairs of the migration (main, sub, linked_from).
const P1 = 'c3b99646-d395-4360-b259-6203c1fb1cf2', P1_SUB = '03744930-4862-40a1-8705-6e9753a05067', P1_FROM = '2026-10-14'
const P3 = 'd177237d-f63e-4e99-8f98-44adf773c3d2', P3_A = 'be148405-3706-433c-842c-c9fdd38af207', P3_B = '16890bb4-61e1-4e26-b34e-419916e974e4', P3_FROM = '2026-11-27'

const fixture = `
CREATE TABLE detachments (id uuid PRIMARY KEY, parent_detachment_id uuid);
CREATE TABLE demand_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_date date NOT NULL, detachment_id uuid NOT NULL, pool_detachment_id uuid,
  pool_member_count int, pool_member_ids uuid[], pool_split_unknown boolean NOT NULL DEFAULT false,
  computed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, snapshot_date));
CREATE TABLE detachment_merges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), src_id uuid, dst_id uuid);
`

const det = (d, parent = null) =>
  `INSERT INTO detachments (id, parent_detachment_id) VALUES ('${d}', ${parent ? `'${parent}'` : 'NULL'});`
const snap = (d, pool, count, o = {}) =>
  `INSERT INTO demand_snapshots (snapshot_date, detachment_id, pool_detachment_id, pool_member_count, pool_member_ids, pool_split_unknown, computed_at) VALUES ('${o.date ?? DAY}', '${d}', ${pool ? `'${pool}'` : 'NULL'}, ${count ?? 'NULL'}, ${o.ids ? `ARRAY[${o.ids.map((x) => `'${x}'`).join(',')}]::uuid[]` : 'NULL'}, ${o.unknown ?? false}, '${CALC}');`

const arr = (ids) => (ids ? `ARRAY[${ids.map((x) => `'${x}'`).join(',')}]::uuid[]` : 'NULL::uuid[]')
/** Assert pool_member_ids of one (site, date) row; `expected` = null means it must stay NULL. */
const assertList = (site, expected, date = DAY) => `
DO $t$ DECLARE v uuid[]; BEGIN
  IF NOT EXISTS (SELECT 1 FROM demand_snapshots WHERE detachment_id = '${site}' AND snapshot_date = '${date}') THEN RAISE EXCEPTION 'no row for ${site}'; END IF;
  SELECT pool_member_ids INTO v FROM demand_snapshots WHERE detachment_id = '${site}' AND snapshot_date = '${date}';
  IF v IS DISTINCT FROM ${arr(expected)} THEN RAISE EXCEPTION 'pool_member_ids of ${site}: expected ${expected ? expected.join(',') : 'NULL'}, got %', v; END IF;
END $t$;`
/** Assert pool_member_count and pool_split_unknown of one row are exactly what setup wrote. */
const assertScalars = (site, count, unknown = false, date = DAY) => `
DO $t$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM demand_snapshots WHERE detachment_id = '${site}' AND snapshot_date = '${date}'
                  AND pool_member_count IS NOT DISTINCT FROM ${count ?? 'NULL'} AND pool_split_unknown = ${unknown}) THEN
    RAISE EXCEPTION 'pool_member_count/pool_split_unknown of ${site} changed';
  END IF;
END $t$;`

const sorted = (...ids) => [...ids].sort()

// Scenarios (setup SQL), each a pool main on a date.
const exactPool = det(M) + det(S, M) + snap(M, M, 2) + snap(S, M, null)            // main + one stamped sub row, count 2
const singleMain = det(M) + snap(M, M, 1)                                          // a pool of one
const p1On = (date, count = 2) => det(P1) + det(P1_SUB, P1) + snap(P1, P1, count, { date }) // proven pair, the sub has no row
const p3On = (date, count = 3) => det(P3) + det(P3_A, P3) + det(P3_B, P3) + snap(P3, P3, count, { date })
const unprovenSub = det(M) + det(S, M) + snap(M, M, 2)                             // #3418 shape, but the main is not in the pair list
const mergeTouched = (merge) => p1On(P1_FROM) + merge

export default {
  fixture,
  payload,
  arms: [
    // ── Faithfulness: the pre-repair world has a NULL list ───────────────────
    { name: 'pre-repair: without the payload the proven-pair pool main has no list',
      payload: '',
      setup: p1On(P1_FROM),
      check: assertList(P1, sorted(P1_SUB, P1), P1_FROM),
      expectError: `pool_member_ids of ${P1}: expected ${sorted(P1_SUB, P1).join(',')}, got <NULL>` },

    // ── Allow: shapes the rule repairs ───────────────────────────────────────
    { name: 'exact pool: main + one stamped sub row, count 2 -> sorted list {sub, main}',
      setup: exactPool, check: assertList(M, sorted(S, M)), expect: 'pass' },
    { name: 'single main, count 1 -> {main}',
      setup: singleMain, check: assertList(M, [M]), expect: 'pass' },
    { name: 'proven pair, main row ON its linked_from date, sub has no row, count 2 -> sorted {sub, main}',
      setup: p1On(P1_FROM), check: assertList(P1, sorted(P1_SUB, P1), P1_FROM), expect: 'pass' },
    { name: 'proven pair, main row well AFTER linked_from -> sorted {sub, main}',
      setup: p1On('2026-11-20'), check: assertList(P1, sorted(P1_SUB, P1), '2026-11-20'), expect: 'pass' },
    { name: 'main with two proven subs, count 3 -> all three ids, sorted',
      setup: p3On(P3_FROM), check: assertList(P3, sorted(P3, P3_A, P3_B), P3_FROM), expect: 'pass' },

    // ── Deny: shapes it must leave NULL ──────────────────────────────────────
    { name: 'deny: the day BEFORE linked_from the sub is not yet a member (count 2 stays NULL)',
      setup: p1On('2026-10-13'), check: assertList(P1, null, '2026-10-13'), expect: 'pass' },
    { name: 'deny: a #3418-shaped pool whose main is not in the pair list stays NULL',
      setup: unprovenSub, check: assertList(M, null), expect: 'pass' },
    { name: 'deny: a pair sub that has its own row that date is not inferred',
      setup: det(P1) + det(P1_SUB, P1) + snap(P1, P1, 2, { date: P1_FROM }) + snap(P1_SUB, P1_SUB, 1, { date: P1_FROM }),
      check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: count 3 for a main with only one proven pair stays NULL',
      setup: p1On(P1_FROM, 3), check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: count 2 for a main with two proven pairs (the proven set says 3) stays NULL',
      setup: p3On(P3_FROM, 2), check: assertList(P3, null, P3_FROM), expect: 'pass' },
    { name: 'deny: a pair date AFTER 2026-12-09 (the verified bound) stays NULL',
      setup: p1On('2026-12-10'), check: assertList(P1, null, '2026-12-10'), expect: 'pass' },
    { name: 'deny: a pair sub whose parent is no longer the main stays NULL',
      setup: det(P1) + det(P1_SUB, OTHER) + snap(P1, P1, 2, { date: P1_FROM }), check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: a pair sub whose detachments row is gone stays NULL',
      setup: det(P1) + snap(P1, P1, 2, { date: P1_FROM }), check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: main with two pairs, count 2, one pair child reparented away: the survivor alone must not fill the count',
      setup: det(P3) + det(P3_A, P3) + det(P3_B, OTHER) + snap(P3, P3, 2, { date: P3_FROM }), check: assertList(P3, null, P3_FROM), expect: 'pass' },
    { name: 'deny: main with two pairs, count 2, one pair child merged away and deleted: the survivor alone must not fill the count',
      setup: det(P3) + det(P3_A, P3) + snap(P3, P3, 2, { date: P3_FROM }) + `INSERT INTO detachment_merges (src_id, dst_id) VALUES ('${P3_B}', '${OTHER}');`,
      check: assertList(P3, null, P3_FROM), expect: 'pass' },
    { name: 'deny: a detachment_merges row naming the pair sub (merged away, row gone) stays NULL',
      setup: det(P1) + snap(P1, P1, 2, { date: P1_FROM }) + `INSERT INTO detachment_merges (src_id, dst_id) VALUES ('${P1_SUB}', '${OTHER}');`,
      check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: a main that a detachment_merges row names as src stays NULL',
      setup: mergeTouched(`INSERT INTO detachment_merges (src_id, dst_id) VALUES ('${P1}', '${OTHER}');`),
      check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: a main whose child a detachment_merges row names stays NULL',
      setup: mergeTouched(`INSERT INTO detachment_merges (src_id, dst_id) VALUES ('${OTHER}', '${P1_SUB}');`),
      check: assertList(P1, null, P1_FROM), expect: 'pass' },
    { name: 'deny: a repeatable-read caller is refused before anything is written',
      setup: `BEGIN ISOLATION LEVEL REPEATABLE READ;` + p1On(P1_FROM),
      expectError: 'Run the backfill on its own, not inside a repeatable-read or serializable transaction.' },

    // ── Untouched: nothing but the list of a repairable main is written ─────
    { name: 'untouched: flagged main, already-listed main, sub rows, counts and flags stay as written',
      setup: exactPool
        + det(OTHER) + det(O_SUB, OTHER) + snap(OTHER, OTHER, 2, { unknown: true })                                  // flagged: skipped
        + det(id(801)) + snap(id(801), id(801), 2, { ids: [id(801), id(5)] })                                         // already listed: kept
        + det(id(802)) + det(id(201), id(802)) + snap(id(802), id(802), null),                                        // NULL count: skipped
      check: assertList(M, sorted(S, M))
        + assertList(S, null)
        + assertList(OTHER, null) + assertScalars(OTHER, 2, true)
        + assertList(id(801), [id(801), id(5)]) + assertScalars(id(801), 2)
        + assertList(id(802), null) + assertScalars(id(802), null)
        + assertScalars(M, 2) + assertScalars(S, null),
      expect: 'pass' },

    // ── Re-run is a no-op ────────────────────────────────────────────────────
    { name: 're-run: the payload applied twice leaves the same lists (and the same NULLs)',
      setup: exactPool + p1On(P1_FROM) + unprovenSub.replaceAll(M, id(803)).replaceAll(S, id(202)),
      check: payload + assertList(M, sorted(S, M)) + assertList(S, null) + assertList(P1, sorted(P1_SUB, P1), P1_FROM) + assertList(id(803), null)
        + assertScalars(M, 2) + assertScalars(P1, 2, false, P1_FROM),
      expect: 'pass' },

    // ── Postcondition CONTROL: the inferred list is only written when it matches the count ──
    { name: 'CONTROL: a payload that writes the inferred list without the count check trips the postcondition',
      payload: (() => {
        const from = "when cnt = cardinality(inferred) and not broken then 'inferred' else 'left' end"
        if (!payload.includes(from)) throw new Error('CONTROL: the inferred-count condition was not found in the migration')
        return payload.split(from).join("else 'inferred' end")
      })(),
      setup: p1On(P1_FROM, 3),
      expectError: `pool_member_ids backfill: 1 postcondition(s) failed: ${P1} on ${P1_FROM}: list has 2 member(s), pool_member_count is 3` },
  ],
}
