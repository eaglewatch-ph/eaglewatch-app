-- pipeline: apply-after-deploy
-- Two monthly cron jobs now default to a 774 h stale window, but a saved stale_hours row beats the default, and the Cron Health form saves
-- every job's value on each Save, so an earlier Save left the old 30 h default in force. Delete only those two keys, and only a plain number
-- up to 400 (the old upper limit): anything that low is below the 744 h gap between monthly runs, so it was never a workable choice.
-- Higher values stay. After the deploy, because the old code can write 30 back until then.

-- replay-ok: deletes at most the two named settings rows; zero rows (the normal case, and a re-run) is a no-op.
-- The CASE keeps the numeric cast away from non-numeric text: Postgres does not promise the order AND is evaluated in.
DELETE FROM public.app_settings
 WHERE key IN ('cron.health.experience-drain-recalibrate.stale_hours', 'cron.health.experience-milestone-nudge.stale_hours')
   AND CASE WHEN value ~ '^[0-9]+(\.[0-9]+)?$' THEN value::numeric <= 400 ELSE false END;
