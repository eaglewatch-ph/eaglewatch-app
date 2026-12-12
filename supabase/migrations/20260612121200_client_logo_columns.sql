-- supabase/migrations/20260612121200_client_logo_columns.sql
-- Map Program Track C (spec §6): client logo pipeline + partner_since.
-- logo_public = owner consent gate for PUBLIC-facing surfaces (showcase
-- public mode, future website). In-app surfaces show the logo regardless.

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS logo_url text,
  ADD COLUMN IF NOT EXISTS logo_public boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS partner_since date;

COMMENT ON COLUMN public.clients.logo_url IS
  'Public URL of the client brand logo in the client-logos bucket. NULL = monogram fallback.';
COMMENT ON COLUMN public.clients.logo_public IS
  'Consent to show this client''s logo on public-facing pages. Default false.';
COMMENT ON COLUMN public.clients.partner_since IS
  'When the client relationship started. Defaulted from earliest detachment start_date; admin-overridable.';

-- Spec §5 B3: partner_since derives its default from the earliest of the
-- client's detachment start_date values (overridable). Measured 2026-06-12:
-- 0/632 detachments have start_date, so this currently backfills nothing —
-- it exists so a re-run after the owner's date-backfill chore picks them up,
-- and documents the derivation rule.
UPDATE public.clients c
SET partner_since = sub.min_start
FROM (
  SELECT client_id, MIN(start_date) AS min_start
  FROM public.detachments
  WHERE start_date IS NOT NULL AND client_id IS NOT NULL
  GROUP BY client_id
) sub
WHERE c.id = sub.client_id AND c.partner_since IS NULL;
