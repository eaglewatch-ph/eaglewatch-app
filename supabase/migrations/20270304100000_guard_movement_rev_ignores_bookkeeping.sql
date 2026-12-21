-- #302: the version of a held movement (rev, #256) no longer moves on background bookkeeping writes.
--
-- BEFORE (20270302100300): trg_zz_guard_movement_reports_rev added 1 to rev on ANY column change. The discipline notice worker (lib/movements/discipline-notice.ts: claim, release with back-off, finish or give-up stamps) and the
-- arrival sweep (lib/deployment-soundoff/sweep.ts: one notified-at stamp per rung) write such stamps on a movement behind a reviewer's back, so a super admin who opened Held and clicked Clear got "changed" although nothing
-- they could see had changed (and a notice that keeps failing refused again and again).
-- NOW: the trigger compares to_jsonb(NEW) and to_jsonb(OLD) with exactly the columns those two writers stamp taken out, and bumps rev only when something else changed. A stamp-only write leaves rev alone (and therefore keeps rev
-- out of guard_movement_audit.changed_fields, which snapshot_guard_movement computes from the same row diff; the stamp columns themselves are still audited). A write that changes a stamp AND any other column still bumps.
-- Excluded columns (all written only by the two workers above; nothing a reviewer reads on the Held screen):
--   discipline notice outbox: discipline_notice_sent_at, discipline_notice_claim, discipline_notice_claimed_at, discipline_notice_attempts, discipline_notice_next_attempt_at
--   arrival sweep stamps:     arrival_overdue_notified_at, arrival_escalation_supervisor_at, arrival_escalated_notified_at, arrival_reminder_sent_at
-- rev itself needs no entry (it was just put back to OLD.rev). updated_at is NOT excluded: the writers above never touch it, and a write that does is an edit (the "Edited" badge reads it).
-- The function is restated from its live body (md5 checked against the 20270302100300 text before this file was written); SECURITY INVOKER, search_path pinned to empty, grants and the trigger are unchanged (CREATE OR REPLACE keeps them).
-- BACKOUT: restate the 20270302100300 body of public.guard_movement_reports_bump_rev().
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.guard_movement_reports_bump_rev()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.rev := 1;
    RETURN NEW;
  END IF;
  NEW.rev := OLD.rev;   -- a client can never set or lower the version
  -- #302: the worker bookkeeping stamps (see the migration header) are not a change a reviewer could have missed
  IF pg_catalog.to_jsonb(NEW) - ARRAY[
       'discipline_notice_sent_at', 'discipline_notice_claim', 'discipline_notice_claimed_at', 'discipline_notice_attempts', 'discipline_notice_next_attempt_at',
       'arrival_overdue_notified_at', 'arrival_escalation_supervisor_at', 'arrival_escalated_notified_at', 'arrival_reminder_sent_at'
     ]::pg_catalog.text[]
     IS DISTINCT FROM
     pg_catalog.to_jsonb(OLD) - ARRAY[
       'discipline_notice_sent_at', 'discipline_notice_claim', 'discipline_notice_claimed_at', 'discipline_notice_attempts', 'discipline_notice_next_attempt_at',
       'arrival_overdue_notified_at', 'arrival_escalation_supervisor_at', 'arrival_escalated_notified_at', 'arrival_reminder_sent_at'
     ]::pg_catalog.text[] THEN
    NEW.rev := OLD.rev + 1;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION public.guard_movement_reports_bump_rev() IS 'BEFORE INSERT OR UPDATE trigger function of guard_movement_reports (#256): keeps rev, the row version the held-movement clear compares. Bumps on any change except the discipline notice outbox and arrival sweep stamp columns (#302). SECURITY INVOKER; trigger-only.';

-- R1-S1: the two comments of 20270302100300 that promised "every change" move with the function.
COMMENT ON COLUMN public.guard_movement_reports.rev IS 'Row version (#256): 1 on insert, +1 on every update that changes the row except one that only writes the discipline notice outbox or arrival sweep bookkeeping stamps (#302); set only by trg_zz_guard_movement_reports_rev (a client value is discarded). The held-movement clear compares it. Not a timestamp: updated_at keeps its own meaning (the Edited badge).';
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller), only if the movement is still at the version reviewed (p_expected_rev = guard_movement_reports.rev, which every change to the row moves except the background notice and arrival bookkeeping stamps, #302; compared under a row lock). {"status":"cleared"}, "not_listed" (never listed, or already cleared) or "changed" (the movement changed since, or is gone: nothing cleared). A clear writes its guard_movement.held_clear audit_log row in the same transaction (#252), with the caller-reported request hints (p_audit: ip, user_agent) under metadata.client_hints; any other answer writes none. #2900 PR 1, version check #244, rev #256.';
