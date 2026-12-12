-- ================================================================
-- Auto-sync sa_store_assignments from detachment_supervisors + stores
--
-- detachment_supervisors is the canonical SA-assignment table; the
-- legacy sa_store_assignments table is still read by 5 surfaces (UIR
-- approval page, UIR compliance, approved UIR, lib/auth scope,
-- dmc-add-guard). Until then, drift between the two tables made
-- newly-added SAs invisible ([name removed] + [name removed]
-- before the 2026-05-13 backfill).
--
-- These triggers keep sa_store_assignments in lockstep with the
-- canonical state. Adding/removing an SA on detachment_supervisors,
-- or rewiring stores.detachment_id, propagates automatically.
--
-- Deletes of employees or stores are covered by the existing
-- ON DELETE CASCADE FKs on sa_store_assignments; the triggers below
-- only cover INSERT and UPDATE.
-- ================================================================

CREATE OR REPLACE FUNCTION public.sync_sa_store_assignments_on_supervisor_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (TG_OP = 'INSERT') THEN
    IF NEW.position = 'Security Assistant' THEN
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT NEW.employee_id, s.id
      FROM public.stores s
      WHERE s.detachment_id = NEW.detachment_id
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    RETURN NEW;

  ELSIF (TG_OP = 'UPDATE') THEN
    -- Was SA, no longer SA → remove their rows for this detachment.
    IF OLD.position = 'Security Assistant'
       AND NEW.position IS DISTINCT FROM 'Security Assistant' THEN
      DELETE FROM public.sa_store_assignments
      WHERE sa_id = OLD.employee_id
        AND store_id IN (SELECT id FROM public.stores WHERE detachment_id = OLD.detachment_id);
    END IF;
    -- Became SA → add rows.
    IF (OLD.position IS DISTINCT FROM 'Security Assistant')
       AND NEW.position = 'Security Assistant' THEN
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT NEW.employee_id, s.id
      FROM public.stores s
      WHERE s.detachment_id = NEW.detachment_id
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    -- Employee swap on an SA row → remove old, add new.
    IF NEW.position = 'Security Assistant'
       AND OLD.position = 'Security Assistant'
       AND OLD.employee_id IS DISTINCT FROM NEW.employee_id THEN
      DELETE FROM public.sa_store_assignments
      WHERE sa_id = OLD.employee_id
        AND store_id IN (SELECT id FROM public.stores WHERE detachment_id = OLD.detachment_id);
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT NEW.employee_id, s.id
      FROM public.stores s
      WHERE s.detachment_id = NEW.detachment_id
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    -- Detachment swap on an SA row → remove from old detachment's stores,
    -- add to new detachment's stores.
    IF NEW.position = 'Security Assistant'
       AND OLD.position = 'Security Assistant'
       AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN
      DELETE FROM public.sa_store_assignments
      WHERE sa_id = NEW.employee_id
        AND store_id IN (SELECT id FROM public.stores WHERE detachment_id = OLD.detachment_id);
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT NEW.employee_id, s.id
      FROM public.stores s
      WHERE s.detachment_id = NEW.detachment_id
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    RETURN NEW;

  ELSIF (TG_OP = 'DELETE') THEN
    IF OLD.position = 'Security Assistant' THEN
      DELETE FROM public.sa_store_assignments
      WHERE sa_id = OLD.employee_id
        AND store_id IN (SELECT id FROM public.stores WHERE detachment_id = OLD.detachment_id);
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_sa_store_assignments_supervisor ON public.detachment_supervisors;
CREATE TRIGGER trg_sync_sa_store_assignments_supervisor
  AFTER INSERT OR UPDATE OR DELETE ON public.detachment_supervisors
  FOR EACH ROW EXECUTE FUNCTION public.sync_sa_store_assignments_on_supervisor_change();

-- ----------------------------------------------------------------
-- Stores: when a new store lands or a store moves to a different
-- detachment, mirror the affected SA mappings.
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_sa_store_assignments_on_store_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF (TG_OP = 'INSERT') THEN
    IF NEW.detachment_id IS NOT NULL THEN
      INSERT INTO public.sa_store_assignments (sa_id, store_id)
      SELECT ds.employee_id, NEW.id
      FROM public.detachment_supervisors ds
      WHERE ds.detachment_id = NEW.detachment_id
        AND ds.position = 'Security Assistant'
      ON CONFLICT (sa_id, store_id) DO NOTHING;
    END IF;
    RETURN NEW;

  ELSIF (TG_OP = 'UPDATE') THEN
    IF OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN
      -- Remove SAs of the OLD detachment.
      IF OLD.detachment_id IS NOT NULL THEN
        DELETE FROM public.sa_store_assignments
        WHERE store_id = NEW.id
          AND sa_id IN (
            SELECT employee_id FROM public.detachment_supervisors
            WHERE detachment_id = OLD.detachment_id AND position = 'Security Assistant'
          );
      END IF;
      -- Add SAs of the NEW detachment.
      IF NEW.detachment_id IS NOT NULL THEN
        INSERT INTO public.sa_store_assignments (sa_id, store_id)
        SELECT ds.employee_id, NEW.id
        FROM public.detachment_supervisors ds
        WHERE ds.detachment_id = NEW.detachment_id
          AND ds.position = 'Security Assistant'
        ON CONFLICT (sa_id, store_id) DO NOTHING;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_sa_store_assignments_store ON public.stores;
CREATE TRIGGER trg_sync_sa_store_assignments_store
  AFTER INSERT OR UPDATE OF detachment_id ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.sync_sa_store_assignments_on_store_change();
