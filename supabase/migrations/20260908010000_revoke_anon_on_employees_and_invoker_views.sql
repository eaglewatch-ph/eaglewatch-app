-- Retroactive companion to 20260907140000 (pg_default_acl Phase 3, TABLES and
-- SEQUENCES). That migration stopped NEW relations being born open to anon. It
-- deliberately reached back to nothing: ALTER DEFAULT PRIVILEGES only ever
-- affects objects created after it, and all 199 existing tables carry an
-- EXPLICIT anon grant in their own relacl. This file clears that explicit grant
-- off the objects where it is least defensible — the employees table and the 18
-- views anon can still name.
--
-- ---------------------------------------------------------------------------
-- WHY THIS IS TIDINESS, NOT A LEAK — AND WHY IT SHIPS ANYWAY
-- ---------------------------------------------------------------------------
-- public.employees has RLS enabled and every policy is gated on is_active_user(),
-- which is false for a logged-out caller, so anon reads zero rows TODAY. All 18
-- views are security_invoker=true (measured, not assumed — see the enumeration
-- below), so they too resolve their base-table RLS as the CALLING role and hand
-- anon zero rows.
--
-- So this is not a live exposure. It ships because the grant is a standing
-- dependency on RLS being right: the GRANT decides whether PostgREST
-- acknowledges the relation at all, and RLS is then the only thing between a
-- logged-out request and 110 columns of PII — name, address, birthdate,
-- government ID numbers, salary. One policy edited to an OR arm that is true for
-- anon, one view rebuilt without security_invoker (a CREATE OR REPLACE VIEW
-- silently drops it — that has happened here before), and the grant becomes the
-- exposure it currently only looks like. Removing it costs nothing and deletes
-- the whole class.
--
-- ---------------------------------------------------------------------------
-- WHAT WAS THERE (prod, 2026-09-07, read from pg_class.relacl)
-- ---------------------------------------------------------------------------
--   public.employees, grantee anon:
--     DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE
--   i.e. the full Supabase default — not the "SELECT/INSERT/UPDATE" an earlier
--   note recorded. anon could DELETE and TRUNCATE the table as far as the GRANT
--   is concerned; only RLS said otherwise, and RLS does not gate TRUNCATE at all.
--   There are no column-level ACLs: 0 of 110 columns carry one, so the table
--   grant is the whole story.
--
--   18 views in public carry an anon grant. The count is RE-ENUMERATED from
--   pg_class here rather than inherited from the definer audit's figure, and it
--   independently came back 18. Ten of them read employees; the other eight are
--   in scope for the same reason — an invoker view anon can name is a door.
--   All 18 are security_invoker=true and owned by postgres.
--
--   No PUBLIC (grantee 0) grant exists on employees or on any of the 18. That
--   matters: had one existed, revoking from anon would have closed nothing and
--   every assertion below would have passed while the door stayed open.
--
-- ---------------------------------------------------------------------------
-- MEASURED, NOT ASSUMED (prod, inside a rolled-back block, 2026-09-07)
-- ---------------------------------------------------------------------------
--   employees  BEFORE: anon sel=t ins=t upd=t del=t | authenticated sel=t | service_role sel=t
--   employees  AFTER : anon sel=f ins=f upd=f del=f | authenticated sel=t | service_role sel=t
--   views (18) anon SELECT           18 -> 0
--              authenticated SELECT  18 -> 18   (delta 0)
--              service_role SELECT   18 -> 18   (delta 0)
--   Production was then re-read from the catalog and confirmed unchanged.
--
-- ---------------------------------------------------------------------------
-- SCOPE — WHAT THIS DELIBERATELY DOES NOT DO
-- ---------------------------------------------------------------------------
-- * `authenticated` is untouched ON public.employees AND on 15 of the 18
--   views. It is ONE role covering guards and admins alike, so narrowing what
--   a guard may read is a different problem with a different fix (the
--   employees column-grant work), and folding it in here would make a
--   zero-risk migration a risky one.
--   THE EXCEPTION is the three service-role-only views (v_manhour_archive,
--   v_single_post_dtr, v_single_post_soundoffs), where this file revokes
--   `authenticated` to restore what 20260531010100 and 20260602010000 already
--   decided — see the note above those REVOKEs. That is the same leftover-
--   grant class as the anon work, not a new access decision: all six read
--   paths across the three views go through createAdminClient()
--   (app/dashboard/admin/manhour/archive/{page,actions}.ts,
--   app/dashboard/admin/manhour/single-post-recon/{page,[detachmentId]/page,
--   escalate-actions}.ts and lib/manhour/compliance-overview.ts, all via
--   lib/manhour/single-post-recon-query.ts), so no anon-key/authenticated
--   caller loses a read.
-- * service_role is untouched. It bypasses RLS, is server-only, and every
--   createAdminClient() read depends on it.
-- * The other 190 anon-granted tables are out of scope. Several are load-bearing
--   for logged-out flows (website_inquiries and website_applications take the
--   marketing site's lead capture), so a blanket revoke is an outage, not a fix.
--   They need per-table triage against their callers.
-- * A `revoke ... from anon` on employees also appears in the employees PII
--   column-grant work. Revoking an absent grant is a no-op, so the two do not
--   conflict and neither needs to know about the other.
--
-- BLAST RADIUS: none reachable. No route in the app reads employees or any of
-- these 18 views as a logged-out caller — the six unauthenticated route prefixes
-- (/client-portal, /uir/share, /ci/share, /inspection/share, /applicant-status,
-- /api/public) reference none of them. The anon KEY is the transport key for
-- every browser and server client, but a request carrying a session cookie
-- executes as `authenticated`, not `anon`; only genuinely logged-out requests
-- land on the role this migration closes.

BEGIN;

REVOKE ALL ON TABLE public.employees FROM anon;

REVOKE ALL ON TABLE
  public.detachment_areas,
  public.v_admin_inbox,
  public.v_dtr_noncompliance_incidents,
  public.v_dtr_noncompliance_summary,
  public.v_duty_extensions_deviation,
  public.v_employee_effective_status,
  public.v_employee_name_hygiene,
  public.v_guard_experience_days,
  public.v_guard_request_queue,
  public.v_manhour_archive,
  public.v_misfiled_guards,
  public.v_notification_center,
  public.v_overdue_movements,
  public.v_rate_limit_hits_recent,
  public.v_single_post_dtr,
  public.v_single_post_soundoffs,
  public.v_undertime_reports_deviation,
  public.v_unmanned_post_reviews_deviation
FROM anon;

-- Replay-from-zero divergence found while writing this migration's own
-- postcondition below: v_manhour_archive, v_single_post_dtr and
-- v_single_post_soundoffs are the only 3 of these 18 views whose creating/
-- altering migrations never issue an explicit `GRANT SELECT ... TO
-- authenticated` — 14 of the other 15 do (checked each one). The exception is
-- v_rate_limit_hits_recent: 20260528030200 grants only service_role, and it
-- holds authenticated SELECT in both replay and prod purely by default-ACL
-- accident. It is left in the `lost_auth` arm rather than `svc_only` so this
-- file does not silently change a view it never audited. Instead:
--   * 20260531010100_v_manhour_archive_security.sql explicitly
--     `REVOKE SELECT ON public.v_manhour_archive FROM authenticated`
--   * 20260602010000_single_post_recon_views.sql explicitly
--     `revoke all on public.v_single_post_dtr, public.v_single_post_soundoffs
--     from anon, authenticated`
-- i.e. on a from-zero rebuild these three end SERVICE-ROLE-ONLY, by design —
-- both are read exclusively via createAdminClient() in app code
-- (app/dashboard/admin/manhour/archive/{page,actions}.ts,
-- lib/manhour/single-post-recon-query.ts all use the admin client; no
-- authenticated/anon-key call site reads any of the three anywhere in the
-- repo). But production's relacl for all three carries an explicit
-- `authenticated=arwdDxtm/postgres` grant today — the whole default bundle,
-- not merely SELECT — that no migration in this
-- repo ever issued — confirmed by this file's own "measured, not assumed"
-- prod audit above (authenticated SELECT 18 -> 18, delta 0, i.e. authenticated
-- already held SELECT on all 18 views, these three included, before this file
-- runs). That grant is unreachable (nothing calls these views as
-- authenticated) but it is still the ACL prod is running today, and the
-- postcondition below is asserting against that real prod state, not against
-- what these three views' own migrations intended.
--
-- The replay failure is therefore REAL, and it points at prod, not at the
-- replay: the intended ACL for these three is service-role-only, and prod's
-- `authenticated` grant is DRIFT — and the cause is NOT a DROP+CREATE of these
-- views (no migration drops them; `git log -S` finds no such commit; live
-- pg_get_viewdef still matches the migration files). It is a whole-database
-- LOGICAL RESTORE between 2026-06-14 and 2026-06-16, and it voided EVERY
-- revoke issued before it.
--
-- The oids are the evidence: public holds 165 relations at oid 22855..24743 in
-- one contiguous run, then 73 at 35338..302043. Objects created weeks apart
-- (employees 23642, detachments 23363, v_admin_inbox 24607, v_manhour_archive
-- 24678) sit inside that first run in DEPENDENCY order, not creation order —
-- the signature of a pg_dump restore. Everything present on 06-14 came back
-- under the then-default ACL ({anon,authenticated,service_role}=arwdDxtm), and
-- pg_dump's emitted GRANTs only ever add. Revokes dated after 06-16 (e.g.
-- 20260807's on v_user_last_activity, v_uir_deviations, v_inspection_deviations)
-- survive; revokes before it did not. This is also why line 168's
-- "20260601140000 revoked EXECUTE on 40 functions … never took effect on
-- production" is true — same event, not a separate mystery.
--
-- 🚨 So this is a CLASS, not these three views. Every REVOKE in a migration
-- dated before ~20260615 should be assumed void on production until measured.
-- `audit:definer-drift` covers FUNCTIONS; nothing covers relations. That audit
-- is a follow-up, deliberately not folded in here.
--
-- So the fix is to make PROD agree with the two security migrations, not to
-- codify the drift. Granting `authenticated` back would re-open three views
-- that 20260531010100 and 20260602010000 deliberately closed — and would make
-- that reopening permanent and reproducible, which is the opposite of what
-- this PR is for. Revoking is also in scope by this file's own title: it is
-- the same leftover-grant class as the anon work above.
REVOKE ALL ON TABLE
  public.v_manhour_archive,
  public.v_single_post_dtr,
  public.v_single_post_soundoffs
FROM authenticated;

-- Fail loud rather than ship a no-op. The workstream this belongs to exists
-- because 20260601140000 revoked EXECUTE on 40 functions, is entirely correct in
-- this repo, and never took effect on production. CI's "Replay from zero" job
-- runs this file against a real local Supabase, so these assertions are
-- exercised before prod — and `npm run audit:definer-drift` (now credentialled,
-- 2026-09-07) is the standing check that the applied state has not drifted back.
DO $verify$
DECLARE
  v            text;
  views        text[] := ARRAY[
    'detachment_areas','v_admin_inbox','v_dtr_noncompliance_incidents',
    'v_dtr_noncompliance_summary','v_duty_extensions_deviation',
    'v_employee_effective_status','v_employee_name_hygiene',
    'v_guard_experience_days','v_guard_request_queue','v_manhour_archive',
    'v_misfiled_guards','v_notification_center','v_overdue_movements',
    'v_rate_limit_hits_recent','v_single_post_dtr','v_single_post_soundoffs',
    'v_undertime_reports_deviation','v_unmanned_post_reviews_deviation'];
  svc_only     text[] := ARRAY[
    'v_manhour_archive','v_single_post_dtr','v_single_post_soundoffs'];
  still_anon   text := '';
  still_auth   text := '';
  lost_auth    text := '';
  lost_svc     text := '';
  not_invoker  text := '';
  -- Every arm appends here instead of raising on the spot. A postcondition
  -- that RAISEs at the first failure reports exactly one problem per CI run,
  -- so a migration with two independent defects costs two full red round-trips
  -- to discover — which is precisely how this file's own replay failure hid
  -- everything downstream of it until it was fixed.
  problems     text[] := '{}';
BEGIN
  -- THE INVARIANT — anon must hold nothing on employees. All four DML verbs,
  -- not just SELECT: the grant that was there covered DELETE and TRUNCATE too,
  -- and TRUNCATE is not gated by RLS at all, so "it read zero rows" was never
  -- the whole reassurance it sounded like.
  IF has_table_privilege('anon','public.employees','select')
     OR has_table_privilege('anon','public.employees','insert')
     OR has_table_privilege('anon','public.employees','update')
     OR has_table_privilege('anon','public.employees','delete') THEN
    problems := problems || format(
      'anon still holds privileges on public.employees after the revoke (sel=%s, ins=%s, upd=%s, del=%s) — check for a PUBLIC grant, which REVOKE ... FROM anon does not touch',
      has_table_privilege('anon','public.employees','select'),
      has_table_privilege('anon','public.employees','insert'),
      has_table_privilege('anon','public.employees','update'),
      has_table_privilege('anon','public.employees','delete'));
  END IF;

  -- POSITIVE CONTROL, and the "did not over-reach" assertion in one. If
  -- has_table_privilege simply answered false for everything, the check above
  -- would pass while proving nothing; authenticated and service_role must still
  -- come back true on the very same relation. Every admin page reads employees
  -- as one or the other, so a false here is an outage rather than a lint.
  IF NOT has_table_privilege('authenticated','public.employees','select') THEN
    problems := problems || 'authenticated lost SELECT on public.employees — the revoke was too broad (every admin page reads it as the logged-in user)';
  END IF;
  IF NOT has_table_privilege('service_role','public.employees','select') THEN
    problems := problems || 'service_role lost SELECT on public.employees — the revoke was too broad (createAdminClient() reads it)';
  END IF;

  FOREACH v IN ARRAY views LOOP
    IF has_table_privilege('anon','public.'||v,'select') THEN
      still_anon := still_anon || ' ' || v;
    END IF;
    -- Three of the eighteen are service-role-only by design (20260531010100,
    -- 20260602010000) and every call site reads them via createAdminClient().
    -- For those, an authenticated grant is the defect; for the other fifteen,
    -- losing it would be.
    IF v = ANY (svc_only) THEN
      -- ANY privilege, not just SELECT: prod's grant is the full arwdDxtm
      -- bundle, so a SELECT-only test would pass with INSERT/UPDATE/DELETE/
      -- TRUNCATE still held and the error message below would be a lie.
      -- aclexplode also sees column-level grants that has_table_privilege
      -- would miss.
      IF EXISTS (
        SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
        WHERE c.oid = ('public.'||v)::regclass
          AND a.grantee = 'authenticated'::regrole
      ) THEN
        still_auth := still_auth || ' ' || v;
      END IF;
    ELSIF NOT has_table_privilege('authenticated','public.'||v,'select') THEN
      lost_auth := lost_auth || ' ' || v;
    END IF;
    IF NOT has_table_privilege('service_role','public.'||v,'select') THEN
      lost_svc := lost_svc || ' ' || v;
    END IF;
    -- security_invoker is the reason this migration is tidiness rather than a
    -- fix for a live leak, so it is asserted rather than trusted. A
    -- CREATE OR REPLACE VIEW drops the option silently; if one of these has
    -- already lost it, the finding is bigger than the grant and must not pass
    -- quietly under cover of "anon gets zero rows anyway".
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = v AND c.relkind = 'v'
        AND c.reloptions @> ARRAY['security_invoker=true']
    ) THEN
      not_invoker := not_invoker || ' ' || v;
    END IF;
  END LOOP;

  IF still_anon <> '' THEN
    problems := problems || format('anon still holds SELECT on:%s — REVOKE ... FROM anon does not clear a PUBLIC grant', still_anon);
  END IF;
  IF still_auth <> '' THEN
    problems := problems || format('authenticated still holds privileges on service-role-only views:%s — 20260531010100 and 20260602010000 revoked them; the 2026-06-14/16 logical restore put the default ACL back', still_auth);
  END IF;
  IF lost_auth <> '' THEN
    problems := problems || format('authenticated lost SELECT on:%s — the revoke was too broad', lost_auth);
  END IF;
  IF lost_svc <> '' THEN
    problems := problems || format('service_role lost SELECT on:%s — the revoke was too broad', lost_svc);
  END IF;
  IF not_invoker <> '' THEN
    problems := problems || format('these views are NOT security_invoker and were running as their owner:%s — run npm run lint:invoker; the grant was the smaller half of this problem', not_invoker);
  END IF;

  -- ONE exception listing everything, so a red CI log is a complete worklist
  -- rather than the first item of one.
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'anon revoked on public.employees and % invoker views; authenticated also revoked on the 3 service-role-only views; service_role intact everywhere', array_length(views,1);
END
$verify$;

COMMIT;
