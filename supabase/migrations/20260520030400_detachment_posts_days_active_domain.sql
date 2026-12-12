-- 20260520_030400_detachment_posts_days_active_domain.sql
-- Lock days_active values to the 7-lowercase-weekday enum that phtDow() emits
-- and that the spec defines. Without this CHECK, a typo like 'Monday' or 'mon'
-- silently never matches in the roster-builder array-overlap check, surfacing
-- as "post never appears on DAR" with no clear cause.
-- Uses <@ (subset) so ARRAY[] still passes — preserves the spec's
-- "empty days_active = post paused" semantic.

ALTER TABLE public.detachment_posts
  ADD CONSTRAINT detachment_posts_days_active_domain_chk
  CHECK (days_active <@ ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']::text[]);
