-- Capture the last three RLS policy divergences between production and a
-- from-zero replay. Companion to 20260910000000, which did the same job at
-- WHOLE-TABLE granularity for six tables; this one works at POLICY granularity
-- on three tables that otherwise replay correctly.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS FIXES
-- ---------------------------------------------------------------------------
-- Production has 443 policies in `public`; a from-zero `supabase db reset`
-- produces 441. Diffing the two catalogs table by table on 2026-09-10 — a
-- per-table digest of `policy|cmd|roles|permissive|md5(USING ## WITH CHECK)`,
-- compared in both directions across all 196 tables — returned exactly three
-- rows, and nothing else in the schema differs at all:
--
--   1. dtr_entries          prod 4 policies, replay 3.  MISSING:
--      "dtr: sa and above can read"  (SELECT, TO authenticated)
--      🚨 On a rebuilt stack `dtr_entries` has NO SELECT POLICY WHATSOEVER, so
--      an SA, a supervisor and an admin alike read ZERO ROWS from the DTR
--      through their own session. The repo does create one — 007_dtr.sql's
--      "dtr: select own or higher" — but its predicate is
--      `EXISTS (SELECT 1 FROM public.guards WHERE …)`, and
--      010_unified_employees.sql drops `public.guards` CASCADE, which takes the
--      policy with it. No `DROP POLICY` line exists anywhere, which is why a
--      text scan of the migrations cannot find this: the policy is destroyed by
--      a dependency, not by a statement about it. Production replaced it out of
--      band with a role-based one and has been running on that ever since.
--
--   2. leave_3rd_day_status prod 4 policies, replay 3.  MISSING:
--      "leave_3rd_day: sa admin delete"  (DELETE, TO authenticated)
--      006_reports_leave.sql writes insert / read / update and no delete. On a
--      rebuilt stack NOBODY can delete a third-day leave row: with no DELETE
--      policy the default deny stands, so the statement affects zero rows and
--      raises nothing — the silent-no-op shape this repo has been bitten by
--      before.
--
--   3. unmanned_post_reviews  prod 3, replay 3 — SAME COUNT, DIFFERENT DIGEST.
--      🔑 The INSERT policy is named "unmanned_reviews: upsert sa+" on
--      production and "unmanned_reviews: insert sa+" in 023_unmanned_post_reviews.sql.
--      Command, roles, permissiveness and predicate are byte-identical, so this
--      one is a RENAME and changes nobody's access. It is included because it
--      is the only reason the two catalogs are not already identical, and
--      because a count-based comparison (443 vs 441) is structurally blind to
--      it — the earlier audit found the two missing policies precisely because
--      they moved the count, and missed this one for precisely the same reason.
--
-- ---------------------------------------------------------------------------
-- 🚨 THIS FILE IS A NO-OP ON PRODUCTION BY DESIGN — DO NOT APPLY IT THERE
-- ---------------------------------------------------------------------------
-- Every policy below is dropped and recreated with the text production already
-- has, and the rename resolves to "drop a policy that does not exist there, then
-- recreate the one that does". The effect is ALREADY LIVE on production; being a
-- no-op there is the whole design, exactly as with 20260910000000. Applying it
-- would only take ACCESS EXCLUSIVE locks on three live tables — one of them
-- `dtr_entries`, the hottest table in the app — to add a ledger row, and
-- production's ledger is known-incomplete anyway. "Is it live?" is answered by
-- the EFFECT, not by the ledger.
--
-- The behavioural risk of this change is entirely on the replay / CI / E2E side,
-- where these three tables have been wrong in every database that has ever been
-- built from this repo. Nothing under e2e/ references any of the three, and both
-- additions only ever ADD visibility for `sa` / `supervisor` / `admin`; neither
-- can take a row away from anyone.
--
-- ---------------------------------------------------------------------------
-- WHERE THESE BODIES CAME FROM, AND HOW THAT IS PROVEN
-- ---------------------------------------------------------------------------
-- Transcribed from production's live catalog on 2026-09-10 via
-- `pg_get_expr(polqual|polwithcheck, polrelid)` — not from any migration,
-- because none exists. The postcondition re-derives
--
--   table|policy|cmd|roles|permissive|md5(USING ‖ E'\n##\n' ‖ WITH CHECK)
--
-- from the catalog this migration just wrote and diffs it BOTH ways against
-- production's eleven, so a transcription that is merely equivalent — a
-- reordered AND, a dropped `(select …)` wrapper that changes the InitPlan, a
-- `TO authenticated` that silently became PUBLIC — is red at replay time rather
-- than discovered later on prod. Prod and the local stack are both PostgreSQL
-- 17, so the deparse is comparable.
--
-- The predicate itself is not invented: `(select public.is_active_user()) and (
-- (select profiles.roles …) && array['sa','supervisor','admin'] )` is the exact
-- shape 20260604141000_rls_p1_write_paths.sql's wrapping pass leaves on the
-- sibling policies of these same tables, and the source spelling below was
-- checked against the catalog before being written down: it deparses to
-- md5 be49124d8b09c6410b6c550c47efe76e, which is what production holds for
-- "dtr: sa and above can read" AND for "dtr: sa admin delete",
-- "leave_3rd_day: sa admin delete" and "unmanned_reviews: read sa+" alike.
--
-- ---------------------------------------------------------------------------
-- 🚨 MAINTENANCE CONTRACT — READ THIS BEFORE CHANGING A POLICY ON THESE TABLES
-- ---------------------------------------------------------------------------
-- The `expected` array below pins the FULL policy set of `dtr_entries`,
-- `leave_3rd_day_status` and `unmanned_post_reviews`, not only the three
-- policies this file writes. That is deliberate — pinning the whole set is what
-- turns "these tables now match production" into a checked fact rather than a
-- claim about three names — but it has a cost, and it is the same cost
-- 20260910000000 already carries for its six tables:
--
--   A LATER MIGRATION THAT ADDS, DROPS, RENAMES OR REWRITES ANY POLICY ON THESE
--   THREE TABLES MUST UPDATE THE `expected` ARRAY IN THIS FILE IN THE SAME PR.
--
-- `migration-replay.yml` replays the whole history, so this block re-runs after
-- your change and will fail with the exact fingerprint that no longer matches.
-- To regenerate the array, run the query in the postcondition below against
-- production (or against the intended post-change state) and paste the rows in.
-- This is loud and self-explaining by design; it is not a reason to weaken the
-- check, and it is the reason the check is scoped to three tables and not to
-- the whole schema.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. dtr_entries — the SELECT policy a from-zero replay has never had.
--    Role-based, deliberately: production dropped the guards-scoped
--    "own or higher" reading when `public.guards` went away, and SA scope on the
--    DTR is enforced in application code (`requireSAScope()` +
--    `getAccessibleDetachmentIds()` in lib/dtr-scope.ts), consistent with the
--    UPDATE / INSERT / DELETE policies already on this table.
-- ---------------------------------------------------------------------------
drop policy if exists "dtr: sa and above can read" on public.dtr_entries;
create policy "dtr: sa and above can read" on public.dtr_entries
  for select to authenticated
  using (
    (select public.is_active_user())
    and (
      (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
      && array['sa'::text, 'supervisor'::text, 'admin'::text]
    )
  );

-- ---------------------------------------------------------------------------
-- 2. leave_3rd_day_status — the DELETE policy 006_reports_leave.sql never wrote.
--    Same predicate as the table's own UPDATE policy, which is what production
--    has.
-- ---------------------------------------------------------------------------
drop policy if exists "leave_3rd_day: sa admin delete" on public.leave_3rd_day_status;
create policy "leave_3rd_day: sa admin delete" on public.leave_3rd_day_status
  for delete to authenticated
  using (
    (select public.is_active_user())
    and (
      (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
      && array['sa'::text, 'supervisor'::text, 'admin'::text]
    )
  );

-- ---------------------------------------------------------------------------
-- 3. unmanned_post_reviews — the rename, written as drop-both + create so it is
--    idempotent and needs no conditional: on a replay the first DROP removes the
--    repo's "insert sa+"; on production it removes nothing and the second DROP +
--    CREATE restore the identical "upsert sa+". An `ALTER POLICY … RENAME TO`
--    would ERROR on production, where the old name has never existed.
--    Access is unchanged either way — only the name moves.
-- ---------------------------------------------------------------------------
drop policy if exists "unmanned_reviews: insert sa+" on public.unmanned_post_reviews;
drop policy if exists "unmanned_reviews: upsert sa+" on public.unmanned_post_reviews;
create policy "unmanned_reviews: upsert sa+" on public.unmanned_post_reviews
  for insert to authenticated
  with check (
    (select public.is_active_user())
    and (
      (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
      && array['sa'::text, 'supervisor'::text, 'admin'::text]
    )
  );

-- ---------------------------------------------------------------------------
-- POSTCONDITION — the catalog this migration just wrote must fingerprint
-- IDENTICALLY to production's, in both directions, across all three tables.
--
-- Accumulated into `problems` and raised ONCE, so a red replay is a complete
-- worklist rather than one defect per 2.5-minute CI round-trip. Every append is
-- `format(...)`, i.e. typed text — a bare literal would resolve `text[] ||
-- unknown` to array-concat and die with `malformed array literal` instead of
-- reporting anything.
-- ---------------------------------------------------------------------------
do $verify$
DECLARE
  tables text[] := ARRAY['dtr_entries', 'leave_3rd_day_status', 'unmanned_post_reviews'];
  -- table|policy|cmd|roles|permissive|md5(using ‖ E'\n##\n' ‖ withcheck), with
  -- '~' standing in for a NULL clause. Read off production 2026-09-10.
  -- See the MAINTENANCE CONTRACT in the header before editing.
  expected text[] := ARRAY[
    'dtr_entries|dtr: sa admin delete|d|authenticated|P|be49124d8b09c6410b6c550c47efe76e',
    'dtr_entries|dtr: sa admin insert|a|authenticated|P|d1583ff84ca73593f1313a04e97908a1',
    'dtr_entries|dtr: sa and above can read|r|authenticated|P|be49124d8b09c6410b6c550c47efe76e',
    'dtr_entries|dtr: sa confirm update|w|authenticated|P|b371d874b31d878d01f935eb527129aa',
    'leave_3rd_day_status|leave_3rd_day: insert|a|authenticated|P|3c229d0c0c33d97e85df6f9207ae01d6',
    'leave_3rd_day_status|leave_3rd_day: read own or higher|r|authenticated|P|4a83743a03567a0b5f424df94d00decb',
    'leave_3rd_day_status|leave_3rd_day: sa admin delete|d|authenticated|P|be49124d8b09c6410b6c550c47efe76e',
    'leave_3rd_day_status|leave_3rd_day: sa admin update|w|authenticated|P|b371d874b31d878d01f935eb527129aa',
    'unmanned_post_reviews|unmanned_reviews: read sa+|r|authenticated|P|be49124d8b09c6410b6c550c47efe76e',
    'unmanned_post_reviews|unmanned_reviews: update sa+|w|authenticated|P|b371d874b31d878d01f935eb527129aa',
    'unmanned_post_reviews|unmanned_reviews: upsert sa+|a|authenticated|P|d1583ff84ca73593f1313a04e97908a1'
  ];
  actual    text[];
  t         text;
  no_rls    text := '';
  forced    text := '';
  lost_sel  text := '';
  anon_pol  text := '';
  missing   text := '';
  extra     text := '';
  problems  text[] := '{}';
BEGIN
  -- The array is the assertion's subject, so pin its size first: an edit that
  -- drops a line would otherwise assert less and still report a clean run.
  IF coalesce(array_length(expected, 1), 0) <> 11 THEN
    problems := problems || format(
      'the expected fingerprint list holds %s entries, not the 11 policies production carries on these three tables — it has been edited without re-deriving it from the catalog',
      coalesce(array_length(expected, 1), 0));
  END IF;

  SELECT coalesce(array_agg(fp ORDER BY fp), '{}'::text[]) INTO actual
  FROM (
    SELECT c.relname || '|' || p.polname || '|' || p.polcmd::text || '|' ||
           (CASE WHEN cardinality(p.polroles) = 1 AND p.polroles[1] = 0 THEN 'PUBLIC'
                 ELSE (SELECT string_agg(r.rolname, ',' ORDER BY r.rolname)
                         FROM unnest(p.polroles) x(o) JOIN pg_roles r ON r.oid = x.o) END)
           || '|' || (CASE WHEN p.polpermissive THEN 'P' ELSE 'R' END)
           || '|' || md5(coalesce(pg_get_expr(p.polqual, p.polrelid), '~')
                         || E'\n##\n'
                         || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '~')) AS fp
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY (tables)
  ) s;

  FOREACH t IN ARRAY tables LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r' AND c.relrowsecurity
    ) THEN
      no_rls := no_rls || ' ' || t;
    END IF;

    -- Production has FORCE RLS off on all three. Forcing it would also subject
    -- the table OWNER to the policies, which the DTR trigger chain
    -- (upsert_dtr_from_soundoff, upsert_dtr_from_dar) does not expect.
    IF EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relforcerowsecurity
    ) THEN
      forced := forced || ' ' || t;
    END IF;

    -- POSITIVE CONTROL. A read policy is meaningless if the session role has
    -- lost the underlying SELECT grant, and the app reads all three through the
    -- caller's own session. Asserted in the positive direction so a future
    -- over-broad revoke sweep is red here rather than a 42501 in production.
    IF NOT has_table_privilege('authenticated', 'public.' || t, 'select') THEN
      lost_sel := lost_sel || ' ' || t;
    END IF;

    -- 🚨 NEGATIVE CONTROL, and the one that keeps this file honest against its
    -- siblings. 20260910100000 and 20260910200000 revoked `anon` across the
    -- whole schema on the strength of "no permissive policy admits anon". These
    -- three tables are inside that sweep, so a policy added here that names anon
    -- or PUBLIC would silently re-open the class those files closed. Every
    -- policy in `expected` is TO authenticated; assert nothing has widened.
    IF EXISTS (
      SELECT 1 FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND p.polpermissive
        AND EXISTS (
          SELECT 1 FROM unnest(p.polroles) pr
          WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE')
        )
    ) THEN
      anon_pol := anon_pol || ' ' || t;
    END IF;
  END LOOP;

  SELECT coalesce(string_agg(' ' || e, ''), '') INTO missing
  FROM unnest(expected) e WHERE NOT (e = ANY (actual));

  SELECT coalesce(string_agg(' ' || a, ''), '') INTO extra
  FROM unnest(actual) a WHERE NOT (a = ANY (expected));

  IF no_rls <> '' THEN
    problems := problems || format('RLS is NOT enabled on:%s — every policy in this file is inert there', no_rls);
  END IF;
  IF forced <> '' THEN
    problems := problems || format('FORCE row level security is ON for:%s — production has it OFF on all three, and forcing it subjects the table owner to these policies too', forced);
  END IF;
  IF lost_sel <> '' THEN
    problems := problems || format('authenticated LOST SELECT on:%s — the policies here are load-bearing for session-role reads in app/ and lib/; restore the grant', lost_sel);
  END IF;
  IF anon_pol <> '' THEN
    problems := problems || format('a PERMISSIVE policy now names anon or PUBLIC on:%s — these tables are inside the anon revoke sweeps (20260910100000 / 20260910200000), and a policy admitting anon re-opens the class those files closed', anon_pol);
  END IF;
  IF missing <> '' THEN
    problems := problems || format('policy fingerprint(s) production has and this database does not:%s — a policy was dropped, renamed, re-roled, or its expression is not verbatim; see the MAINTENANCE CONTRACT in this file header', missing);
  END IF;
  IF extra <> '' THEN
    problems := problems || format('policy fingerprint(s) this database has and production does not:%s — an extra or drifted policy on one of the three; see the MAINTENANCE CONTRACT in this file header', extra);
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE '% policies across % tables fingerprint-identical to production 2026-09-10; no permissive policy admits anon; authenticated SELECT intact throughout',
    array_length(expected, 1), array_length(tables, 1);
END
$verify$;

COMMIT;
