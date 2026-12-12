// scripts/sql-arms/20261029120000-bootstrap-detachment-fks.mjs
// Arms for 20261029120000_bootstrap_detachment_fks.sql: replay-from-zero only ever sees "FKs absent", so the other
// starting states (live already has them; NOT VALID ones; differently named ones; orphan rows; a later block failing
// after an earlier one added its FK) are exercised here against a throwaway Postgres.
//
// The three tables are sliced out of 000_bootstrap_out_of_band.sql verbatim (the replay's real tables, with no foreign
// keys); detachments / auth.users / the look-alike targets are stubs. The employee FKs other migrations add are
// irrelevant here and left out.
//
// Proves: (a) absent + clean -> four validated FKs under live's names and ON DELETE actions, they behave (23503 on an
// unknown parent, cascade, SET NULL); (a2) NULL temp_out_guards.detachment_id and NULL changed_by pass; (b) re-apply is a
// no-op (same constraint oids); (c) the same shapes under other names -> no-op, no second FK; (d) NOT VALID + clean ->
// left as is, same oid; (e) NOT VALID + orphans -> raises with the count and leaves the FK; (f) absent + orphans -> raises
// with the count, per table; (g) composite / other-table / other-column look-alikes are not a match; (k) whole-file: an
// orphan in a LATER block after an earlier block added its FK rolls the whole file back; (j) the fixture is faithful:
// the pre-fix state has zero FKs on these columns, like the replay. CONTROLS that must FAIL: matching by name only breaks
// (c); never counting orphans lets the ADD CONSTRAINT's own error through; counting NULLs as orphans breaks (a2); a
// per-block (non-atomic) run leaves the earlier FKs behind, which the whole-file check catches.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { assert, id, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261029120000_bootstrap_detachment_fks.sql'
const BOOTSTRAP = 'supabase/migrations/000_bootstrap_out_of_band.sql'

const migration = fs.readFileSync(MIG, 'utf8')
for (const needle of ["SET LOCAL lock_timeout = '3s';", "SET LOCAL statement_timeout = '60s';", "NOTIFY pgrst, 'reload schema';"]) {
  if (!migration.includes(needle)) throw new Error(`migration is missing: ${needle}`)
}
// The whole file, in ONE transaction, as the migration runner applies it.
const payload = `BEGIN;\n${migration}\nCOMMIT;`
// The four DO blocks, in file order.
const blocks = migration.match(/^DO \$\$[\s\S]*?^END \$\$;$/gm) ?? []
if (blocks.length !== 4) throw new Error(`expected 4 DO blocks, found ${blocks.length}`)

const table = (name) => {
  const t = slice(BOOTSTRAP, `CREATE TABLE IF NOT EXISTS public.${name} (`, ');')
  if (/REFERENCES/i.test(t)) throw new Error(`fixture: the bootstrap ${name} is expected to carry no foreign keys`)
  return t
}

// Controls: text mutations that throw when their target is absent, so they can never silently become no-ops.
// Applied to ONE block (the one that starts with the given header comment), then the file is reassembled.
const mutateBlock = (marker, from, to, what) => {
  const i = migration.indexOf(marker)
  if (i < 0) throw new Error(`control: marker ${marker} not found`)
  const j = migration.indexOf('END $$;', i)
  const part = migration.slice(i, j)
  if (!part.includes(from)) throw new Error(`control: ${what} not found in the migration payload`)
  return `BEGIN;\n${migration.slice(0, i)}${part.replace(from, () => to)}${migration.slice(j)}\nCOMMIT;`
}
const TOG = '\n-- temp_out_guards.detachment_id ->'   // the block's own header comment (the file header names the column too)
const byNameOnly = mutateBlock(TOG, `    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];`, `    AND c.conname   = 'temp_out_guards_detachment_id_fkey';`, 'the shape match')
const noOrphanCount = mutateBlock(TOG, 'WHERE t.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments p WHERE p.id = t.detachment_id);',
  'WHERE false;', 'the orphan count')
const nullsAreOrphans = mutateBlock(TOG, 'WHERE t.detachment_id IS NOT NULL AND NOT EXISTS', 'WHERE NOT EXISTS', 'the NULL exclusion')

const D1 = 1, D2 = 2, ORPHAN = 99, U1 = 21, U2 = 22

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.detachments (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  code uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  x    integer NOT NULL DEFAULT 0,
  UNIQUE (id, x)
);
CREATE TABLE public.other_ref (id uuid PRIMARY KEY);
${table('branch_guard_slots')}
${table('guard_slot_history')}
${table('temp_out_guards')}
INSERT INTO public.detachments (id, name) VALUES ('${id(D1)}', 'Synthetic D1'), ('${id(D2)}', 'Synthetic D2');
INSERT INTO auth.users (id) VALUES ('${id(U1)}'), ('${id(U2)}');
`

const bgs = (n, det) => `INSERT INTO public.branch_guard_slots (id, detachment_id, slot_number) VALUES ('${id(n)}', '${id(det)}', ${n});`
const gsh = (n, det, by) =>
  `INSERT INTO public.guard_slot_history (id, detachment_id, slot_number, action, changed_by) VALUES ('${id(n)}', '${id(det)}', ${n}, 'assign', ${by === null ? 'NULL' : `'${id(by)}'`});`
const tog = (n, det) =>
  `INSERT INTO public.temp_out_guards (id, detachment_id, guard_name) VALUES ('${id(n)}', ${det === null ? 'NULL' : `'${id(det)}'`}, 'Synthetic Guard ${n}');`

// The four FKs: table, column, parent, parent column, canonical name, ON DELETE code.
const FKS = [
  { t: 'branch_guard_slots', c: 'detachment_id', p: 'public.detachments', pc: 'id', name: 'branch_guard_slots_detachment_id_fkey', del: 'c', act: 'CASCADE' },
  { t: 'guard_slot_history', c: 'detachment_id', p: 'public.detachments', pc: 'id', name: 'guard_slot_history_detachment_id_fkey', del: 'c', act: 'CASCADE' },
  { t: 'guard_slot_history', c: 'changed_by', p: 'auth.users', pc: 'id', name: 'guard_slot_history_changed_by_fkey', del: 'n', act: 'SET NULL' },
  { t: 'temp_out_guards', c: 'detachment_id', p: 'public.detachments', pc: 'id', name: 'temp_out_guards_detachment_id_fkey', del: 'n', act: 'SET NULL' },
]
const addFk = (f, name = f.name, opts = '') =>
  `ALTER TABLE public.${f.t} ADD CONSTRAINT ${name} FOREIGN KEY (${f.c}) REFERENCES ${f.p}(${f.pc}) ON DELETE ${f.act}${opts};`
const addAll = (suffix = '', opts = '') => FKS.map((f) => addFk(f, suffix ? `${f.name.replace('_fkey', '')}_${suffix}` : f.name, opts)).join('\n')

const att = (tbl, col) => `(SELECT attnum FROM pg_attribute WHERE attrelid = '${tbl}'::regclass AND attname = '${col}')`
const shapeCount = (f) => `(SELECT count(*) FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = 'public.${f.t}'::regclass
  AND c.confrelid = '${f.p}'::regclass AND c.conkey = ARRAY[${att(`public.${f.t}`, f.c)}] AND c.confkey = ARRAY[${att(f.p, f.pc)}])`
const allFks = `(SELECT count(*) FROM pg_constraint WHERE contype = 'f'
  AND conrelid IN ('public.branch_guard_slots'::regclass, 'public.guard_slot_history'::regclass, 'public.temp_out_guards'::regclass))`
const fkRow = (f, name = f.name) => `(SELECT oid FROM pg_constraint WHERE conrelid = 'public.${f.t}'::regclass AND conname = '${name}')`
const onePerShape = FKS.map((f) => assert(`${shapeCount(f)} = 1`, `exactly one ${f.t}.${f.c} FK expected`)).join('\n')
// Remember every FK's oid so a check can prove the very same constraints survived (a drop + re-add is not a no-op).
const rememberOid = `CREATE TABLE public.recorded_oid AS SELECT oid AS c_oid, conname FROM pg_constraint WHERE contype = 'f'
  AND conrelid IN ('public.branch_guard_slots'::regclass, 'public.guard_slot_history'::regclass, 'public.temp_out_guards'::regclass);`
const untouched = (name) => `(SELECT count(*) FROM public.recorded_oid r JOIN pg_constraint c ON c.oid = r.c_oid WHERE r.conname = '${name}') = 1`
// The whole file in ONE transaction, run inside a plpgsql handler: swallows the raise (the implicit savepoint undoes
// everything the file did) so a check can look at what is left behind.
const swallowed = `DO $w$ BEGIN EXECUTE $q$ ${migration} $q$; EXCEPTION WHEN raise_exception THEN NULL; END $w$;`
// The same blocks, each in its OWN handler: what a NON-atomic run would leave behind (used by a control).
const swallowedPerBlock = blocks.map((b) => `DO $w$ BEGIN EXECUTE $q$ ${b} $q$; EXCEPTION WHEN raise_exception THEN NULL; END $w$;`).join('\n')
const mustRefuse = (stmt, state) => `DO $t$ BEGIN ${stmt} RAISE EXCEPTION 'NOT refused: expected ${state}';
  EXCEPTION WHEN SQLSTATE '${state}' THEN NULL; END $t$;`
const pinned = (f) => `SELECT convalidated AS v, confdeltype AS d FROM pg_constraint WHERE conname = '${f.name}'`

export default {
  fixture,
  payload,
  arms: [
    { name: '(j) fixture is faithful: the pre-fix state has zero foreign keys on the three tables (like the replay)',
      payload: 'SELECT 1;',
      check: assert(`${allFks} = 0`, 'the bootstrap tables must have no FK'),
      expect: 'pass' },
    { name: '(a) absent + clean: four validated FKs under live names with live ON DELETE actions',
      setup: `${bgs(1, D1)} ${bgs(2, D2)} ${gsh(11, D1, U1)} ${gsh(12, D2, U2)} ${tog(21, D1)} ${tog(22, D2)}`,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'exactly the four FKs, none other')}
        ${FKS.map((f) => assert(`(SELECT convalidated AND confdeltype = '${f.del}' FROM pg_constraint WHERE conname = '${f.name}' AND conrelid = 'public.${f.t}'::regclass)`,
          `${f.name} must be validated ON DELETE ${f.act}`)).join('\n')}`,
      expect: 'pass' },
    { name: '(a1) the added FKs behave: unknown parents refused (23503), cascade, SET NULL',
      setup: `${bgs(1, D1)} ${bgs(2, D2)} ${gsh(11, D1, U1)} ${gsh(12, D2, U2)} ${tog(21, D1)} ${tog(22, D2)}`,
      check: `${mustRefuse(bgs(3, ORPHAN), '23503')}
        ${mustRefuse(gsh(13, ORPHAN, null), '23503')}
        ${mustRefuse(gsh(14, D1, ORPHAN), '23503')}
        ${mustRefuse(tog(23, ORPHAN), '23503')}
        DELETE FROM public.detachments WHERE id = '${id(D1)}';
        ${assert(`NOT EXISTS (SELECT 1 FROM public.branch_guard_slots WHERE id = '${id(1)}') AND EXISTS (SELECT 1 FROM public.branch_guard_slots WHERE id = '${id(2)}')`, 'deleting D1 removes only its guard slot')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.guard_slot_history WHERE id = '${id(11)}') AND EXISTS (SELECT 1 FROM public.guard_slot_history WHERE id = '${id(12)}')`, 'deleting D1 removes only its history')}
        ${assert(`(SELECT detachment_id IS NULL FROM public.temp_out_guards WHERE id = '${id(21)}')`, 'deleting D1 keeps its temp-out row and nulls detachment_id')}
        ${assert(`(SELECT detachment_id IS NOT NULL FROM public.temp_out_guards WHERE id = '${id(22)}')`, 'D2 temp-out row untouched')}
        DELETE FROM auth.users WHERE id = '${id(U2)}';
        ${assert(`(SELECT changed_by IS NULL FROM public.guard_slot_history WHERE id = '${id(12)}')`, 'deleting the user keeps the history row and nulls changed_by')}`,
      expect: 'pass' },
    { name: '(a2) NULL temp_out_guards.detachment_id and NULL changed_by are not orphans: the FKs are added',
      setup: `${tog(21, null)} ${gsh(11, D1, null)}`,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'four FKs')}
        ${assert(`(SELECT count(*) FROM public.temp_out_guards WHERE detachment_id IS NULL) = 1`, 'the NULL row survives')}`,
      expect: 'pass' },
    { name: '(b) present under the canonical names: no-op (same constraints, still one each)',
      setup: `${addAll()} ${rememberOid}`,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'still exactly four FKs')}
        ${FKS.map((f) => assert(untouched(f.name), `${f.name} must be the very same object`)).join('\n')}`,
      expect: 'pass' },
    { name: '(b2) idempotent: applying the file twice leaves the four FKs',
      inject: payload,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'four FKs after a double apply')}`,
      expect: 'pass' },
    { name: '(c) present under other names: no-op, still exactly one per shape, nothing added under the canonical names',
      setup: `${addAll('legacy')} ${rememberOid}`,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'still exactly four FKs (a second would make PostgREST hints ambiguous)')}
        ${FKS.map((f) => assert(`${fkRow(f)} IS NULL`, `no canonical-name ${f.name} may be added next to the legacy one`)).join('\n')}`,
      expect: 'pass' },
    { name: '(d) one present NOT VALID + clean: left as is (still NOT VALID, same constraint), the others are added',
      setup: `${tog(21, D1)} ${addFk(FKS[3], FKS[3].name, ' NOT VALID')} ${rememberOid}`,
      check: `${onePerShape}
        ${assert(`${allFks} = 4`, 'four FKs')}
        ${assert(`(SELECT NOT convalidated FROM pg_constraint WHERE conname = '${FKS[3].name}')`, 'must stay NOT VALID (never validated silently)')}
        ${assert(untouched(FKS[3].name), 'the NOT VALID constraint must be the very same object')}
        ${FKS.slice(0, 3).map((f) => assert(`(SELECT convalidated FROM pg_constraint WHERE conname = '${f.name}')`, `${f.name} must be added validated`)).join('\n')}`,
      expect: 'pass' },
    { name: '(e) present NOT VALID + 2 orphans: raises with the count',
      setup: `${tog(21, D1)} ${tog(22, ORPHAN)} ${tog(23, ORPHAN)} ${addFk(FKS[3], FKS[3].name, ' NOT VALID')}`,
      expectError: 'temp_out_guards has 2 row(s) whose detachment_id matches no public.detachments.id' },
    { name: '(e2) ... and leaves the NOT VALID FK untouched, nothing else added',
      setup: `${tog(22, ORPHAN)} ${addFk(FKS[3], FKS[3].name, ' NOT VALID')} ${rememberOid} ${swallowed}`,
      payload: 'SELECT 1;',
      check: `${assert(`${allFks} = 1`, 'only the NOT VALID FK may exist (the file is atomic)')}
        ${assert(untouched(FKS[3].name), 'the NOT VALID FK must be untouched')}
        ${assert(`(SELECT NOT convalidated FROM pg_constraint WHERE conname = '${FKS[3].name}')`, 'must stay NOT VALID')}`,
      expect: 'pass' },
    ...[
      { f: FKS[0], setup: bgs(1, ORPHAN) + bgs(2, ORPHAN) + bgs(3, ORPHAN), msg: 'branch_guard_slots has 3 row(s) whose detachment_id matches no public.detachments.id' },
      { f: FKS[1], setup: gsh(11, ORPHAN, null), msg: 'guard_slot_history has 1 row(s) whose detachment_id matches no public.detachments.id' },
      { f: FKS[2], setup: gsh(11, D1, ORPHAN) + gsh(12, D1, ORPHAN), msg: 'guard_slot_history has 2 row(s) whose changed_by matches no auth.users.id' },
      { f: FKS[3], setup: tog(21, ORPHAN) + tog(22, null), msg: 'temp_out_guards has 1 row(s) whose detachment_id matches no public.detachments.id' },
    ].map(({ f, setup, msg }) => ({
      name: `(f) ${f.t}.${f.c}: absent + orphans: raises with the count (not the ADD CONSTRAINT error)`, setup, expectError: msg })),
    { name: '(f2) ... and adds nothing (an orphan in the first block)',
      setup: `${bgs(1, ORPHAN)} ${swallowed}`,
      payload: 'SELECT 1;',
      check: assert(`${allFks} = 0`, 'no FK may be added when orphans exist'),
      expect: 'pass' },
    { name: '(g) composite FK (detachment_id, x) only on temp_out_guards: not a match, the single-column FK is added next to it',
      setup: `ALTER TABLE public.temp_out_guards ADD COLUMN x integer NOT NULL DEFAULT 0;
        ALTER TABLE public.temp_out_guards ADD CONSTRAINT tog_composite_fk FOREIGN KEY (detachment_id, x) REFERENCES public.detachments(id, x);`,
      check: `${assert(`${shapeCount(FKS[3])} = 1`, 'the single-column FK must be added')}
        ${assert(`(SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.temp_out_guards'::regclass AND contype = 'f') = 2`, 'composite FK kept + ours')}`,
      expect: 'pass' },
    { name: '(h) FK from changed_by to another table: not a match, the auth.users FK is added',
      setup: `ALTER TABLE public.guard_slot_history ADD CONSTRAINT gsh_other_table_fk FOREIGN KEY (changed_by) REFERENCES public.other_ref(id) NOT VALID;`,
      check: `${assert(`${shapeCount(FKS[2])} = 1`, 'the auth.users FK must be added')}
        ${assert(`(SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.guard_slot_history'::regclass AND contype = 'f') = 3`, 'the other-table FK kept + two of ours')}`,
      expect: 'pass' },
    { name: '(i) FK to detachments on another column (code): not a match, ours is added',
      setup: `ALTER TABLE public.branch_guard_slots ADD CONSTRAINT bgs_code_fk FOREIGN KEY (detachment_id) REFERENCES public.detachments(code) NOT VALID;`,
      check: `${assert(`${shapeCount(FKS[0])} = 1`, 'the detachments(id) FK must be added')}
        ${assert(`(SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.branch_guard_slots'::regclass AND contype = 'f') = 2`, 'the code FK kept + ours')}`,
      expect: 'pass' },
    { name: '(k) whole file: an orphan in the LAST block rolls back the FKs the first three blocks added',
      setup: `${tog(21, ORPHAN)} ${swallowed}`,
      payload: 'SELECT 1;',
      check: assert(`${allFks} = 0`, 'no FK from an earlier block may remain when a later block raises'),
      expect: 'pass' },
    { name: '(k2) whole file: an orphan in the THIRD block (changed_by) rolls back blocks one and two',
      setup: `${gsh(11, D1, ORPHAN)} ${swallowed}`,
      payload: 'SELECT 1;',
      check: assert(`${allFks} = 0`, 'no FK from an earlier block may remain when a later block raises'),
      expect: 'pass' },
    { name: '(k3) ... the file really raises there (so (k) is not vacuous)',
      setup: `${tog(21, ORPHAN)}`,
      expectError: 'temp_out_guards has 1 row(s)' },
    { name: 'CONTROL: a non-atomic (per-block) run leaves the earlier FKs behind - the whole-file check (k) catches it',
      setup: `${tog(21, ORPHAN)} ${swallowedPerBlock}`,
      payload: 'SELECT 1;',
      check: assert(`${allFks} = 0`, 'no FK from an earlier block may remain when a later block raises'),
      expectError: 'no FK from an earlier block may remain' },
    { name: 'CONTROL: matching by name only breaks (c) (a second FK is added next to the other-named one)',
      payload: byNameOnly,
      setup: `${addAll('legacy')}`,
      check: assert(`${allFks} = 4`, 'still exactly four FKs'),
      expectError: 'still exactly four FKs' },
    { name: 'CONTROL: without the orphan count the ADD CONSTRAINT error comes through',
      payload: noOrphanCount,
      setup: `${tog(21, ORPHAN)}`,
      expectError: 'violates foreign key constraint' },
    { name: 'CONTROL: counting NULL detachment_id as an orphan breaks (a2)',
      payload: nullsAreOrphans,
      setup: `${tog(21, null)}`,
      expectError: 'temp_out_guards has 1 row(s)' },
  ],
}
