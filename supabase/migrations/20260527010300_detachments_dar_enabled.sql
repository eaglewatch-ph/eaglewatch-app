-- supabase/migrations/20260527_010300_detachments_dar_enabled.sql
-- DAR rollout control. Default OFF for all detachments; admin toggles on per detachment.

ALTER TABLE public.detachments
  ADD COLUMN is_dar_enabled         boolean NOT NULL DEFAULT false,
  ADD COLUMN dar_enabled_at         timestamptz,
  ADD COLUMN dar_enabled_by_user_id uuid REFERENCES auth.users(id);

CREATE INDEX idx_detachments_dar_enabled
  ON public.detachments(is_dar_enabled) WHERE is_dar_enabled = true;

COMMENT ON COLUMN public.detachments.is_dar_enabled IS
  'When true, this detachment is enrolled in DAR filing. Compliance metrics filter to enrolled.';
