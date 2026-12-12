-- 20260520_030010_detachment_posts_display_order_unique.sql
-- Today, display_order defaults to 0 so multiple posts can share order at
-- the same detachment. The moveDetachmentPost atomic-swap action requires
-- uniqueness per detachment. Renumber with row_number() * 10 (leaves gaps
-- for future inserts), then add the UNIQUE constraint.

WITH renumbered AS (
  SELECT id,
    row_number() OVER (PARTITION BY detachment_id ORDER BY display_order, created_at) * 10 AS new_order
  FROM detachment_posts
)
UPDATE detachment_posts dp
  SET display_order = renumbered.new_order
  FROM renumbered
  WHERE dp.id = renumbered.id;

ALTER TABLE detachment_posts
  ADD CONSTRAINT detachment_posts_display_order_unique
  UNIQUE (detachment_id, display_order);
