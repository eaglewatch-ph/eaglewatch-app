// scripts/sql-arms/20261007100000-nct-audit-drop-tag-fk.mjs
// Regression arms for 20261007100000_nct_audit_drop_tag_fk.sql: deleting a
// non_conforming_tags row (single, bulk, or via the employee cascade) used to fail
// 23503 on non_conforming_tag_audits_tag_id_fkey because the AFTER DELETE audit
// trigger inserts a row for a tag that is already gone.
//
// The fixture is built from the REAL original SQL (20260504160000_non_conforming_tags.sql):
// the tags table, the audit table, log_non_conforming_tag_audit() and its trigger are
// sliced out of that file verbatim. Only employees / labels / auth / profiles are stubs.
//
// Proves: (1) single delete succeeds, one 'delete' audit row whose before_data is the
// tag snapshot, the earlier 'create' row survives; (2) a tag with create+update+resolve
// history keeps all 4 rows; (3) bulk delete of 2 tags in one statement; (4) deleting an
// employee cascades to the tags and succeeds; (5) an admin session deleting through RLS
// (the real app path; the trigger is SECURITY DEFINER); (6) tag_id stays NOT NULL, the
// index stays, no FK remains; (7) the payload is idempotent. CONTROLS that must FAIL:
// no payload → 23503 naming the FK (the fixture is faithful to the bug); ON DELETE SET
// NULL → still 23503 (the rejected alternative is wrong); the payload with its ALTER
// removed trips the postcondition; with tag_id nullable it trips the NOT NULL check.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261007100000_nct_audit_drop_tag_fk.sql'
const ORIG = 'supabase/migrations/20260504160000_non_conforming_tags.sql'

const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`anchors not found in ${file}: ${from} .. ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = slice(MIG, '-- BEGIN NCT-AUDIT-FK', '-- END NCT-AUDIT-FK')
const TAGS_TABLE = slice(ORIG, 'CREATE TABLE public.non_conforming_tags (', ');')
const AUDIT_SQL = slice(ORIG, 'CREATE TABLE public.non_conforming_tag_audits (', 'EXECUTE FUNCTION public.log_non_conforming_tag_audit();')
// The fixture must really carry the bug the migration fixes.
if (!AUDIT_SQL.includes('REFERENCES public.non_conforming_tags(id) ON DELETE CASCADE')) throw new Error('fixture: the original audit FK is not in the sliced SQL')
if (!AUDIT_SQL.includes("v_action := 'delete';")) throw new Error('fixture: the original DELETE audit branch is not in the sliced SQL')

// Mutations for the controls. Each throws if its target text is absent, so a
// control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const noAlter = mutate(payload, /ALTER TABLE public\.non_conforming_tag_audits\s+DROP CONSTRAINT IF EXISTS non_conforming_tag_audits_tag_id_fkey;/, '-- ALTER removed for the control arm', 'the ALTER ... DROP CONSTRAINT')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const USER = 7, ADMIN = 8, EMP = 101, EMP2 = 102, L1 = 201, L2 = 202
const T1 = 301, T2 = 302, T3 = 303

const fixture = `
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
INSERT INTO auth.users VALUES ('${id(USER)}'), ('${id(ADMIN)}');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}');
INSERT INTO public.profiles VALUES ('${id(ADMIN)}', ARRAY['admin']);
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public.non_conforming_tag_labels (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text NOT NULL UNIQUE);
INSERT INTO public.employees VALUES ('${id(EMP)}'), ('${id(EMP2)}');
INSERT INTO public.non_conforming_tag_labels VALUES ('${id(L1)}', 'No ATM'), ('${id(L2)}', 'No ID');
${TAGS_TABLE}
ALTER TABLE public.non_conforming_tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY "nct: admin write"
  ON public.non_conforming_tags FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
${AUDIT_SQL}
GRANT SELECT, INSERT, UPDATE, DELETE ON public.non_conforming_tags TO authenticated;
GRANT SELECT ON public.profiles, public.non_conforming_tag_labels TO authenticated;
-- The perf sweep (20260509120000 + 20260509120100) swapped the original composite index for a plain one.
DROP INDEX public.idx_nct_audits_tag;
CREATE INDEX IF NOT EXISTS idx_non_conforming_tag_audits_tag_id ON public.non_conforming_tag_audits (tag_id);
`

const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const tag = (t, emp = EMP, label = L1) =>
  `INSERT INTO public.non_conforming_tags (id, employee_id, label_id, tagged_by) VALUES ('${id(t)}', '${id(emp)}', '${id(label)}', '${id(USER)}');`
const audits = (t, action) =>
  `(SELECT count(*) FROM public.non_conforming_tag_audits WHERE tag_id = '${id(t)}'${action ? ` AND action = '${action}'` : ''})`
const gone = (...ts) => `NOT EXISTS (SELECT 1 FROM public.non_conforming_tags WHERE id IN (${ts.map((t) => `'${id(t)}'`).join(',')}))`
const mustRefuse = (stmt, state) => `DO $t$ BEGIN ${stmt} RAISE EXCEPTION 'NOT refused: expected ${state}';
  EXCEPTION WHEN SQLSTATE '${state}' THEN NULL; END $t$;`
const asAdmin = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}","role":"authenticated"}', false);`
const asPlain = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(USER)}","role":"authenticated"}', false);`
const del = (...ts) => `DELETE FROM public.non_conforming_tags WHERE id IN (${ts.map((t) => `'${id(t)}'`).join(',')});`
const FK = 'non_conforming_tag_audits_tag_id_fkey'

export default {
  fixture,
  payload,
  arms: [
    { name: 'single tag: delete succeeds, one delete audit row = the tag snapshot, the create row survives',
      check: `${tag(T1)}
        UPDATE public.non_conforming_tags SET remarks = 'r' WHERE id = '${id(T1)}';
        CREATE TEMP TABLE snap AS SELECT to_jsonb(t) AS j FROM public.non_conforming_tags t WHERE id = '${id(T1)}';
        ${del(T1)}
        ${assert(gone(T1), 'tag must be deleted')}
        ${assert(`${audits(T1, 'delete')} = 1`, 'exactly one delete audit row')}
        ${assert(`${audits(T1, 'create')} = 1`, 'the create audit row must survive')}
        ${assert(`${audits(T1)} = 3`, 'create + update + delete rows expected')}
        ${assert(`(SELECT before_data FROM public.non_conforming_tag_audits WHERE tag_id = '${id(T1)}' AND action = 'delete') = (SELECT j FROM snap)`, 'delete row before_data must equal the tag snapshot')}
        ${assert(`(SELECT after_data FROM public.non_conforming_tag_audits WHERE tag_id = '${id(T1)}' AND action = 'delete') IS NULL`, 'delete row has no after_data')}`,
      expect: 'pass' },
    { name: 'tag with create + update + resolve history: delete succeeds and all 4 audit rows remain',
      check: `${tag(T1)}
        UPDATE public.non_conforming_tags SET remarks = 'x' WHERE id = '${id(T1)}';
        UPDATE public.non_conforming_tags SET resolved_at = now(), resolved_by = '${id(USER)}' WHERE id = '${id(T1)}';
        ${del(T1)}
        ${assert(gone(T1), 'tag must be deleted')}
        ${assert(`${audits(T1)} = 4`, 'all 4 audit rows must remain')}
        ${assert(`${audits(T1, 'create')} = 1 AND ${audits(T1, 'update')} = 1 AND ${audits(T1, 'resolve')} = 1 AND ${audits(T1, 'delete')} = 1`, 'one row per action expected')}`,
      expect: 'pass' },
    { name: 'bulk delete of 2 tags in one statement succeeds: 2 delete rows, an untouched tag is not audited as deleted',
      check: `${tag(T1)} ${tag(T2, EMP, L2)} ${tag(T3, EMP2)}
        ${del(T1, T2)}
        ${assert(gone(T1, T2), 'both tags must be deleted')}
        ${assert(`EXISTS (SELECT 1 FROM public.non_conforming_tags WHERE id = '${id(T3)}')`, 'the third tag must survive')}
        ${assert(`${audits(T1, 'delete')} = 1 AND ${audits(T2, 'delete')} = 1 AND ${audits(T3, 'delete')} = 0`, 'delete rows for exactly the two deleted tags')}
        ${assert(`(SELECT count(*) FROM public.non_conforming_tag_audits WHERE action = 'delete') = 2`, 'exactly 2 delete rows')}`,
      expect: 'pass' },
    { name: 'deleting an employee with tags cascades to the tags and succeeds; delete rows are written',
      check: `${tag(T1)} ${tag(T2, EMP, L2)} ${tag(T3, EMP2)}
        DELETE FROM public.employees WHERE id = '${id(EMP)}';
        ${assert(gone(T1, T2), 'the cascaded tags must be gone')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.employees WHERE id = '${id(EMP)}')`, 'employee must be deleted')}
        ${assert(`${audits(T1, 'delete')} = 1 AND ${audits(T2, 'delete')} = 1 AND ${audits(T3, 'delete')} = 0`, 'delete rows for the cascaded tags')}
        ${assert(`${audits(T1, 'create')} = 1 AND ${audits(T2, 'create')} = 1`, 'create rows survive the cascade')}`,
      expect: 'pass' },
    { name: 'admin session deletes through RLS (the app path): the SECURITY DEFINER trigger still writes the audit row',
      setup: tag(T1),
      check: `${asAdmin}
        ${del(T1)}
        RESET ROLE;
        ${assert(gone(T1), 'tag must be deleted')}
        ${assert(`${audits(T1, 'delete')} = 1 AND (SELECT changed_by FROM public.non_conforming_tag_audits WHERE tag_id = '${id(T1)}' AND action = 'delete') = '${id(ADMIN)}'`, 'delete row attributed to the admin')}`,
      expect: 'pass' },
    { name: 'a non-admin session still cannot delete a tag (RLS unchanged: 0 rows, tag and audit untouched)',
      setup: tag(T1),
      check: `${asPlain}
        ${del(T1)}
        RESET ROLE;
        ${assert(`NOT ${gone(T1)}`, 'tag must still exist')}
        ${assert(`${audits(T1, 'delete')} = 0`, 'no delete audit row')}`,
      expect: 'pass' },
    { name: 'tag_id is still NOT NULL (a NULL tag_id audit insert is refused 23502)',
      check: mustRefuse(`INSERT INTO public.non_conforming_tag_audits (tag_id, action) VALUES (NULL, 'update');`, '23502'),
      expect: 'pass' },
    { name: 'no FK left on tag_id, tag_id NOT NULL, idx_non_conforming_tag_audits_tag_id still exists',
      check: `${assert(`NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.non_conforming_tag_audits'::regclass AND contype = 'f' AND conname = '${FK}')`, 'FK still present by name')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) WHERE c.conrelid = 'public.non_conforming_tag_audits'::regclass AND c.contype = 'f' AND a.attname = 'tag_id')`, 'some FK still covers tag_id')}
        ${assert(`(SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.non_conforming_tag_audits'::regclass AND attname = 'tag_id')`, 'tag_id must be NOT NULL')}
        ${assert(`(SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_non_conforming_tag_audits_tag_id') LIKE '%(tag_id)'`, 'idx_non_conforming_tag_audits_tag_id missing or changed')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.non_conforming_tags'::regclass AND tgname = 'trg_non_conforming_tag_audit')`, 'audit trigger must be unchanged')}`,
      expect: 'pass' },
    { name: 'idempotent: applying the payload a second time is fine and deletes still work',
      inject: payload,
      check: `${tag(T1)} ${del(T1)}
        ${assert(`${audits(T1, 'delete')} = 1`, 'delete row after a double apply')}`,
      expect: 'pass' },
    { name: 'CONTROL pre-fix: without the migration a single delete fails 23503 naming the audit FK',
      payload: 'SELECT 1;',
      check: `${tag(T1)} ${del(T1)}`,
      expectError: FK },
    { name: 'CONTROL pre-fix: without the migration an employee delete (cascade) fails the same way',
      payload: 'SELECT 1;',
      check: `${tag(T1)} DELETE FROM public.employees WHERE id = '${id(EMP)}';`,
      expectError: FK },
    { name: 'CONTROL pre-fix: without the migration a bulk delete fails the same way',
      payload: 'SELECT 1;',
      check: `${tag(T1)} ${tag(T2, EMP, L2)} ${del(T1, T2)}`,
      expectError: FK },
    { name: 'CONTROL rejected alternative: ON DELETE SET NULL (tag_id nullable) still fails 23503',
      payload: 'SELECT 1;',
      // setup runs on the fixture's real FK: DROP without IF EXISTS fails loudly if it is absent.
      setup: `ALTER TABLE public.non_conforming_tag_audits DROP CONSTRAINT ${FK};
        ALTER TABLE public.non_conforming_tag_audits ALTER COLUMN tag_id DROP NOT NULL;
        ALTER TABLE public.non_conforming_tag_audits ADD CONSTRAINT ${FK}
          FOREIGN KEY (tag_id) REFERENCES public.non_conforming_tags(id) ON DELETE SET NULL;`,
      check: `${tag(T1)} ${del(T1)}`,
      expectError: FK },
    { name: 'CONTROL: the payload with its ALTER removed trips the postcondition (the FK is still there)',
      payload: noAlter,
      expectError: 'still has a foreign key' },
    { name: 'CONTROL: with tag_id made nullable the payload trips the NOT NULL postcondition',
      setup: 'ALTER TABLE public.non_conforming_tag_audits ALTER COLUMN tag_id DROP NOT NULL;',
      expectError: 'must stay NOT NULL' },
  ],
}
