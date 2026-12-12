-- Phase 0 follow-up: enforce a positive lower bound on dar_submit_deadline_minutes.
-- Without this, direct POSTs to the action can bypass the HTML min="1" attribute.
ALTER TABLE detachments
  ADD CONSTRAINT detachments_dar_submit_deadline_minutes_positive_check
  CHECK (dar_submit_deadline_minutes > 0);
