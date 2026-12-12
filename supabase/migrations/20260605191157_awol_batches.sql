CREATE TABLE public.awol_batches (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  week_of             date NOT NULL,            -- the Monday (PHT)
  status              text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft','approved','printed','cancelled')),
  postage_count       int  NOT NULL DEFAULT 0,
  postage_total       numeric NOT NULL DEFAULT 0,
  transmittal_pdf_path text,
  created_by          uuid REFERENCES public.profiles(id),
  approved_by         uuid REFERENCES public.profiles(id),
  approved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.awol_notices
  ADD CONSTRAINT awol_notices_batch_fk
  FOREIGN KEY (awol_batch_id) REFERENCES public.awol_batches(id);

ALTER TABLE public.awol_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY awol_batches_read ON public.awol_batches FOR SELECT TO authenticated
  USING (public.is_active_user() AND (
    (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','supervisor','accounting']::text[]
  ));
GRANT SELECT ON public.awol_batches TO authenticated;
GRANT ALL    ON public.awol_batches TO service_role;
