-- 20260708120100_detachment_areas_sync_trigger.sql
-- Two-way sync between detachment_posts.area_id and inspection_quadrant_posts.
-- SECURITY DEFINER (owned by the migration role) so mirror writes bypass RLS.

-- A) detachment_posts.area_id -> inspection_quadrant_posts
CREATE OR REPLACE FUNCTION public.sync_area_id_to_quadrant_posts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.area_id IS NULL THEN
    DELETE FROM public.inspection_quadrant_posts WHERE post_id = NEW.id;
  ELSE
    INSERT INTO public.inspection_quadrant_posts (quadrant_id, post_id)
    VALUES (NEW.area_id, NEW.id)
    ON CONFLICT (post_id) DO UPDATE
      SET quadrant_id = EXCLUDED.quadrant_id
      WHERE public.inspection_quadrant_posts.quadrant_id IS DISTINCT FROM EXCLUDED.quadrant_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_area_id_to_qp_upd ON public.detachment_posts;
CREATE TRIGGER trg_sync_area_id_to_qp_upd
AFTER UPDATE OF area_id ON public.detachment_posts
FOR EACH ROW
WHEN (OLD.area_id IS DISTINCT FROM NEW.area_id)
EXECUTE FUNCTION public.sync_area_id_to_quadrant_posts();

DROP TRIGGER IF EXISTS trg_sync_area_id_to_qp_ins ON public.detachment_posts;
CREATE TRIGGER trg_sync_area_id_to_qp_ins
AFTER INSERT ON public.detachment_posts
FOR EACH ROW
WHEN (NEW.area_id IS NOT NULL)
EXECUTE FUNCTION public.sync_area_id_to_quadrant_posts();

-- B) inspection_quadrant_posts -> detachment_posts.area_id
CREATE OR REPLACE FUNCTION public.sync_quadrant_posts_to_area_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.detachment_posts
       SET area_id = NULL
     WHERE id = OLD.post_id AND area_id IS DISTINCT FROM NULL;
    RETURN OLD;
  ELSE
    UPDATE public.detachment_posts
       SET area_id = NEW.quadrant_id
     WHERE id = NEW.post_id AND area_id IS DISTINCT FROM NEW.quadrant_id;
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_qp_to_area_id ON public.inspection_quadrant_posts;
CREATE TRIGGER trg_sync_qp_to_area_id
AFTER INSERT OR UPDATE OR DELETE ON public.inspection_quadrant_posts
FOR EACH ROW
EXECUTE FUNCTION public.sync_quadrant_posts_to_area_id();

REVOKE ALL ON FUNCTION public.sync_area_id_to_quadrant_posts() FROM public, anon;
REVOKE ALL ON FUNCTION public.sync_quadrant_posts_to_area_id() FROM public, anon;
