-- audit_log.actor_role: allow 'department_manager'.
--
-- lib/audit-log.ts (auditActorRole) now logs a department manager as 'department_manager' instead of
-- folding them into 'admin' (every DM carries the injected 'admin' bit, so the log could not tell
-- them apart). The column CHECK from 20260507174342_audit_log.sql lists the roles it accepts, and
-- logAuditEvent swallows an insert error by design — so without this widening every DM's audit row
-- would be silently LOST. Apply on prod BEFORE the code that writes the new value deploys.
--
-- Widening only: every existing row already satisfies the new list. Idempotent — the constraint is
-- replaced only when its definition differs from the target, so a re-run is a no-op. The DROP lives
-- inside the DO block (the Supabase MCP refuses a top-level DROP). lock_timeout keeps the brief
-- ACCESS EXCLUSIVE lock from queueing behind a long transaction on a hot insert-only table: it
-- fails fast instead, and the apply can simply be retried.

DO $$
DECLARE
  v_target constant text :=
    'CHECK ((actor_role = ANY (ARRAY[''super_admin''::text, ''department_manager''::text, ''admin''::text, ''supervisor''::text, ''sa''::text, ''guard''::text, ''system''::text, ''anonymous''::text])))';
  v_current text;
  v_after   text;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  SELECT pg_get_constraintdef(oid) INTO v_current
  FROM pg_constraint
  WHERE conrelid = 'public.audit_log'::regclass
    AND conname = 'audit_log_actor_role_check';

  IF v_current IS NOT DISTINCT FROM v_target THEN
    RAISE NOTICE 'audit_log_actor_role_check already allows department_manager — nothing to do';
    RETURN;
  END IF;

  ALTER TABLE public.audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_role_check;
  ALTER TABLE public.audit_log ADD CONSTRAINT audit_log_actor_role_check
    CHECK (actor_role IN ('super_admin', 'department_manager', 'admin', 'supervisor', 'sa', 'guard', 'system', 'anonymous'));

  SELECT pg_get_constraintdef(oid) INTO v_after
  FROM pg_constraint
  WHERE conrelid = 'public.audit_log'::regclass
    AND conname = 'audit_log_actor_role_check';

  IF v_after IS DISTINCT FROM v_target THEN
    RAISE EXCEPTION 'audit_log_actor_role_check is % after the rewrite, expected %', v_after, v_target;
  END IF;
END $$;
