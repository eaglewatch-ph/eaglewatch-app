-- One history row per address decision: a submission's `doc201_renewal.address_decision` audit event can be written only once.
--
-- WHY. finishAddress (app/dashboard/admin/deployment/expiring-files/renewals/address-shared.ts) logs this event after the address decision
-- committed. When the decision RPC's response is lost it re-reads the stamp and, before logging, checks audit_log for an existing row of the
-- event: a check-then-insert. Two near-simultaneous calls (the same reviewer, two tabs, the same decision, one response lost) can both pass
-- the check and both insert: two history rows for one decision. A decision is final per submission (the decision columns of
-- doc201_renewal_address / doc201_renewal_address_approval are never reset), so one row per submission is the true count. This partial unique
-- index makes the database refuse the second row (23505); logAuditEvent swallows the refusal, so the caller sees no change.
--
-- SCOPE. Only rows of this one action are constrained (the WHERE clause); every other audit_log row is untouched. resource_id is the
-- submission id. The build takes a SHARE lock on audit_log (writes wait, reads do not), so the lock wait is capped at 5 s.
-- lock_timeout is set INSIDE one DO block (transaction-scoped; a top-level SET LOCAL is a no-op when the file is applied statement by
-- statement). If the lock wait times out nothing applied: re-apply in a quiet minute (the statement is idempotent).
-- Production holds no duplicate rows of this action today, so the build cannot fail on existing data.
-- ROLLBACK: DROP INDEX public.audit_log_one_address_decision_uq (the app then relies on its pre-check alone).
DO $idx$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE UNIQUE INDEX IF NOT EXISTS audit_log_one_address_decision_uq
    ON public.audit_log (resource_id)
    WHERE action = 'doc201_renewal.address_decision';
END
$idx$;
