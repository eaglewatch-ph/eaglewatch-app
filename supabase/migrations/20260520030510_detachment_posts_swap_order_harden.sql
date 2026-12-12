-- 20260520_030510_detachment_posts_swap_order_harden.sql
-- Task 16 code review C1 + I1: tighten detachment_posts_swap_order RPC.
--
-- C1: SECURITY DEFINER + GRANT EXECUTE TO authenticated leaves the RPC callable
--     by any signed-in user (including guards) directly via the JS client.
--     requireAdmin() in the server action protects the UI path only; the RPC
--     itself must enforce the admin gate. Add an inline auth.uid() + profiles
--     check matching the rest of the codebase (profiles.roles @> {admin}).
--
-- I1: Two admins moving different rows in the same detachment simultaneously
--     both UPDATE-to-display_order = -1, collide on the UNIQUE index, second
--     transaction surfaces a raw PG unique_violation in the UI. Take row locks
--     on both rows up front (ORDER BY id to avoid A↔B / B↔A deadlock) so the
--     two transactions serialize on the locks instead.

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
  -- C1: inline admin check. SECURITY DEFINER bypasses RLS, so the function
  -- must validate the caller itself.
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND roles @> ARRAY['admin']::text[]
  ) THEN
    RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501';
  END IF;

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

  -- I1: serialize concurrent swaps in the same detachment. ORDER BY id ensures
  -- paired calls (A swaps with B vs B swaps with A) take locks in the same
  -- order and don't deadlock.
  PERFORM 1 FROM detachment_posts
   WHERE id IN (p_id, v_neighbor_id) ORDER BY id FOR UPDATE;

  -- Swap atomically: temporarily move current to -1 to dodge UNIQUE collision.
  UPDATE detachment_posts SET display_order = -1 WHERE id = p_id;
  UPDATE detachment_posts SET display_order = v_order WHERE id = v_neighbor_id;
  UPDATE detachment_posts SET display_order = v_neighbor_order WHERE id = p_id;
END;
$$;
