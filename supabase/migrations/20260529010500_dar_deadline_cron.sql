-- PR 3, Task 17: deadline sweeper cron.
--
-- Runs every 15 minutes. For every enrolled, operational detachment whose
-- per-detachment PHT deadline + 60 minutes has passed AND no submitted/amended
-- DAR exists for today, marks dar_entries (or inserts to dar_escalations as
-- a sentinel) and fans out a dar.deadline_missed notification to every
-- supervisor + active covering supervisor.
--
-- Concurrency / idempotency:
--   - pg_try_advisory_xact_lock prevents two overlapping invocations from
--     fanning out duplicate notifications.
--   - dar_entries.escalation_fired_at AND dar_escalations PK (det, date) +
--     supervisor_notifications partial unique index on the deadline_missed
--     kind catch any leftover race.
--   - PHT anchoring uses (CURRENT_DATE AT TIME ZONE 'Asia/Manila'), matching
--     the lib/dar/deadline.ts formula.
--
-- IMPORTANT: this RPC inserts directly to supervisor_notifications via SQL
-- rather than calling the TypeScript notifySupervisors helper, because pg_cron
-- runs inside Postgres and can't cross the TS boundary. If the helper's
-- payload shape ever changes (e.g. adds a 'mandatory' flag — already in here),
-- sync it manually below.

CREATE OR REPLACE FUNCTION cron_dar_check_deadlines()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_now timestamptz := now();
  v_escalations_fired int := 0;
  rec record;
BEGIN
  -- Serialize overlapping runs. pg_cron normally skips overlaps but this is
  -- belt-and-suspenders against a slow run still in flight.
  IF NOT pg_try_advisory_xact_lock(hashtext('cron_dar_check_deadlines')) THEN
    RETURN jsonb_build_object('skipped', 'overlap', 'ran_at', v_now);
  END IF;

  FOR rec IN
    SELECT
      d.id AS detachment_id,
      d.dar_submit_deadline_minutes,
      (CURRENT_DATE) AS work_date,
      ((CURRENT_DATE)::timestamp AT TIME ZONE 'Asia/Manila'
        + ((d.dar_submit_deadline_minutes + 60) * interval '1 minute')) AS escalation_ts
    FROM detachments d
    WHERE d.is_dar_enabled = true
      AND d.status IN ('operational', 'single_post')
      AND d.dar_submit_deadline_minutes > 0
  LOOP
    -- Not yet at deadline+60min.
    IF v_now < rec.escalation_ts THEN
      CONTINUE;
    END IF;

    -- Already escalated for today (sentinel column OR side-table row).
    IF EXISTS (
      SELECT 1 FROM dar_entries
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
        AND escalation_fired_at IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM dar_escalations
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
    ) THEN
      CONTINUE;
    END IF;

    -- Any submitted/amended row blocks escalation.
    IF EXISTS (
      SELECT 1 FROM dar_entries
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
        AND draft_or_submitted IN ('submitted','amended')
    ) THEN
      CONTINUE;
    END IF;

    -- Stamp the sentinel. If any dar_entries rows exist (drafts), set their
    -- escalation_fired_at; otherwise log to the side table.
    UPDATE dar_entries
    SET escalation_fired_at = v_now
    WHERE detachment_id = rec.detachment_id
      AND work_date = rec.work_date;
    IF NOT FOUND THEN
      INSERT INTO dar_escalations (detachment_id, work_date, fired_at)
      VALUES (rec.detachment_id, rec.work_date, v_now)
      ON CONFLICT (detachment_id, work_date) DO NOTHING;
    END IF;

    -- Fan out supervisor notifications. The partial unique index from Task 1
    -- (idx_supervisor_notifs_dar_deadline_dedup, partial WHERE kind='dar.deadline_missed')
    -- + ON CONFLICT on the index's expression columns prevents duplicate rows
    -- if two cron invocations somehow slipped past the advisory lock.
    INSERT INTO supervisor_notifications (
      recipient_user_id, kind, priority, detachment_id, title, body, payload
    )
    SELECT DISTINCT
      uid,
      'dar.deadline_missed',
      'high',
      rec.detachment_id,
      'DAR deadline missed',
      'Today''s Daily Activity Report was not submitted by the deadline. Please file it now.',
      jsonb_build_object(
        'detachment_id', rec.detachment_id,
        'work_date', rec.work_date::text,
        'mandatory', true
      )
    FROM (
      SELECT e.user_id AS uid
      FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = rec.detachment_id AND e.user_id IS NOT NULL
      UNION
      SELECT unnest(e.linked_user_ids) AS uid
      FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = rec.detachment_id
        AND e.linked_user_ids IS NOT NULL
      UNION
      SELECT e.user_id AS uid
      FROM dar_supervisor_coverage cov
      JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = rec.detachment_id
        AND cov.revoked_at IS NULL
        AND rec.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND e.user_id IS NOT NULL
      UNION
      SELECT unnest(e.linked_user_ids) AS uid
      FROM dar_supervisor_coverage cov
      JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = rec.detachment_id
        AND cov.revoked_at IS NULL
        AND rec.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND e.linked_user_ids IS NOT NULL
    ) s
    WHERE uid IS NOT NULL
    ON CONFLICT (recipient_user_id, kind, (payload->>'detachment_id'), (payload->>'work_date'))
      WHERE kind = 'dar.deadline_missed'
      DO NOTHING;

    v_escalations_fired := v_escalations_fired + 1;
  END LOOP;

  RETURN jsonb_build_object('fired', v_escalations_fired, 'ran_at', v_now);
END;
$$;

-- Schedule every 15 minutes. UTC schedule; the RPC handles PHT internally.
SELECT cron.schedule(
  'cron_dar_check_deadlines',
  '*/15 * * * *',
  $$SELECT cron_dar_check_deadlines();$$
);
