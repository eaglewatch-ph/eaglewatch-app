-- R1/R2: split existing `flagged` rows under the new flagged semantics.
--
-- Under the new model, `flagged` means "applied + routed to discipline" (a
-- deliberate admin action that flips employees.status). Legacy `flagged` rows
-- predate this — they were a mix of (a) auto-flagged duplicates and (b) manual
-- flags, and NEITHER ever flipped employees.status. So:
--
--   R2 — auto-flagged duplicates (duplicate_of IS NOT NULL) → needs_review
--        (their new home: parked, nothing applied, awaiting admin resolution).
--   R1 — all other (manual) flagged rows → pending, with reviewer fields cleared
--        so they re-enter the queue clean and the admin re-decides under the new
--        rules. (applied_to_status was already false on legacy flagged rows — the
--        old flag never applied — so no employees.status reconciliation is needed.)
--
-- NOTE (verified 2026-06-01): there are currently 0 `flagged` rows on the live DB,
-- so this migration is a no-op against current data. It is kept for correctness
-- in case any flagged rows land before it runs, and so a fresh DB rebuild applies
-- the same split.

update public.guard_movement_reports
  set review_status = 'needs_review'
  where review_status = 'flagged' and duplicate_of is not null;

update public.guard_movement_reports
  set review_status = 'pending', reviewer_id = null, reviewed_at = null
  where review_status = 'flagged' and duplicate_of is null;
