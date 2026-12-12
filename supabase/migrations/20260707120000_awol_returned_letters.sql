-- AWOL Returned Letters (PR8): follow-up queue + re-mail riders.
-- 1) resolution state machine on awol_notices
-- 2) awol_notice_remails sidecar (one row per re-mail cycle; per-mailing artifacts)
-- 3) notification kind awol.letter_returned (in-app, deployment audience)
-- 4) threshold settings seeds

-- ── 1. Resolution state on awol_notices ─────────────────────────────────────
ALTER TABLE public.awol_notices
  ADD COLUMN IF NOT EXISTS returned_resolution text
    CHECK (returned_resolution IN ('remail_queued','remailed','acknowledged')),
  ADD COLUMN IF NOT EXISTS resolution_note text,
  ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

-- ── 2. Sidecar: one row per re-mail cycle ────────────────────────────────────
CREATE TABLE public.awol_notice_remails (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notice_id           uuid NOT NULL REFERENCES public.awol_notices(id) ON DELETE CASCADE,
  batch_id            uuid REFERENCES public.awol_batches(id),
  pdf_path            text,
  address_snapshot    text,
  registry_receipt_no text,
  requested_by        uuid REFERENCES public.profiles(id),
  requested_at        timestamptz NOT NULL DEFAULT now(),
  remailed_at         date,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- At most one ACTIVE (not-yet-mailed) re-mail per notice; history rows keep remailed_at.
CREATE UNIQUE INDEX awol_notice_remails_one_active
  ON public.awol_notice_remails(notice_id) WHERE remailed_at IS NULL;
CREATE INDEX awol_notice_remails_batch_idx ON public.awol_notice_remails(batch_id);

ALTER TABLE public.awol_notice_remails ENABLE ROW LEVEL SECURITY;

-- Mirrors awol_notices_read (20260605191107): admin/supervisor/accounting read.
CREATE POLICY awol_notice_remails_read ON public.awol_notice_remails FOR SELECT TO authenticated
  USING (public.is_active_user() AND (
    (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','supervisor','accounting']::text[]
  ));

-- Post-2026-10-30 Supabase rule: new tables need explicit GRANTs.
GRANT SELECT ON public.awol_notice_remails TO authenticated;
GRANT ALL    ON public.awol_notice_remails TO service_role;

-- ── 3. Notification kind (PR7 pattern; enabled deliberately NOT overwritten) ─
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'awol.letter_returned',
   'AWOL letter returned to sender',
   'Fires when an AWOL notice letter is marked returned-to-sender. Fix the mailing address and queue a re-mail, or write the letter off, from AWOL Notices → Active → Returned.',
   'Compliance & Discipline', 'medium', true, true,
   ARRAY['in_app']::text[], false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-07-07')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  -- enabled deliberately NOT updated: preserve an owner opt-out on re-apply
  channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory, audience = EXCLUDED.audience,
  route_via_registry = EXCLUDED.route_via_registry;

-- ── 4. Threshold settings ────────────────────────────────────────────────────
INSERT INTO public.app_settings (key, value) VALUES
  ('awol.returned.amber_days', '7'),
  ('awol.returned.red_days',   '14'),
  ('awol.mailed_stale_days',   '30')
ON CONFLICT (key) DO NOTHING;
