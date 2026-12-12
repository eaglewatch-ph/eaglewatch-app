-- Retention for website_leads_trash: purge entries older than N days.
--
-- Without this the trash grows forever, which quietly turns "deleted" into
-- "kept indefinitely" — the opposite of what an admin pressing Delete expects,
-- and it keeps lead PII (names, emails, phone numbers) on file with no end date.
--
-- Mirrors `prune_cron_run_details()`: default in code, overridable through an
-- `app_settings` row, clamped to a sane band so a typo can't wipe the trash
-- instantly or disable retention entirely.
--   app_settings key: 'website_leads.trash_retention_days'  (default 90)

CREATE OR REPLACE FUNCTION public.prune_website_leads_trash()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_days int := 90;
  v_raw  text;
BEGIN
  SELECT value INTO v_raw FROM app_settings WHERE key = 'website_leads.trash_retention_days';
  IF v_raw ~ '^\d+$' THEN
    v_days := v_raw::int;
  END IF;
  -- Floor of 7 days so a restore is always possible for at least a week;
  -- ceiling of 730 so "retention" stays a real limit.
  IF v_days < 7   THEN v_days := 7;   END IF;
  IF v_days > 730 THEN v_days := 730; END IF;

  DELETE FROM public.website_leads_trash
  WHERE deleted_at < now() - (v_days || ' days')::interval;
END;
$function$;

REVOKE ALL ON FUNCTION public.prune_website_leads_trash() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_website_leads_trash() TO service_role;

-- Weekly, Sunday 19:00 UTC = Monday 03:00 PHT — off-peak, and staggered off the
-- two existing retention jobs (Sat 18:00 and Sun 20:00 UTC).
-- Unschedule-then-schedule so re-running the migration is idempotent.
DO $$
BEGIN
  PERFORM cron.unschedule('website-leads-trash-retention')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'website-leads-trash-retention');
END $$;

SELECT cron.schedule(
  'website-leads-trash-retention',
  '0 19 * * 0',
  $$ SELECT public.prune_website_leads_trash() $$
);
