-- DAR coverage grants: a 60-day cap, and a one-time sweep of grants whose non-admin granter no longer supervises the detachment (#2985).
-- A coverage row lets the covering employee file DAR and, since 20270117120500, read the detachment's UIRs, alerts and guard documents. Two gaps were
-- left open there: (1) a grant outlived the supervisor who made it, (2) the date range had no length limit. Owner decisions 2026-12-04:
--   D1  one grant spans at most 60 days (covering_until - covering_from + 1 <= 60). Prod holds one grant (5 days): ADD ... NOT VALID then VALIDATE.
--   D2  grants are admin-only since 20270117120400 (the write policy needs the admin tier), so no new non-admin grant can be made. The grants a
--       supervisor made before that are swept ONCE here: a grant whose granter is not admin tier (has_admin_tier_role on their profile roles) and does
--       not hold a standing supervisor link to that detachment gets revoked_at = now() (revoked_by_user_id stays NULL = revoked by the system, not by a
--       person). LEGACY ROWS ONLY: created_at < 2026-12-04 09:57:22+00, the prod apply time of 20270117120400_dar_coverage_admin_only_writes
--       (schema_migrations version 20261204095722); every row made after it went through the admin-only policy, so it is an admin's grant and is
--       never judged by the granter's CURRENT roles or links. No end-date filter: an ended but unrevoked row still exposes DAR entries. A NULL
--       granter is swept too: the old policy never bound granted_by_user_id to the writer, while the admin actions always stamp it.
--       An admin-made legacy grant is never touched (an admin needs no link).
--   D3  created_at is untrusted for an OLD row (the old policy let a supervisor write it), so a row that LOOKS made after the cutoff but whose window already
--       ended, with a non-admin granter and no standing link, is AMBIGUOUS: a demoted admin's backdated grant and a forged legacy row look the same.
--       Neither is guessed: the migration refuses to commit (errcode 55006, the 20270117120500 pattern, ids in the HINT) and the owner must revoke each
--       flagged row (and, if still wanted, have a current admin re-issue it) before re-applying: the guard records no decision, so a row left in place refuses every retry. Prod holds no such row (its one row is a 2026-05-28 legacy row with no granter: swept).
--       There is deliberately NO trigger: if supervisors may grant again later, that change must bring the revoke rule back with it.
-- STANDING = a detachment_supervisors row for that detachment whose employee holds the granter's login (user_id or linked_user_ids) and is not
-- permanently out (is_permanent_out_status). The sweep is idempotent: a second run revokes nothing (revoked rows are skipped).
-- LOCKS: ADD CONSTRAINT takes a brief ACCESS EXCLUSIVE on dar_supervisor_coverage (a handful of rows); the sweep takes row locks only.
-- BACKOUT: ALTER TABLE public.dar_supervisor_coverage DROP CONSTRAINT dar_supervisor_coverage_max_60_days. Revoked rows stay revoked (an admin re-grants).
-- Proof: supabase/tests/doc_register_read_scope.test.sql (cap, sweep revokes, admin grant survives, standing / other-detachment grants untouched, access lost).

DO $cap$
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.dar_supervisor_coverage'::regclass AND conname = 'dar_supervisor_coverage_max_60_days') THEN
    ALTER TABLE public.dar_supervisor_coverage
      ADD CONSTRAINT dar_supervisor_coverage_max_60_days CHECK (covering_until - covering_from + 1 <= 60) NOT VALID;
  END IF;
  ALTER TABLE public.dar_supervisor_coverage VALIDATE CONSTRAINT dar_supervisor_coverage_max_60_days;
END $cap$;

UPDATE public.dar_supervisor_coverage c
   SET revoked_at = now(), revoked_by_user_id = NULL
 WHERE c.revoked_at IS NULL
   AND c.created_at < '2026-12-04 09:57:22+00'
   AND NOT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = c.granted_by_user_id), false)
   AND NOT EXISTS (
     SELECT 1
       FROM public.detachment_supervisors ds
       JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = c.detachment_id
        AND (e.user_id = c.granted_by_user_id OR c.granted_by_user_id = ANY (e.linked_user_ids))
        AND NOT public.is_permanent_out_status(e.status));

DO $guard$
DECLARE
  v_n   integer;
  v_ids text;
BEGIN
  SELECT count(*), string_agg(c.id::text, ', ' ORDER BY c.id) INTO v_n, v_ids
    FROM public.dar_supervisor_coverage c
   WHERE c.revoked_at IS NULL
     AND c.created_at >= '2026-12-04 09:57:22+00'
     AND c.covering_until < (now() AT TIME ZONE 'Asia/Manila')::date
     AND NOT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = c.granted_by_user_id), false)
     AND NOT EXISTS (
       SELECT 1
         FROM public.detachment_supervisors ds
         JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = c.detachment_id
          AND (e.user_id = c.granted_by_user_id OR c.granted_by_user_id = ANY (e.linked_user_ids))
          AND NOT public.is_permanent_out_status(e.status));
  IF v_n > 0 THEN
    RAISE EXCEPTION 'DAR coverage sweep (#2985): % ended, unrevoked coverage row(s) with a creation time after the admin-only rollout have a non-admin granter with no supervisor link; an owner must revoke each flagged row (and, if still wanted, have a current admin re-issue it) before this migration is applied', v_n
      USING ERRCODE = '55006', HINT = v_ids;
  END IF;
END $guard$;
