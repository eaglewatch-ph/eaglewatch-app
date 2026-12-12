-- The last eight anon grants in `public` — the ones the relation-grant invariant
-- is STRUCTURALLY INCAPABLE of reporting. Sixth companion to 20260907140000
-- (pg_default_acl Phase 3), after 20260908010000 / 20260908040000 /
-- 20260909000000 / 20260910000000 and the 176-table sweep in 20260910100000.
--
-- ---------------------------------------------------------------------------
-- WHY A SEPARATE MIGRATION, AND WHY THE GUARD CANNOT FIND THESE
-- ---------------------------------------------------------------------------
-- `npm run verify:relation-grants` (scripts/check-relation-grants.mjs) states:
--
--     a relation whose RLS admits no session-role rows, or a sequence (RLS
--     cannot gate one at all), must not carry an anon/authenticated grant.
--
-- "Admits no rows" is decided over policy ROLES, because that is the only half
-- of the question a catalog can answer: `policy_roles` in
-- scripts/lib/relation-grant-invariant.mjs treats a policy role of oid 0
-- (PUBLIC) as naming every session role, since PUBLIC really does reach both.
--
-- Each of the eight tables below has at least one PERMISSIVE policy written
-- with NO `TO` clause — which Postgres stores as `TO PUBLIC`. So anon IS named
-- by a policy on every one of them, the `deny-all-table-granted` arm cannot
-- fire, and 🚨 THE INVARIANT IS SATISFIED BY CONSTRUCTION. These eight are not
-- an oversight in the 176-table sweep; they are the shape that sweep's own
-- query was blind to, which is why they need their own file, their own
-- evidence, and their own review.
--
-- Production carried 184 anon-granted tables before 20260910100000. That file
-- took 176. These are the other eight, and after this one the number is ZERO —
-- across tables, views, matviews, sequences, column grants and grants to PUBLIC.
--
-- ---------------------------------------------------------------------------
-- THE EIGHT, AND WHY REVOKING IS SAFE — DERIVED FROM THE LIVE CATALOG
-- ---------------------------------------------------------------------------
-- Every PERMISSIVE policy that names anon or PUBLIC on these tables was read out
-- of production's catalog on 2026-09-10 via `pg_get_expr(polqual|polwithcheck)`
-- — not inherited from the audit note, not read off the app. Table by table,
-- the PUBLIC-role permissive policies and what their predicates rest on:
--
--   detachment_shift_audit            admin_select (SELECT)
--       EXISTS(profiles WHERE id = auth.uid() AND 'admin' = ANY(roles))
--       — and it is the table's ONLY policy, so anon has no INSERT/UPDATE/DELETE
--         policy at all.
--   detachment_shift_change_requests  admin_update (UPDATE)          auth.uid()
--                                     sa_or_admin_insert (INSERT)    auth.uid()
--                                     sa_or_admin_select (SELECT)    auth.uid()
--   employee_offenses                 employee_offenses_write (ALL)
--       is_active_user() AND profiles.roles && ARRAY['admin']
--       — the SELECT policy here is `TO authenticated`; this FOR ALL one is the
--         PUBLIC one, and it is what anon's reads land on.
--   guard_movement_reports            gmv: admin delete (DELETE)     auth.uid()
--   ias_records                       ias_records_no_delete (DELETE) USING false
--   notification_settings             Admins can manage … (ALL)      auth.uid()
--   sa_inspections_planet_sports_det  admin update / read own or higher /
--                                     sa insert                      auth.uid()
--   sa_inspections_planet_sports_sp   admin update / read own or higher /
--                                     sa insert                      auth.uid()
--
-- Every one of those predicates is `auth.uid()`- or `is_active_user()`-based, or
-- is literally `false`. `auth.uid()` reads `sub` out of the request JWT, and an
-- anon-key request has no `sub`, so it is NULL: `submitted_by = NULL` is NULL
-- (not true), a scalar subquery over `profiles WHERE id = NULL` returns NULL and
-- `NULL @> ARRAY[…]` is NULL, and `is_active_user()` is an EXISTS over the same
-- comparison, so it returns a hard false. Nothing here can be true for anon.
--
-- 🚨 THIS IS RE-DERIVED AT APPLY TIME, NOT INHERITED. Arm (7) of the
-- postcondition walks every permissive anon/PUBLIC policy on these eight and
-- requires its predicate to mention auth.uid() or is_active_user(), or to be the
-- literal `false`. A policy added later that admits anon on its own terms —
-- `USING (true)`, `USING (is_published)` — rolls this whole transaction back
-- instead of silently taking a read someone meant to work.
--
-- MEASURED ON PRODUCTION, 2026-09-10, read-only, as the anon role inside a
-- transaction that rolled back:
--
--   guard_movement_reports  => 0 rows        ias_records  => 0 rows
--   the other six           => 42501
--
-- The six that raise do so because their PUBLIC policies read `public.profiles`
-- to evaluate, and RLS policy expressions run as the QUERYING role — anon lost
-- SELECT on `profiles` in 20260910100000. So six of the eight are already an
-- error rather than an empty answer; this file makes all eight an error on the
-- table itself. In neither state does anon get a row.
--
-- ---------------------------------------------------------------------------
-- WHAT IS ACTUALLY BEING TAKEN AWAY, THEN — the honest answer
-- ---------------------------------------------------------------------------
-- Not a read: there is no row for anon to lose, on either state, measured above.
-- What goes is the pair RLS does NOT gate:
--
--   * TRUNCATE — not a row-level operation, so no policy is consulted. anon
--     holds it on all eight today (`has_table_privilege('anon', t, 'TRUNCATE')`
--     is true), which means the anon key that ships in the browser bundle can
--     empty `ias_records` and `guard_movement_reports`. THIS is the reason the
--     file exists; the "anon can read nothing" argument is why shipping it is
--     safe, not why it is worth shipping.
--   * REFERENCES — the right to point a foreign key at these tables.
--
-- …and the standing invitation for the next policy with an arm true for anon to
-- turn a dormant grant into a live leak.
--
-- ---------------------------------------------------------------------------
-- SHOULD THE INVARIANT BE STRENGTHENED TO SEE THIS SHAPE? — DECIDED: NO, NOT
-- BY READING PREDICATES. YES, BY A ZERO RATCHET. (see the PR body)
-- ---------------------------------------------------------------------------
-- Teaching `relation-grant-invariant.mjs` to judge whether a PUBLIC policy's
-- predicate "can ever be true for anon" means static analysis of arbitrary SQL,
-- and it is wrong in both directions: `USING (is_published)` genuinely admits
-- anon and mentions no auth function, while a legitimately public table would be
-- flagged for the same reason. Arm (7) below is that same heuristic, and it is
-- only defensible here because its subject is EIGHT NAMED TABLES whose
-- predicates a human has read — as a repo-wide guard it would be a false-red
-- generator.
--
-- The strengthening that costs nothing and cannot rot is arithmetic, not
-- analysis: after this migration, `anon` holds ZERO privileges on ZERO relations
-- in `public` — on production and on a from-zero replay alike, measured both
-- ways today. Arm (8) asserts exactly that, over every relkind, both ACL levels
-- and grantee 0. A guard for "anon holds anything at all in public" needs no
-- opinion about predicates, and the day a genuinely public table arrives it is
-- one reviewed `EXCEPTIONS` entry in the existing assert-in-both-directions
-- allowlist. That change belongs to the guard, not to a migration, so this file
-- proves the fact and the PR body proposes the ratchet.
--
-- ---------------------------------------------------------------------------
-- 🚨 WHAT THIS MIGRATION MUST NOT TOUCH
-- ---------------------------------------------------------------------------
-- `authenticated` and `service_role` are not named in the REVOKE, and both are
-- asserted afterwards on all eight. This is NOT a "revoke everything from every
-- session role" sweep. It also deliberately keeps `authenticated`'s USAGE,
-- SELECT on SEQUENCE public.biometric_scans_id_seq — the one entry in
-- scripts/lib/relation-grant-invariant.mjs EXCEPTIONS, load-bearing for the
-- CrossChex import (see 20260909000000) — and asserts it in BOTH directions,
-- because a sweep of this shape is exactly what would take it.
--
-- ---------------------------------------------------------------------------
-- BLAST RADIUS, IDEMPOTENCE AND ROLLBACK
-- ---------------------------------------------------------------------------
-- REVOKE updates the pg_class ACL and invalidates the relcache; it takes no
-- ACCESS EXCLUSIVE lock and rewrites nothing. The whole file is one transaction:
-- if any postcondition fails, nothing is revoked. Applied to a database already
-- swept, every REVOKE is a no-op and the postcondition still passes (an arm).
-- To roll back by hand, re-grant the bundle — but that is a decision to re-open
-- the class, not a repair.
--
-- Unlike 20260910000000, this one DOES have to be applied to production: the
-- effect is not already live there. Both states are arms in
-- scripts/sql-arms/20260910200000-anon-public-policy-tables.mjs.

BEGIN;

-- The eight. Derived, not curated: this is every relation in `public` on which
-- `anon` holds any privilege after 20260910100000, and production and a
-- from-zero `supabase db reset` agree on the list name for name, each with the
-- identical pre-2026-09-07 default-ACL bundle
-- (DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE).
REVOKE ALL PRIVILEGES ON TABLE
  public.detachment_shift_audit,
  public.detachment_shift_change_requests,
  public.employee_offenses,
  public.guard_movement_reports,
  public.ias_records,
  public.notification_settings,
  public.sa_inspections_planet_sports_det,
  public.sa_inspections_planet_sports_sp
FROM anon;

DO $verify$
DECLARE
  swept          text[] := ARRAY[
    'detachment_shift_audit', 'detachment_shift_change_requests', 'employee_offenses',
    'guard_movement_reports', 'ias_records', 'notification_settings',
    'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp'
  ];
  t              text;
  v_oid          oid;
  pol            record;
  expr           text;
  still_open     text := '';
  auth_lost      text := '';
  svc_lost       text := '';
  rls_off        text := '';
  no_public_pol  text := '';
  admits_anon    text := '';
  missing        text := '';
  residue        text := '';
  problems       text[] := '{}';
BEGIN
  -- (0) The list is the assertion's subject as well as the REVOKE's, so pin its
  -- size first: a list that lost entries in an edit would otherwise assert less
  -- and still report a clean run, which is the shape every guard in this repo
  -- fails by.
  IF coalesce(array_length(swept, 1), 0) <> 8 THEN
    problems := problems || format(
      'the sweep list holds %s entries, not the 8 anon-granted tables measured on production and on a from-zero replay on 2026-09-10 — the list has been edited without re-deriving it',
      coalesce(array_length(swept, 1), 0));
  END IF;

  FOREACH t IN ARRAY swept LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      missing := missing || ' ' || t;
      CONTINUE;
    END IF;

    -- (1) THE POINT OF THE FILE. Any privilege at all, read three ways, because
    -- a REVOKE naming `anon` does not reach all three: table-level ACLs are the
    -- ordinary case; COLUMN-level ACLs are cleared by `REVOKE ALL PRIVILEGES ON
    -- TABLE` (measured on a replayed stack while writing 20260910100000, not
    -- assumed) but not by a narrower revoke; and a grant made to PUBLIC reaches
    -- anon and is NOT cleared by `... FROM anon` at all, so grantee 0 is read as
    -- anon here. A SELECT-only test would also pass a table on which anon still
    -- holds TRUNCATE, which is half the reason to ship this.
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = v_oid AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
    ) OR EXISTS (
      SELECT 1 FROM pg_attribute att, aclexplode(att.attacl) a
      WHERE att.attrelid = v_oid AND att.attnum > 0 AND NOT att.attisdropped
        AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
    ) THEN
      still_open := still_open || ' ' || t;
    END IF;

    -- (2) POSITIVE CONTROL, and the arm that makes this file safe to run on a
    -- live database: `authenticated` is what the entire signed-in app reads as.
    -- A revoke that reached it would be an agency-wide outage, and an assertion
    -- that only checked anon would be satisfied by it.
    IF NOT has_table_privilege('authenticated', v_oid, 'SELECT') THEN
      auth_lost := auth_lost || ' ' || t;
    END IF;

    -- (3) POSITIVE CONTROL. Every cron, every admin client and every DEFINER
    -- fallback reads as service_role.
    IF NOT has_table_privilege('service_role', v_oid, 'SELECT') THEN
      svc_lost := svc_lost || ' ' || t;
    END IF;

    -- (4) With RLS off there is no compensating control at all and every row is
    -- readable, which is the strictly worse `rls-off-table-granted` shape —
    -- fixed by capturing policies (see 20260910000000), not by revoking a grant.
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = v_oid AND relrowsecurity) THEN
      rls_off := rls_off || ' ' || t;
    END IF;

    -- (5) MEMBERSHIP. What distinguishes these eight from the 176 is that a
    -- PERMISSIVE policy here names anon or PUBLIC — that is precisely why
    -- verify:relation-grants could never report them. A table in this list with
    -- no such policy is an ordinary deny-all table that belongs in the other
    -- file, and its presence here means the list was assembled from the wrong
    -- question.
    IF NOT EXISTS (
      SELECT 1 FROM pg_policy p
      WHERE p.polrelid = v_oid AND p.polpermissive
        AND EXISTS (
          SELECT 1 FROM unnest(p.polroles) pr
          WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE')
        )
    ) THEN
      no_public_pol := no_public_pol || ' ' || t;
    END IF;

    -- (6) 🚨 THE LICENCE, RE-DERIVED AT APPLY TIME RATHER THAN INHERITED FROM
    -- THE AUDIT. Revoking is safe because every predicate that anon's requests
    -- land on rests on identity — auth.uid(), which is NULL without a JWT `sub`,
    -- or is_active_user(), an EXISTS over that same NULL comparison — or is the
    -- literal `false`. This asks the catalog again at the moment of application:
    -- if one of these eight has since gained a permissive anon/PUBLIC policy
    -- that could be true for anon on its own terms (`USING (true)`,
    -- `USING (is_published)`), this file would be taking a read someone meant to
    -- work, and the whole transaction rolls back instead.
    --
    -- This is a TEXT test over a deparsed expression, and it is only defensible
    -- because its subject is eight named tables whose predicates a human has
    -- read. It is deliberately NOT proposed as a repo-wide guard; see the header.
    FOR pol IN
      SELECT p.polname,
             pg_get_expr(p.polqual, p.polrelid)      AS q,
             pg_get_expr(p.polwithcheck, p.polrelid) AS w
      FROM pg_policy p
      WHERE p.polrelid = v_oid AND p.polpermissive
        AND EXISTS (
          SELECT 1 FROM unnest(p.polroles) pr
          WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE')
        )
      ORDER BY p.polname
    LOOP
      expr := concat_ws(' AND ', pol.q, pol.w);
      IF NOT (
        strpos(expr, 'auth.uid()') > 0
        OR strpos(expr, 'is_active_user()') > 0
        OR btrim(expr) = 'false'
      ) THEN
        admits_anon := admits_anon || ' ' || t || '.' || pol.polname;
      END IF;
    END LOOP;
  END LOOP;

  -- (7) 🔑 THE DATABASE, NOT THE LIST — and the strongest single fact this
  -- workstream produces. Everything above judges the eight names written below.
  -- This asks whether `anon` holds ANY privilege on ANY relation in `public`,
  -- across every relkind (tables, partitioned tables, views, matviews,
  -- sequences, foreign tables), at BOTH ACL levels, counting grantee 0 as anon.
  -- Measured on 2026-09-10 the answer after this file is ZERO, on production and
  -- on a from-zero `supabase db reset` alike. A table this file forgot, a view
  -- somebody grants next month, a sequence a `serial` column drags in — all land
  -- here, with no predicate analysis and nothing to keep in step.
  SELECT coalesce(string_agg(' ' || x.relkind || ':' || x.relname, '' ORDER BY x.relname), '')
    INTO residue
  FROM (
    SELECT c.relkind::text AS relkind, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND (
        EXISTS (
          SELECT 1 FROM aclexplode(c.relacl) a
          WHERE a.grantee = 0 OR a.grantee = 'anon'::regrole
        )
        OR EXISTS (
          SELECT 1 FROM pg_attribute att, aclexplode(att.attacl) a
          WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
            AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
        )
      )
  ) x;

  -- Every arm APPENDS; one exception is raised at the end naming all of them, so
  -- a red CI log is a complete worklist rather than the first item of one. Every
  -- append is format(), i.e. typed text: `text[] || 'a bare literal'` resolves to
  -- anyarray || anyarray and the block dies with `malformed array literal`
  -- instead of reporting anything.
  IF missing <> '' THEN
    problems := problems || format('named in the sweep list but not a relation in public:%s — the list names a table this database does not have', missing);
  END IF;
  IF still_open <> '' THEN
    problems := problems || format('anon STILL holds privileges on:%s — a REVOKE naming anon does NOT clear a grant made to PUBLIC, and PUBLIC reaches anon', still_open);
  END IF;
  IF auth_lost <> '' THEN
    problems := problems || format('authenticated LOST SELECT on:%s — the revoke was too broad; this is the signed-in app going dark, not a tidy-up', auth_lost);
  END IF;
  IF svc_lost <> '' THEN
    problems := problems || format('service_role LOST SELECT on:%s — the revoke was too broad; every cron and admin-client read goes through this role', svc_lost);
  END IF;
  IF rls_off <> '' THEN
    problems := problems || format('RLS is NOT enabled on:%s — that is the strictly worse rls-off-table-granted shape, which is fixed by capturing policies (see 20260910000000), not by revoking a grant', rls_off);
  END IF;
  IF no_public_pol <> '' THEN
    problems := problems || format('no PERMISSIVE policy names anon or PUBLIC on:%s — that table is an ordinary deny-all table the invariant CAN report, so it belongs in 20260910100000, not in this file; the list was built from the wrong question', no_public_pol);
  END IF;
  IF admits_anon <> '' THEN
    problems := problems || format('a PERMISSIVE anon/PUBLIC policy rests on neither auth.uid() nor is_active_user() nor the literal false:%s — it may be true for an anon request on its own terms, so revoking would take a read that is meant to work; review the predicate before re-running', admits_anon);
  END IF;
  IF residue <> '' THEN
    problems := problems || format('anon still holds privileges somewhere in public (relkind:name):%s — after this file the correct count is ZERO relations, which is what production and a from-zero replay both measured on 2026-09-10', residue);
  END IF;

  -- 🚨 THE DELIBERATE EXCEPTION, ASSERTED IN BOTH DIRECTIONS.
  -- biometric_scans_id_seq is a SEQUENCE and is not in the list above, so nothing
  -- here should reach it — but "revoke everything from every session role" is
  -- precisely the reading of this file that would, and the failure it causes (the
  -- CrossChex import dying with 42501 on the next upload) surfaces in production
  -- rather than in any test. See scripts/lib/relation-grant-invariant.mjs
  -- EXCEPTIONS and 20260909000000.
  IF NOT has_sequence_privilege('authenticated', 'public.biometric_scans_id_seq', 'USAGE') THEN
    problems := problems || format('authenticated LOST USAGE on biometric_scans_id_seq — this grant is load-bearing for the CrossChex biometrics import (app/dashboard/admin/manhour/biometrics/upload/actions.ts inserts as the session role into a serial-id table); restore it');
  END IF;
  IF has_sequence_privilege('authenticated', 'public.biometric_scans_id_seq', 'UPDATE') THEN
    problems := problems || format('authenticated holds UPDATE (setval) on biometric_scans_id_seq — the deliberate exception is USAGE, SELECT only');
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'anon revoked on the % PUBLIC-policy tables the invariant cannot report; anon now holds ZERO privileges on ZERO relations in public; authenticated and service_role intact on all of them; biometric_scans_id_seq still USAGE,SELECT to authenticated and no setval',
    array_length(swept, 1);
END
$verify$;

COMMIT;
