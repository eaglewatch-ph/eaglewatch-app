-- Admins can delete guard_movement_reports rows. Without this policy
-- RLS silently denies deletes (the existing policies only cover SELECT,
-- INSERT, and admin UPDATE), so the Delete button in the queue / records
-- table runs without error but removes 0 rows.

CREATE POLICY "gmv: admin delete"
  ON guard_movement_reports
  FOR DELETE
  USING (
    (SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'::text]
  );
