// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the barracks occupancy key rename. Issue #1455.
//
// The fixture is the PRE-migration world: public.deployment_stat_daily (the columns and the primary key that
// matter) holding 40 synthetic source='sheet' barracks_occupancy rows whose keys have exactly the prefixes and
// lengths production's old keys have, built from FILLER characters (never names), spread over several days (20,
// most shared by several rows), plus distractors the rename must not touch: a manual-source row that wears an
// old-shaped key, another metric wearing one, same-prefix keys of another length, a right-length key with another
// prefix, and a free-form manual room.
//
// FIDELITY: the `pre-fix` arms set `payload: ''`, so the migration is NOT applied and the world stays in its old
// shape: the rename check must come back with 40 rows missing, and the old-shape check must hold. That is what
// proves the fixture really models what the migration repairs.
import fs from 'node:fs'

const MIGRATION = 'supabase/migrations/20261014120000_deployment_stats_barracks_neutral_keys.sql'

// Old-shaped keys: <10-char room-group prefix> + filler, at the four lengths production's keys have.
const OLD = {
  ds1234: 'room_1234_' + 'x'.repeat(18), // length 28
  ns1234: 'room_1234_' + 'y'.repeat(7),  // length 17
  ds1567: 'room_1567_' + 'p'.repeat(6),  // length 16
  ns1567: 'room_1567_' + 'q'.repeat(5),  // length 15
}
const NEW = { ds1234: 'room_1234_ds', ns1234: 'room_1234_ns', ds1567: 'room_1567_ds', ns1567: 'room_1567_ns' }
// Fail loudly if the fixture ever drifts from the shapes the migration matches on.
for (const [k, len] of [['ds1234', 28], ['ns1234', 17], ['ds1567', 16], ['ns1567', 15]]) {
  if (OLD[k].length !== len) throw new Error(`fixture key ${k} has length ${OLD[k].length}, expected ${len}`)
}

const METRIC = 'barracks_occupancy'
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
// Day offsets from 2026-07-08. 9 + 5 + 6 + 20 = 40 rows; value 1..3 so a mis-moved row would change a day's sum.
const PLAN = [
  ['ds1234', range(0, 8)],    //  9 rows
  ['ns1234', range(3, 7)],    //  5 rows
  ['ds1567', range(10, 15)],  //  6 rows
  ['ns1567', range(0, 19)],   // 20 rows
]
const TARGETS_OLD = PLAN.flatMap(([k, days]) => days.map((n) => ({ n, metric: METRIC, dim: OLD[k], source: 'sheet', value: 1 + (n % 3) })))
const TARGETS_NEW = TARGETS_OLD.map((r) => ({ ...r, dim: NEW[PLAN.find(([k]) => OLD[k] === r.dim)[0]] }))
if (TARGETS_OLD.length !== 40) throw new Error('fixture must hold 40 target rows')

const DISTRACT = [
  { n: 2, metric: METRIC, dim: OLD.ds1234, source: 'manual', value: 7 },                 // right shape, wrong source
  { n: 4, metric: 'resigned', dim: OLD.ns1234, source: 'sheet', value: 5 },              // right shape, another metric
  { n: 5, metric: METRIC, dim: 'room_1234_' + 'z'.repeat(3), source: 'sheet', value: 2 }, // same prefix, length 13
  { n: 5, metric: METRIC, dim: 'room_1567_' + 'w'.repeat(10), source: 'sheet', value: 3 }, // same prefix, length 20
  { n: 6, metric: METRIC, dim: 'room_9999_' + 'x'.repeat(18), source: 'sheet', value: 4 }, // length 28, other prefix
  { n: 6, metric: METRIC, dim: 'Room 2A', source: 'manual', value: 9 },                  // free-form manual room
]

const DAY0 = "DATE '2026-07-08'"
const tuple = (r) => `(${DAY0} + ${r.n}, '${r.metric}', '${r.dim}', ${r.value}, '${r.source}')`
const COLS = 'day, metric_key, dim, value, source'
const insert = (rows) => `INSERT INTO public.deployment_stat_daily (${COLS}) VALUES\n  ${rows.map(tuple).join(',\n  ')};`

// PRE-migration world.
const fixture = `
CREATE TABLE public.deployment_stat_daily (
  day        date        NOT NULL,
  metric_key text        NOT NULL,
  dim        text        NOT NULL DEFAULT '',
  value      numeric     NOT NULL,
  source     text        NOT NULL CHECK (source IN ('sheet', 'app', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, metric_key, dim, source)
);
${insert([...TARGETS_OLD, ...DISTRACT])}
`

// payload = the migration under test.
const payload = fs.readFileSync(MIGRATION, 'utf8')

/** The rows of `selectSql` must equal `tuples` exactly (both directions of EXCEPT); an empty list means "no rows". */
const setEq = (selectSql, tuples, cols, label) => tuples.length === 0
  ? `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${selectSql}) s;
      IF c <> 0 THEN RAISE EXCEPTION '${label}: % rows, expected none', c; END IF; END $t$;`
  : `DO $t$ DECLARE extra int; missing int; BEGIN
      SELECT count(*) INTO extra FROM ((${selectSql}) EXCEPT SELECT * FROM (VALUES ${tuples.join(', ')}) AS e(${cols})) x;
      SELECT count(*) INTO missing FROM ((SELECT * FROM (VALUES ${tuples.join(', ')}) AS e(${cols})) EXCEPT (${selectSql})) x;
      IF extra <> 0 OR missing <> 0 THEN RAISE EXCEPTION '${label}: % unexpected, % missing', extra, missing; END IF;
    END $t$;`

const NEW_KEYS_SQL = Object.values(NEW).map((k) => `'${k}'`).join(', ')
const ALL = 'SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily'
const NEW_KEY_ROWS = `${ALL} WHERE metric_key = '${METRIC}' AND source = 'sheet' AND dim IN (${NEW_KEYS_SQL})`
const OTHER_ROWS = `${ALL} WHERE NOT (metric_key = '${METRIC}' AND source = 'sheet' AND dim IN (${NEW_KEYS_SQL}))`

/** The 40 target rows carry exactly their new keys (right key, right day, right value), and nothing else does. */
const renamedExactly = setEq(NEW_KEY_ROWS, TARGETS_NEW.map(tuple), COLS, 'renamed rows')
/** Per-day SUM(value) of the whole metric, from the JS data (never from the migration's own arithmetic). */
const sumsOf = (rows) => {
  const byDay = new Map()
  for (const r of rows.filter((x) => x.metric === METRIC)) byDay.set(r.n, (byDay.get(r.n) ?? 0) + r.value)
  return [...byDay].map(([n, total]) => `(${DAY0} + ${n}, ${total})`)
}
const SUMS_SQL = `SELECT day, sum(value) FROM public.deployment_stat_daily WHERE metric_key = '${METRIC}' GROUP BY day`
const sumsUnchanged = (rows) => setEq(SUMS_SQL, sumsOf(rows), 'day, total', 'per-day sums')
const distractorsUntouched = setEq(OTHER_ROWS, DISTRACT.map(tuple), COLS, 'distractors')
/** Count of barracks sheet rows whose key still has an old shape (prefix + one of the four lengths). */
const noOldShape = `DO $t$ DECLARE c int; BEGIN
  SELECT count(*) INTO c FROM public.deployment_stat_daily
   WHERE metric_key = '${METRIC}' AND source = 'sheet' AND left(dim, 10) IN ('room_1234_', 'room_1567_') AND length(dim) IN (28, 17, 16, 15);
  IF c <> 0 THEN RAISE EXCEPTION 'old-shaped keys left: %', c; END IF; END $t$;`

/** Delete exact target rows (by day + key, from the JS data, not from the migration's matching rule). */
const deleteTargets = (rows) => `DELETE FROM public.deployment_stat_daily
  WHERE metric_key = '${METRIC}' AND source = 'sheet'
    AND (day, dim) IN (SELECT d, k FROM (VALUES ${rows.map((r) => `(${DAY0} + ${r.n}, '${r.dim}')`).join(', ')}) AS v(d, k));`

const WORLD_AFTER = [...TARGETS_NEW, ...DISTRACT]
const WORLD_BEFORE = [...TARGETS_OLD, ...DISTRACT]
const NEW_KEY_ROW = (dim, source) => ({ n: 30, metric: METRIC, dim, source, value: 1 })

export default {
  fixture,
  payload,
  arms: [
    // ── the rename ──
    { name: '(a) renames exactly the 40 rows, each to its own new key, keeping day and value', check: renamedExactly + noOldShape, expect: 'pass' },
    { name: '(b) the per-day sums of the metric are unchanged (days shared by several rows, a manual row and look-alikes included)',
      check: sumsUnchanged(WORLD_BEFORE), expect: 'pass' },
    { name: '(c) distractors untouched: manual-source old-shaped key, other metric, same-prefix other-length keys, other-prefix key, free-form room',
      check: distractorsUntouched, expect: 'pass' },
    { name: '(c) the whole table is exactly the expected after-world (nothing added, lost or moved)',
      check: setEq(ALL, WORLD_AFTER.map(tuple), COLS, 'whole table'), expect: 'pass' },
    { name: '(d) a second application finds nothing and changes nothing (idempotent on the already-renamed world)',
      inject: payload, check: renamedExactly + distractorsUntouched + sumsUnchanged(WORLD_BEFORE), expect: 'pass' },

    // ── off-prod / replay: nothing to rename => notice and no change, never a raise ──
    { name: '(e) empty table (a from-zero replay before any data): notice, no change, no raise',
      setup: 'TRUNCATE public.deployment_stat_daily;', check: setEq(ALL, [], COLS, 'empty table'), expect: 'pass' },
    { name: '(e) replay-shaped world (the new keys already loaded by the edited backfill, plus distractors): notice, no change',
      setup: `${deleteTargets(TARGETS_OLD)}\n${insert(TARGETS_NEW)}`,
      check: setEq(ALL, WORLD_AFTER.map(tuple), COLS, 'replay-shaped world'), expect: 'pass' },
    { name: '(e) distractors only (none of the 40 target rows present): notice, no change',
      setup: deleteTargets(TARGETS_OLD), check: setEq(ALL, DISTRACT.map(tuple), COLS, 'distractors-only world'), expect: 'pass' },

    // ── prod drift: something found but the wrong amount => loud ──
    { name: '(f) 39 target rows (one 15-char key row missing): raises with the per-key counts',
      setup: deleteTargets([TARGETS_OLD.find((r) => r.dim === OLD.ns1567 && r.n === 19)]),
      expectError: '20261014120000: expected 40 target rows (9 / 5 / 6 / 20 per key), found 39 (9 / 5 / 6 / 19)' },
    { name: '(f) 41 target rows (an extra 15-char key row): raises',
      setup: insert([{ n: 25, metric: METRIC, dim: OLD.ns1567, source: 'sheet', value: 1 }]),
      expectError: 'found 41 (9 / 5 / 6 / 21)' },
    { name: '(f) 40 target rows but the wrong split (one 28-char key row re-keyed to 17 chars): raises',
      setup: `UPDATE public.deployment_stat_daily SET dim = '${OLD.ns1234}'
        WHERE metric_key = '${METRIC}' AND source = 'sheet' AND dim = '${OLD.ds1234}' AND day = ${DAY0} + 0;`,
      expectError: 'found 40 (8 / 6 / 6 / 20)' },

    // ── a new key already present => needs a human ──
    { name: '(g) a sheet-source row already holding a new key: raises, renames nothing',
      setup: insert([NEW_KEY_ROW(NEW.ns1567, 'sheet')]), expectError: '1 barracks_occupancy row(s) already carry one of the new keys' },
    { name: '(g) a manual-source row already holding a new key: raises as well (any source)',
      setup: insert([NEW_KEY_ROW(NEW.ds1234, 'manual')]), expectError: '1 barracks_occupancy row(s) already carry one of the new keys' },
    { name: '(g) control: a new key on ANOTHER metric is not a clash',
      setup: insert([{ n: 30, metric: 'resigned', dim: NEW.ds1234, source: 'sheet', value: 1 }]),
      check: renamedExactly, expect: 'pass' },

    // ── (h) PRE-FIX fidelity: payload '' => the migration is NOT applied, the world keeps its old shape ──
    { name: '(h) pre-fix: the fixture holds exactly the old shape (40 old-shaped rows + the distractors, no new key anywhere)', payload: '',
      check: setEq(ALL, WORLD_BEFORE.map(tuple), COLS, 'pre-fix world')
        + `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM public.deployment_stat_daily WHERE dim IN (${NEW_KEYS_SQL});
             IF c <> 0 THEN RAISE EXCEPTION 'pre-fix world already holds % new-key rows', c; END IF; END $t$;`
        + `DO $t$ DECLARE c int; BEGIN
             SELECT count(*) INTO c FROM public.deployment_stat_daily
              WHERE metric_key = '${METRIC}' AND source = 'sheet' AND left(dim, 10) IN ('room_1234_', 'room_1567_') AND length(dim) IN (28, 17, 16, 15);
             IF c <> 40 THEN RAISE EXCEPTION 'pre-fix world holds % old-shaped rows, expected 40', c; END IF; END $t$;`,
      expect: 'pass' },
    { name: '(h) pre-fix: without the migration the rename is absent (the check fails, so it can bite)', payload: '',
      check: renamedExactly, expectError: 'renamed rows: 0 unexpected, 40 missing' },
    { name: '(h) pre-fix: without the migration old-shaped keys remain (the old-shape check fails, so it can bite)', payload: '',
      check: noOldShape, expectError: 'old-shaped keys left: 40' },
  ],
}
