// scripts/sql-arms/20261028120000-idof-detachment-fk.mjs
// Arms for 20261028120000_idof_entries_detachment_fk.sql: replay-from-zero only ever sees "FK absent", so the
// other starting states (live already has the FK; a NOT VALID one; a differently named one; look-alike FKs;
// orphan rows) are exercised here against a throwaway Postgres.
//
// The idof_entries table is sliced out of 000_bootstrap_out_of_band.sql verbatim (the replay's real table, with
// no foreign keys); detachments / the look-alike targets are stubs.
//
// Proves: (a) absent + clean -> one validated ON DELETE CASCADE FK is added, behaves (cascade, 23503); (b) present
// under the canonical name -> no-op (same constraint oid); (c) present under another name -> no-op, no second FK;
// (d) present NOT VALID + clean -> left NOT VALID, same oid; (e) NOT VALID + orphans -> raises with the count and
// the FK is untouched; (f) absent + orphans -> raises with the count and nothing is added; (g) a composite FK
// (detachment_id, x) is not a match -> the single-column FK is added; (h) an FK from detachment_id to another
// table is not a match; (i) an FK to detachments on another column is not a match; (j) the fixture is faithful:
// the pre-fix state has zero FKs on idof_entries.detachment_id, like the replay. CONTROLS that must FAIL:
// matching by name only breaks (c); never counting orphans lets the ADD CONSTRAINT's own error through (f).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { assert, id, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261028120000_idof_entries_detachment_fk.sql'
const BOOTSTRAP = 'supabase/migrations/000_bootstrap_out_of_band.sql'

const migration = fs.readFileSync(MIG, 'utf8')
// The migration's timeouts are SET LOCAL (a no-op outside a transaction); the arms judge the DO block.
for (const needle of ["SET LOCAL lock_timeout = '3s';", "SET LOCAL statement_timeout = '60s';", "NOTIFY pgrst, 'reload schema';"]) {
  if (!migration.includes(needle)) throw new Error(`migration is missing: ${needle}`)
}
const payload = slice(MIG, 'DO $$', 'END $$;')
const IDOF_TABLE = slice(BOOTSTRAP, 'CREATE TABLE IF NOT EXISTS public.idof_entries (', ');')
if (/REFERENCES/i.test(IDOF_TABLE)) throw new Error('fixture: the bootstrap idof_entries is expected to carry no foreign keys')

// Controls: text mutations that throw when their target is absent, so they can never silently become no-ops.
const mutate = (sql, from, to, what) => {
  if (!sql.includes(from)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(from, () => to)
}
// "Found by name": the shape is replaced by a name lookup.
const MATCH_FROM = `  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.idof_entries'::regclass
    AND c.confrelid = 'public.detachments'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];`
const byNameOnly = mutate(payload, MATCH_FROM, `  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.conrelid = 'public.idof_entries'::regclass AND c.conname = 'idof_entries_detachment_id_fkey';`, 'the shape match')
const noOrphanCount = mutate(payload, 'WHERE NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = i.detachment_id);',
  'WHERE false;', 'the orphan count')

const D1 = 1, D2 = 2, ORPHAN_D = 99, E1 = 11, E2 = 12, E3 = 13

const fixture = `
CREATE TABLE public.detachments (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  code uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  x    integer NOT NULL DEFAULT 0,
  UNIQUE (id, x)
);
CREATE TABLE public.other_ref (id uuid PRIMARY KEY);
${IDOF_TABLE}
INSERT INTO public.detachments (id, name) VALUES ('${id(D1)}', 'Synthetic D1'), ('${id(D2)}', 'Synthetic D2');
`

const idofRow = (n, det) =>
  `INSERT INTO public.idof_entries (id, detachment_id, request_type, shift) VALUES ('${id(n)}', '${id(det)}', 'new', 'day');`
const FK_NAME = 'idof_entries_detachment_id_fkey'
const ADD_FK = (name, opts = '') =>
  `ALTER TABLE public.idof_entries ADD CONSTRAINT ${name} FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE CASCADE${opts};`
// Remember a constraint's oid so a check can prove the very same constraint survived (a drop + re-add is not a no-op).
const rememberOid = `CREATE TABLE public.recorded_oid AS SELECT oid AS c_oid, conname FROM pg_constraint WHERE conrelid = 'public.idof_entries'::regclass AND contype = 'f';`

const SRC = `(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.idof_entries'::regclass AND attname = 'detachment_id')`
const REF = `(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.detachments'::regclass AND attname = 'id')`
// FKs of the exact shape the migration looks for (single column, detachment_id -> detachments.id).
const shapeCount = `(SELECT count(*) FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = 'public.idof_entries'::regclass
  AND c.confrelid = 'public.detachments'::regclass AND c.conkey = ARRAY[${SRC}] AND c.confkey = ARRAY[${REF}])`
// ALL foreign keys on idof_entries, whatever their shape.
const allFks = `(SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.idof_entries'::regclass AND contype = 'f')`
const fkOf = (name) => `(SELECT oid FROM pg_constraint WHERE conrelid = 'public.idof_entries'::regclass AND conname = '${name}')`
const untouched = (name) => `(SELECT count(*) FROM public.recorded_oid r WHERE r.conname = '${name}' AND r.c_oid = ${fkOf(name)}) = 1`
// The payload run inside a plpgsql handler: swallows the raise so a check can look at what is left behind.
const swallowed = `DO $w$ BEGIN EXECUTE $q$ ${payload} $q$; EXCEPTION WHEN raise_exception THEN NULL; END $w$;`
const mustRefuse = (stmt, state) => `DO $t$ BEGIN ${stmt} RAISE EXCEPTION 'NOT refused: expected ${state}';
  EXCEPTION WHEN SQLSTATE '${state}' THEN NULL; END $t$;`

export default {
  fixture,
  payload,
  arms: [
    { name: '(j) fixture is faithful: the pre-fix state has zero foreign keys on idof_entries (like the replay)',
      payload: 'SELECT 1;',
      check: `${assert(`${allFks} = 0`, 'the bootstrap idof_entries must have no FK')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.idof_entries'::regclass AND conkey @> ARRAY[${SRC}])`, 'no constraint may touch detachment_id')}`,
      expect: 'pass' },
    { name: '(a) absent + clean: one validated ON DELETE CASCADE FK is added under the canonical name',
      setup: `${idofRow(E1, D1)} ${idofRow(E2, D2)}`,
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'exactly one FK of the shape, none other')}
        ${assert(`(SELECT convalidated FROM pg_constraint WHERE conname = '${FK_NAME}' AND conrelid = 'public.idof_entries'::regclass)`, 'the added FK must be validated')}
        ${assert(`(SELECT confdeltype FROM pg_constraint WHERE conname = '${FK_NAME}' AND conrelid = 'public.idof_entries'::regclass) = 'c'`, 'ON DELETE CASCADE expected')}
        ${mustRefuse(idofRow(E3, ORPHAN_D), '23503')}
        DELETE FROM public.detachments WHERE id = '${id(D1)}';
        ${assert(`NOT EXISTS (SELECT 1 FROM public.idof_entries WHERE id = '${id(E1)}') AND EXISTS (SELECT 1 FROM public.idof_entries WHERE id = '${id(E2)}')`, 'deleting D1 removes only its IDOF line')}`,
      expect: 'pass' },
    { name: '(b) present under the canonical name: no-op (same constraint, still one)',
      setup: `${ADD_FK(FK_NAME)} ${rememberOid}`,
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'still exactly one FK')}
        ${assert(untouched(FK_NAME), 'the constraint must be the very same object')}`,
      expect: 'pass' },
    { name: '(b2) idempotent: applying the payload twice leaves the single FK',
      inject: payload,
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'one FK after a double apply')}`,
      expect: 'pass' },
    { name: '(c) present under another name: no-op, still exactly one, no second FK under the canonical name',
      setup: `${ADD_FK('legacy_idof_det_fk')} ${rememberOid}`,
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'still exactly one FK (a second would make PostgREST hint ambiguous)')}
        ${assert(untouched('legacy_idof_det_fk'), 'the other-named constraint must be untouched')}
        ${assert(`${fkOf(FK_NAME)} IS NULL`, 'no canonical-name FK may be added next to it')}`,
      expect: 'pass' },
    { name: '(d) present NOT VALID + clean: left as is (still NOT VALID, same constraint)',
      setup: `${idofRow(E1, D1)} ${ADD_FK(FK_NAME, ' NOT VALID')} ${rememberOid}`,
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'still exactly one FK')}
        ${assert(`(SELECT NOT convalidated FROM pg_constraint WHERE conname = '${FK_NAME}' AND conrelid = 'public.idof_entries'::regclass)`, 'must stay NOT VALID (never validated silently)')}
        ${assert(untouched(FK_NAME), 'the constraint must be the very same object')}`,
      expect: 'pass' },
    { name: '(e) present NOT VALID + 2 orphans: raises with the count',
      setup: `${idofRow(E1, D1)} ${idofRow(E2, ORPHAN_D)} ${idofRow(E3, ORPHAN_D)} ${ADD_FK(FK_NAME, ' NOT VALID')}`,
      expectError: 'has 2 row(s) whose detachment_id matches no detachments.id' },
    { name: '(e2) ... and leaves the NOT VALID FK untouched',
      setup: `${idofRow(E2, ORPHAN_D)} ${ADD_FK(FK_NAME, ' NOT VALID')} ${rememberOid} ${swallowed}`,
      payload: 'SELECT 1;',
      check: `${assert(`${shapeCount} = 1 AND ${allFks} = 1`, 'still exactly one FK')}
        ${assert(untouched(FK_NAME), 'the NOT VALID FK must be untouched')}
        ${assert(`(SELECT NOT convalidated FROM pg_constraint WHERE conname = '${FK_NAME}')`, 'must stay NOT VALID')}`,
      expect: 'pass' },
    { name: '(f) absent + 3 orphans: raises with the count (not the ADD CONSTRAINT error)',
      setup: `${idofRow(E1, ORPHAN_D)} ${idofRow(E2, ORPHAN_D)} ${idofRow(E3, ORPHAN_D)}`,
      expectError: 'has 3 row(s) whose detachment_id matches no detachments.id' },
    { name: '(f2) ... and adds nothing',
      setup: `${idofRow(E1, ORPHAN_D)} ${swallowed}`,
      payload: 'SELECT 1;',
      check: `${assert(`${allFks} = 0`, 'no FK may be added when orphans exist')}`,
      expect: 'pass' },
    { name: '(g) composite FK (detachment_id, x) only: not a match, the single-column FK is added next to it',
      setup: `ALTER TABLE public.idof_entries ADD COLUMN x integer NOT NULL DEFAULT 0;
        ALTER TABLE public.idof_entries ADD CONSTRAINT idof_composite_fk FOREIGN KEY (detachment_id, x) REFERENCES public.detachments(id, x);`,
      check: `${assert(`${shapeCount} = 1`, 'the single-column FK must be added')}
        ${assert(`${allFks} = 2`, 'composite FK kept + ours')}
        ${assert(`${fkOf(FK_NAME)} IS NOT NULL`, 'canonical name expected')}`,
      expect: 'pass' },
    { name: '(h) FK from detachment_id to another table: not a match, ours is added',
      setup: `ALTER TABLE public.idof_entries ADD CONSTRAINT idof_other_table_fk FOREIGN KEY (detachment_id) REFERENCES public.other_ref(id) NOT VALID;`,
      check: `${assert(`${shapeCount} = 1`, 'the detachments FK must be added')}
        ${assert(`${allFks} = 2`, 'the other-table FK kept + ours')}`,
      expect: 'pass' },
    { name: '(i) FK to detachments on another column (code): not a match, ours is added',
      setup: `ALTER TABLE public.idof_entries ADD CONSTRAINT idof_code_fk FOREIGN KEY (detachment_id) REFERENCES public.detachments(code) NOT VALID;`,
      check: `${assert(`${shapeCount} = 1`, 'the detachments(id) FK must be added')}
        ${assert(`${allFks} = 2`, 'the code FK kept + ours')}`,
      expect: 'pass' },
    { name: 'CONTROL: matching by name only breaks (c) (a second FK is added next to the other-named one)',
      payload: byNameOnly,
      setup: `${ADD_FK('legacy_idof_det_fk')}`,
      check: `${assert(`${allFks} = 1`, 'still exactly one FK')}`,
      expectError: 'still exactly one FK' },
    { name: 'CONTROL: without the orphan count (f) falls through to the ADD CONSTRAINT error',
      payload: noOrphanCount,
      setup: `${idofRow(E1, ORPHAN_D)}`,
      expectError: 'violates foreign key constraint' },
  ],
}
