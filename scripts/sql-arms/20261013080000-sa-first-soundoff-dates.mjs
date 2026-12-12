// scripts/sql-arms/20261013080000-sa-first-soundoff-dates.mjs
// SA payroll PR 3 cost fix (d): sa_first_soundoff_dates(uuid[]) - ONE batched MIN(submitted_at) per SA.
// Proves: (1) an ADMIN sees every SA's first date and an SA sees only its own (SECURITY INVOKER: RLS applies);
// (2) soft-deleted rows are ignored, and an SA with no live row is ABSENT from the result;
// (3) the answer equals the old per-SA `order by submitted_at limit 1` read, SA by SA;
// (4) anon cannot EXECUTE (42501), NULL and > 500 ids are refused with 22023, exactly 500 is fine;
// (5) CONTROLS: dropping the deleted_at filter, max() instead of min(), and SECURITY DEFINER each turn an arm red,
//     and the postcondition bites on a DEFINER function and on an anon grant.
// Not run locally (needs the throwaway Postgres container); CI runs every spec in scripts/sql-arms (migration-replay.yml).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261013080000_sa_first_soundoff_dates.sql'
const payload = slice(MIG, '-- BEGIN FSD', '-- END FSD')
const migLines = fs.readFileSync(MIG, 'utf8').split('\n')
const pa = migLines.findIndex((l) => l.startsWith('DO $post$'))
const pb = migLines.findIndex((l, i) => i >= pa && l.startsWith('END $post$;'))
if (pa === -1 || pb === -1) throw new Error('postcondition DO block not found in the migration')
const postBlock = migLines.slice(pa, pb + 1).join('\n')

/** Replace once; throw when the anchor is gone, so no control can silently become the real migration (a vacuous control). */
function mutate(src, find, replacement, what) {
  if (!src.includes(find)) throw new Error(`mutate: anchor not found (${what}) - the control would be vacuous`)
  return src.split(find).join(replacement)
}

// auth users / profiles
const SA1 = 1, SA2 = 2, LINKED = 3, ADMIN = 5
// employees (SA records): E1 has live + deleted rows, E2 has live rows, E3 has none, E4 has only a deleted row
const E1 = 101, E2 = 102, E3 = 103, E4 = 104

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API role (and PUBLIC), so the REVOKE in the
-- migration is load-bearing here (the real event trigger strips PUBLIC; the revoke still has to remove anon).
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
-- The live sa_soundoffs read policy reads profiles directly (roles arm), as the caller: grant it like prod does.
GRANT SELECT ON public.profiles TO authenticated;
GRANT ALL ON public.profiles TO service_role;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and roles @> array['admin']::text[]);
$$;
REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

INSERT INTO auth.users VALUES ('${id(SA1)}'), ('${id(SA2)}'), ('${id(LINKED)}'), ('${id(ADMIN)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA1)}', ARRAY['guard','sa'], 'active'),
  ('${id(SA2)}', ARRAY['guard','sa'], 'active'),
  -- a linked login carries its OWN roles (no supervisor/admin): it reaches E1's rows only through employees.linked_user_ids
  ('${id(LINKED)}', ARRAY['guard','sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active');

CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
GRANT SELECT ON public.employees TO authenticated;
GRANT ALL ON public.employees TO service_role;
INSERT INTO public.employees VALUES ('${id(E1)}', '${id(SA1)}', ARRAY['${id(LINKED)}'::uuid]), ('${id(E2)}', '${id(SA2)}', '{}'), ('${id(E3)}', NULL, '{}'), ('${id(E4)}', NULL, '{}');

-- sa_soundoffs: the columns the function touches, the LIVE read policy (text copied from 20261002090000_sa_payroll_own_or_admin_rls.sql:
-- submitter OR linked-login arm via employees OR the admin/supervisor roles arm), and the real sa_id index.
CREATE TABLE public.sa_soundoffs (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id        uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by uuid        NOT NULL REFERENCES auth.users(id),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX idx_sa_soundoffs_sa_id ON public.sa_soundoffs (sa_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_soundoffs TO authenticated;
GRANT ALL ON public.sa_soundoffs TO service_role;
ALTER TABLE public.sa_soundoffs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sa_soundoffs: read own or admin" ON public.sa_soundoffs FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

-- E1: earliest LIVE row 2026-05-01 08:00+08 (= 2026-05-01 00:00Z), an earlier row in Trash, a later live row.
-- E2: first live 2026-06-01 09:00+08.   E3: no rows.   E4: only a Trash row.
INSERT INTO public.sa_soundoffs (sa_id, submitted_by, submitted_at, deleted_at) VALUES
  ('${id(E1)}', '${id(SA1)}', '2026-05-03 08:00:00+08', NULL),
  ('${id(E1)}', '${id(SA1)}', '2026-05-01 08:00:00+08', NULL),
  ('${id(E1)}', '${id(SA1)}', '2026-04-01 08:00:00+08', '2026-04-02 00:00:00+00'),
  ('${id(E2)}', '${id(SA2)}', '2026-06-02 09:00:00+08', NULL),
  ('${id(E2)}', '${id(SA2)}', '2026-06-01 09:00:00+08', NULL),
  ('${id(E4)}', '${id(SA1)}', '2026-03-01 08:00:00+08', '2026-03-02 00:00:00+00');
`

const ALL = [E1, E2, E3, E4].map((n) => `'${id(n)}'`).join(', ')
const F = (ids = ALL) => `public.sa_first_soundoff_dates(ARRAY[${ids}]::uuid[])`
const firstOf = (n, ids = ALL) => `(SELECT first_at FROM ${F(ids)} WHERE sa_id = '${id(n)}')`
const countOf = (ids = ALL) => `(SELECT count(*) FROM ${F(ids)})`
const E1_FIRST = `timestamptz '2026-05-01 08:00:00+08'`
const E2_FIRST = `timestamptz '2026-06-01 09:00:00+08'`

// ---- arms -----------------------------------------------------------------------------------------------------------
const adminSeesAll = `${asAuth(ADMIN)}
${assert(`${countOf()} = 2`, 'admin: exactly E1 and E2 are present (E3 has no rows, E4 only a Trash row)')}
${assert(`${firstOf(E1)} = ${E1_FIRST}`, 'admin: E1 first date must be the earliest LIVE row (the Trash row is ignored)')}
${assert(`${firstOf(E2)} = ${E2_FIRST}`, 'admin: E2 first date')}
${assert(`${firstOf(E3)} IS NULL AND NOT EXISTS (SELECT 1 FROM ${F()} WHERE sa_id = '${id(E3)}')`, 'admin: an SA with no rows is ABSENT')}
${assert(`NOT EXISTS (SELECT 1 FROM ${F()} WHERE sa_id = '${id(E4)}')`, 'admin: an SA with only a Trash row is ABSENT')}`

const saSeesOwn = `${asAuth(SA1)}
${assert(`${firstOf(E1)} = ${E1_FIRST}`, 'SA1 sees its own first date')}
${assert(`NOT EXISTS (SELECT 1 FROM ${F()} WHERE sa_id = '${id(E2)}')`, 'SA1 must NOT see E2 (RLS applies to the caller)')}
${assert(`${countOf()} = 1`, 'SA1: exactly its own row')}`

const linkedSeesOwnSa = `${asAuth(LINKED)}
${assert(`${firstOf(E1)} = ${E1_FIRST}`, 'linked login sees E1 first date (linked_user_ids arm)')}
${assert(`NOT EXISTS (SELECT 1 FROM ${F()} WHERE sa_id = '${id(E2)}')`, 'linked login must NOT see E2')}
${assert(`${countOf()} = 1`, 'linked login: exactly E1')}`

const equalsOldRead = `${asService}
${assert(`NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY[${ALL}]::uuid[]) AS ids(i)
  WHERE (SELECT first_at FROM ${F()} f WHERE f.sa_id = ids.i)
        IS DISTINCT FROM
        (SELECT s.submitted_at FROM public.sa_soundoffs s WHERE s.sa_id = ids.i AND s.deleted_at IS NULL ORDER BY s.submitted_at ASC LIMIT 1))`,
  'the batch answer must equal the old per-SA "order by submitted_at limit 1" read for every SA')}`

const anonDenied = `SET ROLE anon; SELECT * FROM ${F()};`
const nullRefused = `${asService} SELECT * FROM public.sa_first_soundoff_dates(NULL);`
const tooMany = `${asService} SELECT * FROM public.sa_first_soundoff_dates(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 501)));`
const exactly500 = `${asService}
${assert(`(SELECT count(*) FROM public.sa_first_soundoff_dates(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 500)))) = 0`, '500 unknown ids is a valid, empty answer')}
${assert(`${countOf()} = 2`, 'service_role: still the right answer for the real ids')}`
const emptyArray = `${asService} ${assert(`(SELECT count(*) FROM public.sa_first_soundoff_dates(ARRAY[]::uuid[])) = 0`, 'an empty array is a valid, empty answer')}`

// ---- controls (each must turn a real arm red) -------------------------------------------------------------------------
const noDeletedFilter = mutate(payload, '       AND s.deleted_at IS NULL\n', '', 'deleted_at filter')
const maxInsteadOfMin = mutate(payload, 'min(s.submitted_at)', 'max(s.submitted_at)', 'min()')
const definer = mutate(payload, 'SECURITY INVOKER', 'SECURITY DEFINER', 'SECURITY INVOKER')
const noSearchPath = mutate(payload, ' SET search_path = public, pg_temp', '', 'search_path pin')
const anonGrant = `GRANT EXECUTE ON FUNCTION public.sa_first_soundoff_dates(uuid[]) TO anon;`

export default {
  fixture,
  payload,
  arms: [
    { name: 'admin sees every SA first date; Trash rows ignored; SAs with no live row are absent', check: adminSeesAll, expect: 'pass' },
    { name: 'an SA sees only its own (SECURITY INVOKER: RLS applies to the caller)', check: saSeesOwn, expect: 'pass' },
    { name: 'a linked login (in E1.linked_user_ids, not the submitter) sees E1 first date and NOT E2 (the live policy\'s linked arm)', check: linkedSeesOwnSa, expect: 'pass' },
    { name: 'the batch answer equals the old per-SA "order by submitted_at limit 1" read for every SA', check: equalsOldRead, expect: 'pass' },
    { name: 'anon cannot EXECUTE (42501)', check: anonDenied, expectError: 'permission denied for function sa_first_soundoff_dates' },
    { name: 'NULL ids refused with 22023 (never an empty answer)', check: nullRefused, expectError: '0 to 500 SA ids are required' },
    { name: 'more than 500 ids refused with 22023', check: tooMany, expectError: '0 to 500 SA ids are required' },
    { name: 'exactly 500 ids is fine; an empty array is an empty answer', check: `${exactly500}\n${emptyArray}`, expect: 'pass' },
    { name: 'CONTROL: without the deleted_at filter a Trash row is counted (admin arm reds)',
      payload: noDeletedFilter, check: adminSeesAll, expectError: 'admin: exactly E1 and E2 are present' },
    { name: 'CONTROL: max() instead of min() fails the equals-old-read arm',
      payload: maxInsteadOfMin, check: equalsOldRead, expectError: 'the batch answer must equal the old per-SA' },
    { name: 'CONTROL: SECURITY DEFINER lets an SA see another SA (RLS bypassed) - the postcondition refuses the migration',
      payload: definer, expectError: 'is SECURITY DEFINER' },
    { name: 'CONTROL: SECURITY DEFINER, postcondition skipped, would leak E2 to SA1 (the invoker property is load-bearing)',
      payload: mutate(definer, 'IF (SELECT p.prosecdef', 'IF false AND (SELECT p.prosecdef', 'postcondition definer check'), check: saSeesOwn,
      expectError: 'SA1 must NOT see E2' },
    { name: 'postcondition bites: search_path not pinned', payload: noSearchPath, expectError: 'does not pin search_path' },
    { name: 'postcondition bites: an anon grant', inject: anonGrant, check: `${asPostgres}\n${postBlock}`, expectError: 'anon can EXECUTE' },
  ],
}
