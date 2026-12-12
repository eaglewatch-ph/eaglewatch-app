-- Phase 2b: per-notification routing switch for the dispatcher rewire.
-- route_via_registry=false (default) => dispatcher keeps legacy recipients.
-- Pre-activate ONLY the two coverage-identical kinds; clean vote_needed.

ALTER TABLE public.notification_registry
  ADD COLUMN IF NOT EXISTS route_via_registry boolean NOT NULL DEFAULT false;

-- Pre-activate the two kinds whose registry audience resolves to the SAME
-- people they reach today (request_approved / request_flagged -> filing
-- supervisor + subject guard). A live proof of the path, zero observable change.
UPDATE public.notification_registry
   SET route_via_registry = true,
       updated_at = now()
 WHERE source = 'personal'
   AND key IN ('request_approved', 'request_flagged');

-- vote_needed: drop detachment_supervisor (Track C, no vote affordance yet);
-- keep coguards-only = today's behavior.
UPDATE public.notification_registry
   SET audience = '[{"t":"coguards"}]'::jsonb,
       updated_at = now()
 WHERE source = 'personal'
   AND key = 'vote_needed';
