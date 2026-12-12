-- Close the two SECURITY DEFINER functions whose call sites moved to the
-- service key in this same PR. Both were left open to `authenticated` on
-- purpose by 20260907100000 (its GROUP B) because, at that time, the admin
-- pages still called them as the signed-in user. This migration is the second
-- half of that trade: the callers moved, so the grant goes.
--
--   • recalc_deviations_for_detachment(uuid, date, date)
--       app/dashboard/admin/manhour/manpower-deviation/duty-gaps-actions.ts
--       (recalcDeviations) now calls it through createAdminClient().
--       This is the only WRITE in the 2026-09-07 definer-grant audit: a plain
--       guard could POST /rest/v1/rpc/recalc_deviations_for_detachment and
--       rewrite is_extension / is_undertime on dtr_entries for any detachment
--       over any date range — 534 rows in the impersonation test — from a
--       table the same guard reads zero rows of. The app-layer gate
--       (strict-admin + requireSectionEdit('manhour')) never saw the call.
--
--   • training_gate_incomplete_counts()
--       lib/training/gate-server.ts (countGatedIncomplete) now calls it
--       through createAdminClient(). Its only caller is
--       /dashboard/admin/training/compliance, gated by the parent layout's
--       requireAdminSection('training').
--
-- NOT training_gate_inputs(). That is a different function, it stays open to
-- `authenticated`, and it must: middleware.ts discards its error, so revoking
-- it would make the training gate fail OPEN and silent.
--
-- ---------------------------------------------------------------------------
-- DEPLOY ORDER — this is a real regression path, not a formality.
-- ---------------------------------------------------------------------------
-- 20260907100000_lock_down_security_definer_rpcs.sql (PR #1049, still open at
-- the time of writing) re-GRANTs `authenticated` on BOTH of these functions and
-- then asserts that grant is PRESENT. Applied in stamp order — 100000 before
-- 110000 — that is exactly the intended handover and everything is fine.
--
-- Applied out of order, 100000 SILENTLY RE-OPENS BOTH, and its own fail-loud
-- block still passes, because its GRANT runs before its assertion. Supabase
-- applies pending migrations sorted by version, so if this PR reaches
-- production first, 100000 is still "pending" and will run AFTER 110000 on the
-- next deploy — re-opening the write this migration exists to close.
--
--   ⇒ Either merge/apply PR #1049 FIRST, or drop the two GROUP B re-grants for
--     these functions from 100000 before it is applied. Confirm live proacl
--     after either deploy; do not trust the migration ledger to arbitrate.
--
-- ---------------------------------------------------------------------------
-- WHY A MIGRATION CAN GO INERT HERE — measured, not assumed.
-- ---------------------------------------------------------------------------
-- 20260601140000_advisor_function_hardening.sql line 91 already revokes
-- recalc_deviations_for_detachment from `authenticated`. Git blame shows that
-- line landed 2026-06-01 and was never edited. Production still carried
-- `authenticated=X/postgres` on 2026-09-07 — three months inert, with two
-- siblings from the very same file (compute_demand_snapshot,
-- recompute_dtr_flags) correctly locked to {postgres, service_role}.
--
-- The mechanism is pg_default_acl, not CREATE FUNCTION's PUBLIC default. On
-- this database, schema `public` carries ALTER DEFAULT PRIVILEGES rules from
-- TWO grantors (postgres AND supabase_admin), each granting anon=X *and*
-- authenticated=X on every newly created function. So any DROP + CREATE — such
-- as the 2026-06-15 project rebuild, after which the ledger holds no entries at
-- all for versions before 20260615 — re-grants BOTH roles no matter what an
-- earlier migration revoked. CREATE OR REPLACE preserves privileges; DROP +
-- CREATE does not. Any later migration that drops and recreates either function
-- must repeat the REVOKE below.
--
-- Consequence: this migration is NOT self-verifying by virtue of being merged.
-- Confirm live proacl after deploy, and at the wire with a real key.
--
-- GRANT-ONLY, deliberately. No auth.uid() check goes inside either body: both
-- now have a service-role caller, which has no auth.uid(), so an identity
-- check in the body would break the very call sites this PR just fixed.
--
-- ---------------------------------------------------------------------------
-- Verified against production 2026-09-07, three-arm, inside a rolled-back
-- transaction (proacl re-read afterwards and unchanged):
--   recalc_deviations_for_detachment
--     authenticated (real guard) BEFORE revoke .. ALLOWED
--     authenticated (real guard) AFTER  revoke .. 42501 permission denied
--     service_role               AFTER  revoke .. ALLOWED
--   training_gate_incomplete_counts .. same three results
--   control: training_gate_inputs() still executable by authenticated
-- ---------------------------------------------------------------------------

BEGIN;

REVOKE EXECUTE ON FUNCTION public.recalc_deviations_for_detachment(uuid, date, date) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.training_gate_incomplete_counts()                  FROM PUBLIC, anon, authenticated;

GRANT  EXECUTE ON FUNCTION public.recalc_deviations_for_detachment(uuid, date, date) TO service_role;
GRANT  EXECUTE ON FUNCTION public.training_gate_incomplete_counts()                  TO service_role;

-- ---------------------------------------------------------------------------
-- Fail loudly rather than ship a no-op. A REVOKE that does nothing looks
-- identical to a REVOKE that worked; 20260601140000 is the proof that the
-- difference matters. CI's "Replay from zero" job runs this file against an
-- empty database, so these assertions are exercised before production sees
-- them (the roles exist in a bare Supabase schema).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn    text;
  v_oid oid;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.recalc_deviations_for_detachment(uuid, date, date)',
    'public.training_gate_incomplete_counts()'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can still execute %', fn;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated can still execute % — the audit finding is NOT closed', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'service_role lost execute on % — the admin call site will break', fn;
    END IF;
  END LOOP;

  -- Positive control: the assertions above must not be passing because the
  -- roles are missing or has_function_privilege always returns false.
  IF NOT has_function_privilege('authenticated', 'public.training_gate_inputs()'::regprocedure::oid, 'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on training_gate_inputs() — the training gate would fail OPEN';
  END IF;
END $$;

COMMIT;
