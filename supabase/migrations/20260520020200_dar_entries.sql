-- 20260520_020200_dar_entries.sql
-- One row per (detachment, work_date, post, shift). Submit triggers
-- upsert into dtr_entries via 20260520_021000_upsert_dtr_from_dar.sql.

CREATE TABLE public.dar_entries (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id            uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  post_id                  uuid NOT NULL REFERENCES public.detachment_posts(id) ON DELETE RESTRICT,
  work_date                date NOT NULL,
  shift                    text NOT NULL CHECK (shift IN ('DS','NS')),
  guard_id                 uuid REFERENCES public.employees(id) ON DELETE RESTRICT,
  time_in                  timestamptz,
  time_out                 timestamptz,
  status_code              text NOT NULL REFERENCES public.dar_status_codes(code),
  signed_by_supervisor_id  uuid REFERENCES public.employees(id),
  signed_at                timestamptz,
  unmanned_reason          text,
  photo_urls               text[] NOT NULL DEFAULT '{}',
  notes                    text,
  draft_or_submitted       text NOT NULL DEFAULT 'draft'
                             CHECK (draft_or_submitted IN ('draft','submitted','amended')),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, work_date, post_id, shift)
);

CREATE INDEX dar_entries_detachment_date_idx
  ON public.dar_entries (detachment_id, work_date DESC);
CREATE INDEX dar_entries_guard_date_idx
  ON public.dar_entries (guard_id, work_date DESC)
  WHERE guard_id IS NOT NULL;
CREATE INDEX dar_entries_unmanned_idx
  ON public.dar_entries (detachment_id, work_date)
  WHERE guard_id IS NULL AND draft_or_submitted IN ('submitted','amended');

-- Optimistic-lock helper trigger: bump updated_at on UPDATE.
CREATE OR REPLACE FUNCTION public.dar_entries_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER dar_entries_touch_updated_at_trg
  BEFORE UPDATE ON public.dar_entries
  FOR EACH ROW EXECUTE FUNCTION public.dar_entries_touch_updated_at();

ALTER TABLE public.dar_entries ENABLE ROW LEVEL SECURITY;

-- Read: authenticated; tightened in Group 10 when scope helpers are wired.
CREATE POLICY dar_entries_select_authenticated
  ON public.dar_entries FOR SELECT TO authenticated USING (true);

-- Insert/Update/Delete: admin (supervisor-scope tightening lands in Group 10).
CREATE POLICY dar_entries_write_admin
  ON public.dar_entries FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.dar_entries TO authenticated;
