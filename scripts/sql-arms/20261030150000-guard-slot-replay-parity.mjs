// scripts/sql-arms/20261030150000-guard-slot-replay-parity.mjs
// Arms for 20261030150000_guard_slot_replay_parity.sql: replay-from-zero only ever sees "index and unique key absent", so
// the other starting states (live already has both; the key under another name or column order; a wider composite key;
// a deferrable key; duplicate rows; a squatter on the key's name; the file run twice) are exercised here against a
// throwaway Postgres.
//
// The two tables are sliced out of 000_bootstrap_out_of_band.sql verbatim (the replay's real tables: primary keys only).
//
// Proves: (j) the fixture is faithful: the pre-fix state has neither object and the app's upsert fails 42P10; (a) both
// absent -> idx_gsh_det_time (detachment_id, changed_at DESC) and the live-named, non-deferrable UNIQUE key, and the
// upsert now works; (b) prod shape -> no-op (same oids); (b2) key under another name / reversed column order -> no-op,
// no second key; (b3) index present, key absent -> only the key is added; (b4) key present, index absent -> only the index
// is added; (b5) a WIDER composite key is not a match; (c) duplicates + no key -> raises with the group count (never
// values), nothing changed, the index rolled back too; (c3) a squatter on the key's name -> clear exception; (c4) a
// DEFERRABLE key -> exception; (d) second run is a no-op. CONTROLS that must FAIL: no duplicate count lets the ADD
// CONSTRAINT's own error through; matching by name only adds a second key; dropping the "exactly two columns" test
// treats a wider key as a match; a non-atomic run leaves the index behind after the block raises.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { assert, id, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261030150000_guard_slot_replay_parity.sql'
const BOOTSTRAP = 'supabase/migrations/000_bootstrap_out_of_band.sql'

const migration = fs.readFileSync(MIG, 'utf8')
for (const needle of ["SET LOCAL lock_timeout = '3s';", "SET LOCAL statement_timeout = '60s';"]) {
  if (!migration.includes(needle)) throw new Error(`migration is missing: ${needle}`)
}
// The whole file, in ONE transaction, as the migration runner applies it.
const payload = `BEGIN;\n${migration}\nCOMMIT;`
const blocks = migration.match(/^DO \$\$[\s\S]*?^END \$\$;$/gm) ?? []
if (blocks.length !== 1) throw new Error(`expected 1 DO block, found ${blocks.length}`)
const indexStmt = migration.match(/^CREATE INDEX IF NOT EXISTS idx_gsh_det_time[^;]*;$/m)?.[0]
if (!indexStmt) throw new Error('index statement not found')

// Controls: text mutations that throw when their target is absent, so they can never silently become no-ops.
const mutate = (from, to, what) => {
  if (!migration.includes(from)) throw new Error(`control: ${what} not found in the migration payload`)
  return `BEGIN;\n${migration.replace(from, () => to)}\nCOMMIT;`
}
const noDupCount = mutate('IF v_dup > 0 THEN', 'IF false THEN', 'the duplicate check')
const byNameOnly = mutate(`  WHERE c.contype IN ('u', 'p')
    AND c.conrelid = 'public.branch_guard_slots'::regclass
    AND array_length(c.conkey, 1) = 2
    AND c.conkey @> ARRAY[v_det_att, v_slot_att]
    AND c.conkey <@ ARRAY[v_det_att, v_slot_att];`, `  WHERE c.contype IN ('u', 'p')
    AND c.conrelid = 'public.branch_guard_slots'::regclass
    AND c.conname = 'branch_guard_slots_detachment_id_slot_number_key';`, 'the shape match')
const anyContaining = mutate(`    AND array_length(c.conkey, 1) = 2
    AND c.conkey @> ARRAY[v_det_att, v_slot_att]
    AND c.conkey <@ ARRAY[v_det_att, v_slot_att];`, `    AND c.conkey @> ARRAY[v_det_att, v_slot_att];`, 'the exact-two-columns test')

const D1 = 1, D2 = 2

const table = (name) => slice(BOOTSTRAP, `CREATE TABLE IF NOT EXISTS public.${name} (`, ');')
const fixture = `
${table('branch_guard_slots')}
${table('guard_slot_history')}
`

const KEY = 'branch_guard_slots_detachment_id_slot_number_key'
const slot = (n, det, num = n) => `INSERT INTO public.branch_guard_slots (id, detachment_id, slot_number) VALUES ('${id(n)}', '${id(det)}', ${num});`
const hist = (n, det) => `INSERT INTO public.guard_slot_history (id, detachment_id, slot_number, action) VALUES ('${id(n)}', '${id(det)}', ${n}, 'assign');`
const addKey = (name = KEY, cols = 'detachment_id, slot_number', opts = '') =>
  `ALTER TABLE public.branch_guard_slots ADD CONSTRAINT ${name} UNIQUE (${cols})${opts};`
const addIndex = `CREATE INDEX idx_gsh_det_time ON public.guard_slot_history USING btree (detachment_id, changed_at DESC);`

const BGS = `'public.branch_guard_slots'::regclass`
const uniques = `(SELECT count(*) FROM pg_constraint WHERE contype IN ('u','p') AND conrelid = ${BGS} AND conname <> 'branch_guard_slots_pkey')`
const keyOid = (name = KEY) => `(SELECT oid FROM pg_constraint WHERE conrelid = ${BGS} AND conname = '${name}')`
const idxExists = `(SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_gsh_det_time')`
const idxDefOk = `(SELECT indexdef = 'CREATE INDEX idx_gsh_det_time ON public.guard_slot_history USING btree (detachment_id, changed_at DESC)'
  FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_gsh_det_time')`
const remember = `CREATE TABLE public.recorded_oid AS
  SELECT 'key' AS k, oid AS o FROM pg_constraint WHERE conrelid = ${BGS} AND contype = 'u'
  UNION ALL SELECT 'idx', oid FROM pg_class WHERE relname = 'idx_gsh_det_time' AND relnamespace = 'public'::regnamespace;`
const untouched = (k) => `(SELECT count(*) FROM public.recorded_oid r WHERE r.k = '${k}'
  AND ((r.k = 'key' AND r.o IN (SELECT oid FROM pg_constraint)) OR (r.k = 'idx' AND r.o IN (SELECT oid FROM pg_class)))) = 1`
const nothingAdded = `${assert(`${idxExists} = 0`, 'no index may remain')}
  ${assert(`${uniques} = 0`, 'no unique key may remain')}`
// The whole file in a plpgsql handler that swallows the raise: the implicit savepoint undoes everything the file did.
const swallowed = `DO $w$ BEGIN EXECUTE $q$ ${migration} $q$; EXCEPTION WHEN raise_exception THEN NULL; END $w$;`
// A NON-atomic run (used by a control): the index statement outside the handler, the block inside its own.
const swallowedNonAtomic = `${indexStmt}\n${blocks.map((b) => `DO $w$ BEGIN EXECUTE $q$ ${b} $q$; EXCEPTION WHEN raise_exception THEN NULL; END $w$;`).join('\n')}`
const upsert = `INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name) VALUES ('${id(D1)}', 1, 'Synthetic Guard')
  ON CONFLICT (detachment_id, slot_number) DO UPDATE SET guard_name = excluded.guard_name;`

export default {
  fixture,
  payload,
  arms: [
    { name: '(j) fixture is faithful: the pre-fix state has neither object and the app upsert fails 42P10 (like the replay)',
      payload: 'SELECT 1;',
      check: `${nothingAdded}
        ${assert(`(SELECT count(*) FROM pg_constraint WHERE conrelid = ${BGS}) = 1`, 'only the primary key may exist')}`,
      expect: 'pass' },
    { name: '(j2) ... and the upsert onConflict detachment_id,slot_number fails without the key',
      setup: slot(1, D1),
      payload: 'SELECT 1;',
      check: upsert,
      expectError: 'no unique or exclusion constraint matching the ON CONFLICT specification' },
    { name: '(a) both absent + clean: the index and the live-named, non-deferrable, validated unique key are created',
      setup: `${slot(1, D1)} ${slot(2, D2)} ${hist(11, D1)}`,
      check: `${assert(`${idxDefOk}`, 'idx_gsh_det_time must be btree (detachment_id, changed_at DESC)')}
        ${assert(`${uniques} = 1`, 'exactly one unique key')}
        ${assert(`(SELECT convalidated AND NOT condeferrable AND contype = 'u' FROM pg_constraint WHERE conrelid = ${BGS} AND conname = '${KEY}')`, 'live-named, validated, not deferrable')}
        ${assert(`(SELECT conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = ${BGS} AND attname = 'detachment_id'), (SELECT attnum FROM pg_attribute WHERE attrelid = ${BGS} AND attname = 'slot_number')] FROM pg_constraint WHERE conname = '${KEY}')`, 'column order detachment_id, slot_number')}
        ${assert(`(SELECT count(*) FROM public.branch_guard_slots) = 2 AND (SELECT count(*) FROM public.guard_slot_history) = 1`, 'no rows touched')}`,
      expect: 'pass' },
    { name: '(a1) ... and the app upsert now works (insert, then update on the same key)',
      setup: slot(1, D1),
      check: `${upsert}
        ${assert(`(SELECT count(*) FROM public.branch_guard_slots WHERE detachment_id = '${id(D1)}' AND slot_number = 1) = 1 AND (SELECT guard_name FROM public.branch_guard_slots WHERE detachment_id = '${id(D1)}' AND slot_number = 1) = 'Synthetic Guard'`, 'upsert updated the one row')}`,
      expect: 'pass' },
    { name: '(b) prod shape (index + key under the live names): no-op, same objects, nothing added',
      setup: `${addIndex} ${addKey()} ${remember}`,
      check: `${assert(`${idxExists} = 1 AND ${uniques} = 1`, 'still exactly one index and one key')}
        ${assert(untouched('key'), 'the key must be the very same object')}
        ${assert(untouched('idx'), 'the index must be the very same object')}`,
      expect: 'pass' },
    { name: '(b2) key under another name: no-op, no second key added next to it',
      setup: `${addKey('bgs_legacy_uniq')} ${remember}`,
      check: `${assert(`${uniques} = 1`, 'exactly one unique key (a second would be a redundant index)')}
        ${assert(`${keyOid()} IS NULL`, 'the canonical name must not be added')}
        ${assert(untouched('key'), 'the legacy key must be untouched')}`,
      expect: 'pass' },
    { name: '(b2b) key with reversed columns (slot_number, detachment_id): a match, no-op',
      setup: addKey('bgs_reversed', 'slot_number, detachment_id'),
      check: assert(`${uniques} = 1 AND ${keyOid()} IS NULL`, 'the reversed key is the key; nothing added'),
      expect: 'pass' },
    { name: '(b3) index present, key absent: only the key is added, the index is the same object',
      setup: `${addIndex} ${remember}`,
      check: `${assert(`${uniques} = 1 AND ${keyOid()} IS NOT NULL`, 'the key is added')}
        ${assert(`${idxExists} = 1`, 'still one index')}
        ${assert(untouched('idx'), 'the index must be untouched')}`,
      expect: 'pass' },
    { name: '(b4) key present, index absent: only the index is added, the key is the same object',
      setup: `${addKey()} ${remember}`,
      check: `${assert(`${idxDefOk}`, 'the index is created')}
        ${assert(`${uniques} = 1`, 'still one key')}
        ${assert(untouched('key'), 'the key must be untouched')}`,
      expect: 'pass' },
    { name: '(b5) a WIDER composite unique key (detachment_id, slot_number, guard_name) is not a match: ours is added',
      setup: addKey('bgs_wide', 'detachment_id, slot_number, guard_name'),
      check: `${assert(`${keyOid()} IS NOT NULL`, 'the exact two-column key is added')}
        ${assert(`${uniques} = 2`, 'the wide key is kept next to ours')}`,
      expect: 'pass' },
    { name: '(c) duplicates + no key: raises with the group count',
      setup: `${slot(1, D1, 1)} ${slot(2, D1, 1)} ${slot(3, D1, 1)} ${slot(4, D2, 2)} ${slot(5, D2, 2)} ${slot(6, D2, 3)}`,
      expectError: 'branch_guard_slots has 2 duplicate (detachment_id, slot_number) group(s)' },
    { name: '(c2) ... and nothing changed: the index is rolled back too, no key, no rows touched or removed',
      setup: `${slot(1, D1, 1)} ${slot(2, D1, 1)} ${swallowed}`,
      payload: 'SELECT 1;',
      check: `${nothingAdded}
        ${assert(`(SELECT count(*) FROM public.branch_guard_slots) = 2`, 'the duplicate rows are left as they were (never deduped)')}`,
      expect: 'pass' },
    { name: '(c3) a squatter on the key name (plain unique index, no constraint): clear exception',
      setup: `CREATE UNIQUE INDEX ${KEY} ON public.branch_guard_slots (guard_name);`,
      expectError: 'already exists but is not a unique key on exactly (detachment_id, slot_number)' },
    { name: '(c3b) a squatter named like the key but on the wrong columns (constraint): clear exception',
      setup: addKey(KEY, 'guard_name'),
      expectError: 'already exists but is not a unique key on exactly (detachment_id, slot_number)' },
    { name: '(c4) a DEFERRABLE key on the two columns: exception (ON CONFLICT cannot use it), nothing changed',
      setup: addKey(KEY, 'detachment_id, slot_number', ' DEFERRABLE INITIALLY DEFERRED'),
      expectError: 'DEFERRABLE unique key on (detachment_id, slot_number)' },
    { name: '(d) idempotent: applying the file twice leaves one index and one key',
      inject: payload,
      check: `${assert(`${idxDefOk}`, 'the index')}
        ${assert(`${uniques} = 1 AND ${keyOid()} IS NOT NULL`, 'one key under the live name')}`,
      expect: 'pass' },
    { name: 'CONTROL: without the duplicate count the ADD CONSTRAINT error comes through',
      payload: noDupCount,
      setup: `${slot(1, D1, 1)} ${slot(2, D1, 1)}`,
      expectError: 'could not create unique index' },
    { name: 'CONTROL: matching by name only breaks (b2) (a second key is added next to the other-named one)',
      payload: byNameOnly,
      setup: addKey('bgs_legacy_uniq'),
      check: assert(`${uniques} = 1`, 'exactly one unique key (a second would be a redundant index)'),
      expectError: 'exactly one unique key' },
    { name: 'CONTROL: dropping the exact-two-columns test breaks (b5) (a wider key is taken for the key)',
      payload: anyContaining,
      setup: addKey('bgs_wide', 'detachment_id, slot_number, guard_name'),
      check: assert(`${keyOid()} IS NOT NULL`, 'the exact two-column key is added'),
      expectError: 'the exact two-column key is added' },
    { name: 'CONTROL: a non-atomic run leaves the index behind after the block raises - the (c2) check catches it',
      setup: `${slot(1, D1, 1)} ${slot(2, D1, 1)} ${swallowedNonAtomic}`,
      payload: 'SELECT 1;',
      check: assert(`${idxExists} = 0`, 'no index may remain'),
      expectError: 'no index may remain' },
  ],
}
