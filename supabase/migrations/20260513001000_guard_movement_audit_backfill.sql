-- One-time backfill: synthesize a `create` audit row for every existing
-- guard_movement_reports row so historical records show up in the
-- timeline. Subsequent edits are captured live by the trigger added in
-- 20260513000000_guard_movement_audit.sql.
--
-- We don't try to reconstruct intermediate edits or the acknowledge
-- transition — we don't have the pre-acknowledge snapshot, so the new
-- timeline will show "created" for old records and full diffs from
-- this migration forward. That's deliberately honest.

INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, changed_at, new_row)
SELECT r.id, 'insert', r.submitted_by, r.created_at, to_jsonb(r)
FROM public.guard_movement_reports r
WHERE NOT EXISTS (
  SELECT 1 FROM public.guard_movement_audit a WHERE a.movement_id = r.id
);
