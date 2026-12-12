-- Client scope for UIRs.
--
-- Every UIR surface reached from a client tab bar (McDonald's, Planet Sports)
-- has to answer "which client does this UIR belong to?". Until now that meant
-- passing the client's whole store + detachment id set into the query: 141
-- stores + 225 detachments for McDonald's, ~13KB of UUIDs once URL-encoded,
-- which is exactly the shape Vercel truncates and PostgREST then answers on a
-- partial list with no error (see CLAUDE.md, "No 100+ UUIDs in .in() / .or()").
--
-- A denormalised `client_id` on the row makes it a single indexed equality.
-- It is derived, never authored: the trigger recomputes it from the row's own
-- store/detachment anchor on every insert and on any change to either anchor
-- (which is how the UIR reassign action moves a report between detachments).
--
-- Anchor precedence matches every reader in the app: store first, detachment
-- second. Today all 8,666 live UIRs are detachment-anchored (store_id is NULL
-- on every row), but the readers all match on either, so the derivation does too.

ALTER TABLE public.guard_uirs
  ADD COLUMN IF NOT EXISTS client_id uuid REFERENCES public.clients(id);

COMMENT ON COLUMN public.guard_uirs.client_id IS
  'Derived from store_id/detachment_id by trg_guard_uirs_client_id. Do not write directly.';

CREATE OR REPLACE FUNCTION public.guard_uirs_set_client_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public'
AS $$
BEGIN
  NEW.client_id := COALESCE(
    (SELECT s.client_id FROM public.stores      s WHERE s.id = NEW.store_id),
    (SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id)
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_uirs_client_id ON public.guard_uirs;
CREATE TRIGGER trg_guard_uirs_client_id
  BEFORE INSERT OR UPDATE OF store_id, detachment_id ON public.guard_uirs
  FOR EACH ROW EXECUTE FUNCTION public.guard_uirs_set_client_id();

-- Backfill. Generic (no hardcoded ids, no row-count assertion), so a
-- from-zero migration replay in CI simply updates nothing.
UPDATE public.guard_uirs u
SET client_id = COALESCE(
      (SELECT s.client_id FROM public.stores      s WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
    )
WHERE u.client_id IS DISTINCT FROM COALESCE(
      (SELECT s.client_id FROM public.stores      s WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
    );

CREATE INDEX IF NOT EXISTS idx_guard_uirs_client_id
  ON public.guard_uirs (client_id)
  WHERE deleted_at IS NULL;

-- The UIR-compliance dashboard reads this view straight from PostgREST and
-- needs the same single-equality client filter. Rebuilt from the LIVE
-- definition (pg_get_viewdef) with `client_id` appended, so nothing else about
-- the view changes.
--
-- WITH (security_invoker = true) is NOT optional: CREATE OR REPLACE VIEW RESETS
-- every reloption the new statement does not restate, so omitting it silently
-- reverts the view to DEFINER semantics and any authenticated caller reads the
-- whole table (advisor lint 0010). This exact regression already hit this view
-- once, via the June soft-delete work, and was repaired by
-- 20260807130000_security_invoker_views_revalidated.sql;
-- scripts/check-view-invoker.mjs guards the class. Grants are restated below
-- for the same reason.
CREATE OR REPLACE VIEW public.v_uir_shortfall_daily
WITH (security_invoker = true) AS
 WITH starts AS (
         SELECT gs.guard_id,
            gs.store_id,
            gs.detachment_id,
            gs.shift,
            (gs.submitted_at AT TIME ZONE 'Asia/Manila'::text)::date AS report_date
           FROM guard_soundoffs gs
          WHERE gs.type = 'start'::text
        ), uir_counts AS (
         SELECT u.guard_id,
            (u.incident_date AT TIME ZONE 'Asia/Manila'::text)::date AS report_date,
            count(*)::integer AS uir_count
           FROM guard_uirs u
          WHERE u.deleted_at IS NULL
          GROUP BY u.guard_id, ((u.incident_date AT TIME ZONE 'Asia/Manila'::text)::date)
        )
 SELECT DISTINCT s.guard_id,
    e.full_name,
    e.guard_code,
    s.detachment_id,
    d.name AS detachment_name,
    s.store_id,
    st.name AS store_name,
    s.report_date,
    COALESCE(uc.uir_count, 0) AS uir_count,
    s.shift,
    COALESCE(st.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id;

-- Restate the access posture this view has carried since 20260601130000 /
-- 20260807130000, so a from-zero replay lands on it too.
REVOKE ALL ON public.v_uir_shortfall_daily FROM anon;
GRANT SELECT ON public.v_uir_shortfall_daily TO authenticated, service_role;
