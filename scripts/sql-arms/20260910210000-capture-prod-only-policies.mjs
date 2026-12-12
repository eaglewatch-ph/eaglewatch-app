// Arms for supabase/migrations/20260910210000_capture_prod_only_policies.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260910210000-capture-prod-only-policies.mjs
//
// WHY THIS EXISTS. `migration-replay.yml` can only ever build ONE starting
// state — from zero, where `dtr_entries` has no SELECT policy at all,
// `leave_3rd_day_status` has no DELETE policy, and `unmanned_post_reviews`
// carries the repo's `insert sa+` spelling. The state this migration ALSO has
// to be correct in is PRODUCTION's: all eleven policies already present, under
// production's names. 🚨 The whole claim of the change is "applying this to
// production is a no-op", and replay-from-zero is structurally incapable of
// testing it. That is the `PROD state` arm below, and it is the load-bearing
// one — without it, "do not apply this to prod, there is nothing to apply" is
// an assertion nothing checks.
//
// The fixture reproduces the from-zero world with production's real column
// types, because the postcondition compares an md5 of `pg_get_expr`: a `text`
// where production has `uuid` deparses a cast into the expression and the
// fingerprints diverge. That the `from zero` arm passes at all is therefore
// also a check on the transcription and on the fixture's shapes at once.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join('supabase', 'migrations', '20260910210000_capture_prod_only_policies.sql')

const THREE = ['dtr_entries', 'leave_3rd_day_status', 'unmanned_post_reviews']

/** The predicate every policy on these three tables shares, in the shape
 *  20260604141000_rls_p1_write_paths.sql's wrapping pass leaves behind. */
const SA_PLUS = `(select public.is_active_user()) and (
  (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
  && array['sa'::text, 'supervisor'::text, 'admin'::text])`

/**
 * The FROM-ZERO world: the three tables as the migration history really leaves
 * them, with production's column types and the SIBLING policies each table
 * already has — and pointedly WITHOUT the three this migration writes.
 *
 * `dtr_entries` has no SELECT policy because 007_dtr.sql's
 * "dtr: select own or higher" is destroyed as a dependency when
 * 010_unified_employees.sql drops `public.guards` CASCADE; that is reproduced
 * here by simply not creating it, since there is no `guards` table left to hang
 * it off. `leave_3rd_day_status` has no DELETE policy because 006 never wrote
 * one. `unmanned_post_reviews` carries the repo's `insert sa+` name.
 *
 * Roles are cluster-wide and created by the harness, so no CREATE ROLE here.
 */
const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text);

CREATE FUNCTION public.is_active_user() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active');
$$;

CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date);
CREATE TABLE public.leave_3rd_day_status (id uuid PRIMARY KEY, submitted_by uuid, report_date date);
CREATE TABLE public.unmanned_post_reviews (id uuid PRIMARY KEY, detachment_id uuid);

${THREE.map((t) => `
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.${t} TO authenticated;
GRANT ALL ON public.${t} TO service_role;`).join('\n')}

-- dtr_entries: INSERT / UPDATE / DELETE only. NO SELECT POLICY — the defect.
CREATE POLICY "dtr: sa admin insert" ON public.dtr_entries FOR INSERT TO authenticated
  WITH CHECK (${SA_PLUS});
CREATE POLICY "dtr: sa confirm update" ON public.dtr_entries FOR UPDATE TO authenticated
  USING (${SA_PLUS}) WITH CHECK (${SA_PLUS});
CREATE POLICY "dtr: sa admin delete" ON public.dtr_entries FOR DELETE TO authenticated
  USING (${SA_PLUS});

-- leave_3rd_day_status: INSERT / SELECT / UPDATE only. NO DELETE POLICY.
CREATE POLICY "leave_3rd_day: insert" ON public.leave_3rd_day_status FOR INSERT TO authenticated
  WITH CHECK ((select public.is_active_user()) and ( submitted_by = (select auth.uid()) ));
CREATE POLICY "leave_3rd_day: read own or higher" ON public.leave_3rd_day_status FOR SELECT TO authenticated
  USING ((select public.is_active_user()) and (
    submitted_by = (select auth.uid())
    or (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
       && array['sa'::text, 'supervisor'::text, 'admin'::text]));
CREATE POLICY "leave_3rd_day: sa admin update" ON public.leave_3rd_day_status FOR UPDATE TO authenticated
  USING (${SA_PLUS}) WITH CHECK (${SA_PLUS});

-- unmanned_post_reviews: under the REPO's name for the INSERT policy.
CREATE POLICY "unmanned_reviews: read sa+" ON public.unmanned_post_reviews FOR SELECT TO authenticated
  USING (${SA_PLUS});
CREATE POLICY "unmanned_reviews: insert sa+" ON public.unmanned_post_reviews FOR INSERT TO authenticated
  WITH CHECK (${SA_PLUS});
CREATE POLICY "unmanned_reviews: update sa+" ON public.unmanned_post_reviews FOR UPDATE TO authenticated
  USING (${SA_PLUS}) WITH CHECK (${SA_PLUS});
`

/** The migration split in two: the DDL, and the postcondition that judges it.
 *  Kept apart so a control can inject a defect BETWEEN them — sabotage placed
 *  before the DDL would simply be overwritten by the DROP/CREATE and the arm
 *  would read as a toothless pass. */
const [payload, check] = (() => {
  const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('drop policy if exists "dtr: sa and above can read"'))
  const m = lines.findIndex((l) => l.startsWith('do $verify$'))
  const b = lines.findIndex((l, i) => i >= m && l.startsWith('$verify$;'))
  if (a === -1 || m === -1 || b === -1) throw new Error('anchors not found — did the migration change shape?')
  return [lines.slice(a, m).join('\n'), lines.slice(m, b + 1).join('\n')]
})()

/** A `check` whose expected array is one entry short, to drive the size pin. */
const checkWithShortList = (() => {
  const last = "    'unmanned_post_reviews|unmanned_reviews: upsert sa+|a|authenticated|P|d1583ff84ca73593f1313a04e97908a1'\n"
  const shortened = check.replace(`,\n${last}`, () => '\n')
  if (shortened === check) throw new Error('could not shorten the expected array — its formatting changed')
  return shortened
})()

export default {
  fixture,
  payload,
  check,
  arms: [
    // --- fidelity: the check must have teeth against the REAL pre-fix state ---
    // Run the postcondition over the from-zero world with the migration's DDL
    // removed. If this ever passes, the fixture is not the world the migration
    // is meant to change and every arm below is worth nothing. The error text
    // must name all three defects at once.
    {
      name: 'FIDELITY the postcondition fails on the untouched from-zero world',
      payload: '',
      expectError: 'production has and this database does not',
    },
    {
      name: 'FIDELITY it names the missing dtr_entries SELECT policy specifically',
      payload: '',
      expectError: 'dtr_entries|dtr: sa and above can read|r|authenticated',
    },
    {
      name: 'FIDELITY it names the missing leave_3rd_day_status DELETE policy specifically',
      payload: '',
      expectError: 'leave_3rd_day_status|leave_3rd_day: sa admin delete|d|authenticated',
    },
    {
      name: 'FIDELITY it names the unmanned_post_reviews RENAME from BOTH sides',
      // The one divergence a count-based comparison cannot see: same number of
      // policies, one of them under the wrong name. It has to show up as a
      // missing fingerprint AND an extra one.
      payload: '',
      expectError: 'this database has and production does not: unmanned_post_reviews|unmanned_reviews: insert sa+',
    },
    {
      name: 'FIDELITY 🚨 from zero, dtr_entries really has NO SELECT policy at all',
      // The claim in the header — an SA reads ZERO rows from the DTR on a
      // rebuilt stack — stated as its own arm rather than left as prose.
      // replay-ok: this file is a verify-sql-arms SPEC, not a migration
      // generator. The DO block below is an arm payload that runs only inside
      // the harness's throwaway postgres:17-alpine container, is never emitted
      // into supabase/migrations/, and is never replayed by `db reset`. Its
      // unconditional RAISE is the point — the harness asserts on the error text.
      payload: `DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM pg_policy p
  WHERE p.polrelid = 'public.dtr_entries'::regclass AND p.polcmd = 'r';
  IF n <> 0 THEN RAISE EXCEPTION 'fixture unfaithful: dtr_entries already has % SELECT policies from zero', n; END IF;
  SELECT count(*) INTO n FROM pg_policy p
  WHERE p.polrelid = 'public.leave_3rd_day_status'::regclass AND p.polcmd = 'd';
  IF n <> 0 THEN RAISE EXCEPTION 'fixture unfaithful: leave_3rd_day_status already has % DELETE policies from zero', n; END IF;
  RAISE EXCEPTION 'from zero: dtr_entries has 0 SELECT policies and leave_3rd_day_status has 0 DELETE policies, as claimed';
END $$;`,
      check: '',
      expectError: 'as claimed',
    },

    // --- the two worlds the migration must both satisfy ---------------------
    { name: 'passes from zero (no dtr SELECT, no leave DELETE, repo name on the unmanned INSERT)', expect: 'pass' },
    {
      name: '🚨 passes on the PROD state — all 11 policies already present (the no-op claim)',
      // Applying the migration's own DDL first IS production's state, by
      // construction: this migration is the definition of what prod has. This
      // is the arm replay-from-zero can never express, and the reason the file
      // says DO NOT APPLY THIS TO PRODUCTION.
      setup: payload,
      expect: 'pass',
    },
    {
      name: 'passes when re-applied a third time (idempotent, not merely twice-safe)',
      setup: `${payload}\n${payload}`,
      expect: 'pass',
    },

    // --- every control must still FAIL when broken --------------------------
    {
      name: 'CONTROL a dropped policy is caught',
      inject: 'DROP POLICY "dtr: sa and above can read" ON public.dtr_entries;',
      expectError: 'production has and this database does not: dtr_entries|dtr: sa and above can read',
    },
    {
      name: 'CONTROL a policy that lost its is_active_user() conjunct is caught',
      // The exact drift 20260910000000 found on four inert policies: a predicate
      // that looks right, is missing the status gate, and would let a SUSPENDED
      // Security Assistant through.
      inject: `DROP POLICY "leave_3rd_day: sa admin delete" ON public.leave_3rd_day_status;
               CREATE POLICY "leave_3rd_day: sa admin delete" ON public.leave_3rd_day_status
                 FOR DELETE TO authenticated
                 USING ((select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
                        && array['sa'::text, 'supervisor'::text, 'admin'::text]);`,
      expectError: 'production has and this database does not: leave_3rd_day_status|leave_3rd_day: sa admin delete',
    },
    {
      name: 'CONTROL a dropped `(select …)` InitPlan wrapper is caught, though the logic is identical',
      // `auth.uid()` and `(select auth.uid())` mean the same thing and plan
      // differently — an InitPlan once per query versus once per ROW. The md5 is
      // what makes "verbatim" mean verbatim rather than "equivalent".
      inject: `DROP POLICY "dtr: sa and above can read" ON public.dtr_entries;
               CREATE POLICY "dtr: sa and above can read" ON public.dtr_entries
                 FOR SELECT TO authenticated
                 USING ((select public.is_active_user()) and (
                   (select profiles.roles from public.profiles where profiles.id = auth.uid())
                   && array['sa'::text, 'supervisor'::text, 'admin'::text]));`,
      expectError: 'production has and this database does not: dtr_entries|dtr: sa and above can read',
    },
    {
      name: 'CONTROL a policy re-roled from authenticated to PUBLIC is caught by the fingerprint',
      inject: `DROP POLICY "unmanned_reviews: upsert sa+" ON public.unmanned_post_reviews;
               CREATE POLICY "unmanned_reviews: upsert sa+" ON public.unmanned_post_reviews
                 FOR INSERT WITH CHECK (${SA_PLUS});`,
      expectError: 'unmanned_post_reviews|unmanned_reviews: upsert sa+|a|PUBLIC',
    },
    {
      name: 'CONTROL 🚨 …and the SAME re-role is caught a second way, by the anon arm',
      // Two independent arms fire on one defect, on purpose. These three tables
      // are inside the anon revoke sweeps (20260910100000 / 20260910200000), so
      // a policy that names PUBLIC here re-opens the class those files closed —
      // a fact about the SCHEMA, not about this migration's transcription, and
      // it must not depend on the fingerprint list being up to date.
      inject: `DROP POLICY "unmanned_reviews: upsert sa+" ON public.unmanned_post_reviews;
               CREATE POLICY "unmanned_reviews: upsert sa+" ON public.unmanned_post_reviews
                 FOR INSERT WITH CHECK (${SA_PLUS});`,
      expectError: 'a PERMISSIVE policy now names anon or PUBLIC on: unmanned_post_reviews',
    },
    {
      name: 'CONTROL a policy added TO anon is caught even when the fingerprint list is silent about it',
      inject: `CREATE POLICY zz_anon ON public.dtr_entries FOR SELECT TO anon USING (true);`,
      expectError: 'a PERMISSIVE policy now names anon or PUBLIC on: dtr_entries',
    },
    {
      name: 'CONTROL an EXTRA policy nobody reviewed is caught',
      inject: `CREATE POLICY zz_surprise ON public.leave_3rd_day_status FOR DELETE TO authenticated USING (true);`,
      expectError: 'this database has and production does not: leave_3rd_day_status|zz_surprise',
    },
    {
      name: 'CONTROL 🔑 the rename left half-done — BOTH names present — is caught',
      // The failure mode of writing the rename as drop-both + create: if only
      // one DROP ran, the table would carry two INSERT policies OR'd together.
      inject: `CREATE POLICY "unmanned_reviews: insert sa+" ON public.unmanned_post_reviews
                 FOR INSERT TO authenticated WITH CHECK (${SA_PLUS});`,
      expectError: 'this database has and production does not: unmanned_post_reviews|unmanned_reviews: insert sa+',
    },
    {
      name: 'CONTROL RLS switched off is caught',
      inject: 'ALTER TABLE public.dtr_entries DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: dtr_entries',
    },
    {
      name: 'CONTROL FORCE row level security is caught (it would subject the DTR trigger owner too)',
      inject: 'ALTER TABLE public.dtr_entries FORCE ROW LEVEL SECURITY;',
      expectError: 'FORCE row level security is ON for: dtr_entries',
    },
    {
      name: 'CONTROL the positive arm — authenticated losing SELECT is caught',
      // inject, not setup: this migration issues no GRANTs, but a revoke placed
      // in setup would still be the state the check sees, so use inject to keep
      // the arm honest about WHEN the damage happens.
      inject: 'REVOKE ALL ON public.leave_3rd_day_status FROM authenticated;',
      expectError: 'authenticated LOST SELECT on: leave_3rd_day_status',
    },
    {
      name: 'CONTROL a shortened expected list is caught by the size pin',
      // Drives the arm no sabotage of the DATABASE can reach: an edit that drops
      // a line from the array would silently assert less and still report clean.
      check: checkWithShortList,
      expectError: 'the expected fingerprint list holds 10 entries, not the 11',
    },

    // --- the accumulator: ONE run must report ALL the problems ---------------
    {
      name: 'ACCUMULATOR six independent defects are all named in one failure',
      inject: `
        ALTER TABLE public.dtr_entries DISABLE ROW LEVEL SECURITY;
        ALTER TABLE public.unmanned_post_reviews FORCE ROW LEVEL SECURITY;
        REVOKE ALL ON public.leave_3rd_day_status FROM authenticated;
        CREATE POLICY zz_anon ON public.leave_3rd_day_status FOR SELECT TO anon USING (true);
        DROP POLICY "dtr: sa and above can read" ON public.dtr_entries;`,
      // rls-off, forced, authenticated-lost, anon-policy, missing AND extra
      // (the anon policy is also an unreviewed extra) — six, in one exception.
      expectError: '6 postcondition(s) failed',
    },
  ],
}
