-- 20260520_020400_dar_handover_notes.sql
-- One row per (detachment, work_date, shift). Free-text notes
-- from outgoing supervisor to incoming.

CREATE TABLE public.dar_handover_notes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  work_date     date NOT NULL,
  shift         text NOT NULL CHECK (shift IN ('DS','NS')),
  notes         text NOT NULL,
  supervisor_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, work_date, shift)
);

CREATE INDEX dar_handover_notes_lookup_idx
  ON public.dar_handover_notes (detachment_id, work_date);

ALTER TABLE public.dar_handover_notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY dar_handover_notes_select_auth
  ON public.dar_handover_notes FOR SELECT TO authenticated USING (true);

CREATE POLICY dar_handover_notes_write_admin
  ON public.dar_handover_notes FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.dar_handover_notes TO authenticated;
