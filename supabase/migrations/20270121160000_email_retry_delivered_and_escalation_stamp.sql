-- Two additive pieces for the notification reliability work (#3172, #3173). Applied verbatim after merge; nothing here drops or rewrites anything.
--
-- 1) public.email_retry_queue.delivered_at (#3172). A keyed notice (idempotencyBase) whose rendered content drifts between attempts gets a different
--    provider key (the key hashes subject + html + address on purpose), so the provider cannot collapse a replay and the recipient would get a second
--    copy. The retry worker therefore keeps a row it delivered (delivered_at = now()) until the existing expires_at sweep removes it, and the notifier
--    skips a recipient that already has a queue row (pending or delivered) for the same key prefix. Grants on the table are unchanged: service_role only.
--
-- 2) public.stamp_cron_escalations (#3173). The cron-health watchdog stamped escalated_at on each original alert row on its own, so a partial failure
--    re-keyed the next pass's escalation email (the key uses the first remaining row id). One statement stamps every row of the group or none of them.
--    SECURITY INVOKER (the watchdog calls it with the service-role client; no caller needs more than its own table rights), search_path pinned,
--    EXECUTE for service_role only.
--
-- DEPLOY: the code falls back to its previous behaviour (delete the row after delivery; stamp row by row) while either object is missing, so the
-- order of the deploy and the apply is free. BACKOUT (hand-run, not a migration): ALTER TABLE public.email_retry_queue DROP COLUMN delivered_at;
-- DROP FUNCTION public.stamp_cron_escalations(uuid[], timestamptz);

ALTER TABLE public.email_retry_queue ADD COLUMN IF NOT EXISTS delivered_at timestamptz NULL;

COMMENT ON COLUMN public.email_retry_queue.delivered_at IS
  'Set by the email-retry cron when the provider accepted the retry. The row is kept (never retried again) until expires_at so a replay of the same keyed notice finds it and does not send a second copy; NULL = still pending.';

CREATE OR REPLACE FUNCTION public.stamp_cron_escalations(p_ids uuid[], p_stamp timestamptz)
RETURNS integer
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH stamped AS (
    UPDATE public.admin_notifications n
       SET payload = COALESCE(n.payload, '{}'::jsonb)
                     || jsonb_build_object('escalated_at', to_char(p_stamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
     WHERE n.id = ANY (p_ids)
       AND n.type = 'cron.health_alert'
    RETURNING 1
  )
  SELECT count(*)::integer FROM stamped
$$;

COMMENT ON FUNCTION public.stamp_cron_escalations(uuid[], timestamptz) IS
  'Cron-health watchdog: stamps payload.escalated_at on every given cron.health_alert row in ONE statement (all or none). Returns the number of rows stamped. service_role only.';

-- h28: closed to everything but service_role (PUBLIC is the grant that reaches anon and authenticated).
REVOKE EXECUTE ON FUNCTION public.stamp_cron_escalations(uuid[], timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stamp_cron_escalations(uuid[], timestamptz) TO service_role;
