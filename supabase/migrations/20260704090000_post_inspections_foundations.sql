-- Post Inspections PR1 — foundations & settings schema.
-- Five settings tables on top of the DAR Post Pool (detachment_posts).
-- DAR remains the schedule: no schedule tables here (spec 2026-07-03).

-- ── inspection_configs ──────────────────────────────────────────────
CREATE TABLE public.inspection_configs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL UNIQUE REFERENCES public.detachments(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  target_pct    integer NOT NULL DEFAULT 90 CHECK (target_pct BETWEEN 1 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ── inspection_quadrants ────────────────────────────────────────────
CREATE TABLE public.inspection_quadrants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(trim(name)) > 0),
  sort_order    integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, name)
);
CREATE INDEX inspection_quadrants_detachment_idx
  ON public.inspection_quadrants (detachment_id, sort_order);

-- ── inspection_quadrant_posts (membership; a post belongs to ≤1 quadrant) ──
CREATE TABLE public.inspection_quadrant_posts (
  quadrant_id uuid NOT NULL REFERENCES public.inspection_quadrants(id) ON DELETE CASCADE,
  post_id     uuid NOT NULL UNIQUE REFERENCES public.detachment_posts(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quadrant_id, post_id)
);
CREATE INDEX inspection_quadrant_posts_quadrant_idx
  ON public.inspection_quadrant_posts (quadrant_id);

-- ── inspection_assignments ──────────────────────────────────────────
CREATE TABLE public.inspection_assignments (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id             uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  supervisory_post_id       uuid NOT NULL REFERENCES public.detachment_posts(id) ON DELETE CASCADE,
  shift                     text NOT NULL CHECK (shift IN ('DS','NS')),
  covers_all                boolean NOT NULL DEFAULT false,
  quadrant_ids              uuid[] NOT NULL DEFAULT '{}',
  rounds_per_shift          integer NOT NULL DEFAULT 1 CHECK (rounds_per_shift BETWEEN 1 AND 24),
  required_checks_per_shift integer NOT NULL DEFAULT 0 CHECK (required_checks_per_shift BETWEEN 0 AND 500),
  is_active                 boolean NOT NULL DEFAULT true,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, supervisory_post_id, shift)
);
CREATE INDEX inspection_assignments_detachment_idx
  ON public.inspection_assignments (detachment_id, shift) WHERE is_active;

-- ── inspection_round_windows ────────────────────────────────────────
-- NS windows may cross midnight (e.g. 22:00–02:00) — no end>start CHECK.
CREATE TABLE public.inspection_round_windows (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  shift         text NOT NULL CHECK (shift IN ('DS','NS')),
  round_no      integer NOT NULL CHECK (round_no BETWEEN 1 AND 24),
  start_time    time NOT NULL,
  end_time      time NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, shift, round_no)
);
CREATE INDEX inspection_round_windows_detachment_idx
  ON public.inspection_round_windows (detachment_id, shift, round_no);

-- ── RLS ─────────────────────────────────────────────────────────────
-- Read: admins, or supervisors of the row's detachment (they read settings
-- when filing, PR3). Write: admins only (settings are admin-configured;
-- classification read-only narrowing happens app-side via requireSectionEdit).

ALTER TABLE public.inspection_configs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_quadrants      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_quadrant_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_assignments    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_round_windows  ENABLE ROW LEVEL SECURITY;

-- Shared supervisor-scope predicate, per dar_rls_supervisor_scope precedent:
--   EXISTS (detachment_supervisors ds JOIN employees e …)
-- repeated inline per policy (policies can't share SQL fragments).

CREATE POLICY inspection_configs_select ON public.inspection_configs
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_configs.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_configs_write ON public.inspection_configs
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

CREATE POLICY inspection_quadrants_select ON public.inspection_quadrants
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_quadrants.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_quadrants_write ON public.inspection_quadrants
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- quadrant_posts scopes through its parent quadrant.
CREATE POLICY inspection_quadrant_posts_select ON public.inspection_quadrant_posts
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.inspection_quadrants q
        JOIN public.detachment_supervisors ds ON ds.detachment_id = q.detachment_id
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE q.id = inspection_quadrant_posts.quadrant_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_quadrant_posts_write ON public.inspection_quadrant_posts
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

CREATE POLICY inspection_assignments_select ON public.inspection_assignments
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_assignments.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_assignments_write ON public.inspection_assignments
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

CREATE POLICY inspection_round_windows_select ON public.inspection_round_windows
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_round_windows.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_round_windows_write ON public.inspection_round_windows
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- ── Grants (Supabase no longer auto-exposes new public tables) ──────
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_configs        TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_quadrants      TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_quadrant_posts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_assignments    TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_round_windows  TO authenticated;
GRANT ALL ON public.inspection_configs        TO service_role;
GRANT ALL ON public.inspection_quadrants      TO service_role;
GRANT ALL ON public.inspection_quadrant_posts TO service_role;
GRANT ALL ON public.inspection_assignments    TO service_role;
GRANT ALL ON public.inspection_round_windows  TO service_role;

-- ── updated_at touch triggers (one-function-per-table convention) ───
CREATE OR REPLACE FUNCTION public.inspection_configs_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_configs_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_configs_touch_trg BEFORE UPDATE ON public.inspection_configs
  FOR EACH ROW EXECUTE FUNCTION public.inspection_configs_touch_updated_at();

CREATE OR REPLACE FUNCTION public.inspection_quadrants_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_quadrants_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_quadrants_touch_trg BEFORE UPDATE ON public.inspection_quadrants
  FOR EACH ROW EXECUTE FUNCTION public.inspection_quadrants_touch_updated_at();

CREATE OR REPLACE FUNCTION public.inspection_assignments_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_assignments_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_assignments_touch_trg BEFORE UPDATE ON public.inspection_assignments
  FOR EACH ROW EXECUTE FUNCTION public.inspection_assignments_touch_updated_at();

CREATE OR REPLACE FUNCTION public.inspection_round_windows_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_round_windows_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_round_windows_touch_trg BEFORE UPDATE ON public.inspection_round_windows
  FOR EACH ROW EXECUTE FUNCTION public.inspection_round_windows_touch_updated_at();
