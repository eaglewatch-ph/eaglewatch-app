-- 20260520_030500_detachment_posts_swap_order_rpc.sql
-- Atomic swap of a detachment_post's display_order with its neighbor.
-- Used by moveDetachmentPost server action.

CREATE OR REPLACE FUNCTION public.detachment_posts_swap_order(
  p_id uuid,
  p_direction text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_det_id uuid;
  v_order int;
  v_neighbor_id uuid;
  v_neighbor_order int;
BEGIN
  SELECT detachment_id, display_order INTO v_det_id, v_order
  FROM detachment_posts WHERE id = p_id;
  IF v_det_id IS NULL THEN RAISE EXCEPTION 'Post not found'; END IF;

  IF p_direction = 'up' THEN
    SELECT id, display_order INTO v_neighbor_id, v_neighbor_order
    FROM detachment_posts
    WHERE detachment_id = v_det_id AND is_active = true AND display_order < v_order
    ORDER BY display_order DESC LIMIT 1;
  ELSE
    SELECT id, display_order INTO v_neighbor_id, v_neighbor_order
    FROM detachment_posts
    WHERE detachment_id = v_det_id AND is_active = true AND display_order > v_order
    ORDER BY display_order ASC LIMIT 1;
  END IF;

  IF v_neighbor_id IS NULL THEN
    RETURN;  -- already at boundary; no-op
  END IF;

  -- Swap atomically: temporarily move current to -1 to dodge UNIQUE collision.
  UPDATE detachment_posts SET display_order = -1 WHERE id = p_id;
  UPDATE detachment_posts SET display_order = v_order WHERE id = v_neighbor_id;
  UPDATE detachment_posts SET display_order = v_neighbor_order WHERE id = p_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.detachment_posts_swap_order(uuid, text) TO authenticated;
