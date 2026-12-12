-- The DAR deadline sweeper stops chasing sites that have nothing to encode.
--
-- `cron_dar_check_deadlines` selects on `is_dar_enabled` + status + a non-zero
-- deadline, and never asks whether the site has any posts. A detachment with
-- zero active `detachment_posts` rows cannot have a DAR filed at all —
-- buildRoster returns emptyPool, which is the whole reason the
-- `dar.empty_pool_blocked` notification kind exists. So the sweeper has been
-- escalating a miss for work nobody could have done.
--
-- Measured on prod 2026-09-18, before this migration:
--   * 4 of the 6 enrolled sites have zero active posts (Eton Centris, Abiva
--     Publishing, Hiyas, Ayala East Gallery);
--   * they account for 332 of the 515 dar_escalations rows (64%) and 165 of
--     the 481 dar.deadline_missed notifications, from 2026-05-29 onward;
--   * Eton's 165 all landed on [name removed], its one supervisor who can sign in.
--     The other three sent none only because nobody there can sign in at all —
--     they still stamped escalations, which is what pollutes the admin
--     dashboard's past-deadline status.
--   * Inoza Tower (8 posts) and Ayala North Exchange (21 posts) are legitimate
--     targets and MUST keep firing. They are the control for this change.
--
-- The guard is date-aware on purpose, not a bare "has posts" test.
-- `detachment_posts.is_active` is present-tense while the sweep looks back
-- three PHT days (20260914170000: a night-shift deadline can land on D+1). A
-- bare EXISTS would mean that the moment a supervisor's post table is finally
-- approved, the still-unstamped D-1 and D-2 dates become escalatable and fire
-- two stale alarms as a reward. Bounding on `created_at` keeps a work date
-- escalatable only if an active post existed by then.
--
-- Deliberately NOT keyed on a submitted post proposal, even though
-- lib/dar/readiness.ts ranks `awaiting_approval` above `no_posts`. For a
-- zero-post site the posts test already covers it; for a site that HAS posts
-- and a pending proposal to change them, today's DAR is perfectly encodable
-- and the nudge should still fire. Skipping on the proposal alone would
-- silence a real miss.
--
-- Nothing else in the function changes. The body below is 20260914170000's,
-- plus the `AND EXISTS (...)` in the cursor and a `skipped_unencodable` count
-- in the return value. `skipped_unencodable` is a separate key from the
-- existing `skipped` (which pg_cron overlap returns as the string 'overlap'),
-- so nothing reading `skipped` changes meaning.

CREATE OR REPLACE FUNCTION public.cron_dar_check_deadlines()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_now timestamptz := now();
  v_escalations_fired int := 0;
  v_skipped_unencodable int := 0;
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
      wd.work_date,
      public.dar_deadline_ts(d.id, wd.work_date) + interval '60 minutes' AS escalation_ts,
      -- Could this site have encoded a DAR for THIS date? An active post that
      -- did not exist yet on the work date does not make that date encodable.
      EXISTS (
        SELECT 1 FROM detachment_posts p
        WHERE p.detachment_id = d.id
          AND p.is_active
          AND (p.created_at AT TIME ZONE 'Asia/Manila')::date <= wd.work_date
      ) AS encodable
    FROM detachments d
    CROSS JOIN LATERAL (
      SELECT ((v_now AT TIME ZONE 'Asia/Manila')::date - g) AS work_date
      FROM generate_series(0, 2) AS g
    ) wd
    WHERE d.is_dar_enabled = true
      AND d.status IN ('operational', 'single_post')
      AND d.dar_submit_deadline_minutes > 0
  LOOP
    -- Nothing to encode on this date: no sentinel, no notification. Counted so
    -- the Cron Health page shows this is a deliberate skip, not a dead sweep.
    IF NOT rec.encodable THEN
      v_skipped_unencodable := v_skipped_unencodable + 1;
      CONTINUE;
    END IF;

    -- Not yet at deadline+60min (or the detachment vanished mid-sweep).
    IF rec.escalation_ts IS NULL OR v_now < rec.escalation_ts THEN
      CONTINUE;
    END IF;

    -- Already escalated for this date (sentinel column OR side-table row).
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
      -- Names the date: the deadline can now fall on the day AFTER the work
      -- date, so "today's report" would have been wrong most of the time.
      'The Daily Activity Report for ' || to_char(rec.work_date, 'FMDD Mon YYYY')
        || ' was not submitted by the deadline. Please file it now.',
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

  RETURN jsonb_build_object(
    'fired', v_escalations_fired,
    'skipped_unencodable', v_skipped_unencodable,
    'ran_at', v_now
  );
END;
$$;

-- CREATE OR REPLACE preserves an existing ACL, but a replay from zero runs this
-- as a plain CREATE, and this database still grants EXECUTE to anon and
-- authenticated on every NEW function. Restate the live grants explicitly
-- (postgres as owner, plus service_role) so prod and a from-zero rebuild agree.
-- Nothing calls this from a session: pg_cron invokes it as postgres.
REVOKE EXECUTE ON FUNCTION public.cron_dar_check_deadlines() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.cron_dar_check_deadlines() TO service_role;

COMMENT ON FUNCTION public.cron_dar_check_deadlines() IS
  'Every 15 min: escalates a missed DAR (sentinel + dar.deadline_missed to the '
  'site''s supervisors and active coverers) for each of the last three PHT work '
  'dates past dar_deadline_ts + 60 min. Skips a (site, date) with no active '
  'detachment_posts row created by that date — such a date cannot be encoded, '
  'so a miss is not the supervisor''s. Returns fired / skipped_unencodable.';
