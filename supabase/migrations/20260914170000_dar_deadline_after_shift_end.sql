-- DAR deadline: minutes after the LAST SHIFT ENDS, not minutes past midnight
-- of the work date. Spec §5.10, owner-ruled 2026-09-14.
--
-- The admin field has always been labelled "Minutes after end-of-shift"
-- (DetachmentForm.tsx:658) while both implementations — lib/dar/deadline.ts and
-- this cron — read it as minutes past PHT midnight OF THE WORK DATE. At the
-- seeded default of 120 that put the deadline at 02:00 on the work date itself:
-- five hours before the day shift starts and a full day before a night shift
-- ends. Consequences measured on prod before this migration:
--   * every DAR ever filed was is_late, so the LateReasonPrompt opened on every
--     single submit;
--   * this cron fired dar.deadline_missed at 03:00 on the work date — 457
--     notifications and 499 escalations since 2026-05-29, every one of them for
--     a shift that had not happened yet;
--   * PR4 (#1131) had just widened the late-submission audience from 2 to 7
--     people, so the next step would have been seven people receiving a false
--     alarm daily until they filtered the kind.
-- No configured value is at risk: all six is_dar_enabled sites are still on the
-- seeded default of 120, and dar_entries held three rows (all drafts).
--
-- The anchor reuses duty_end_for_shift() rather than restating the window
-- arithmetic, so the DS/NS rollover rule has exactly one definition in SQL.
-- lib/dar/deadline.ts:lastShiftEndTs mirrors it, including duty_end_for_shift's
-- guard that NS needs both ends configured before it will answer. Change one,
-- change the other — lib/dar/__tests__/deadline.test.ts pins the shapes.

-- ── The deadline instant, in one place ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dar_deadline_ts(
  p_detachment_id uuid,
  p_work_date date
)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
  SELECT COALESCE(
    -- greatest() ignores NULLs in Postgres, so a DS-only or NS-only site
    -- resolves to whichever window it actually has.
    GREATEST(
      public.duty_end_for_shift(p_detachment_id, p_work_date, 'DS'),
      public.duty_end_for_shift(p_detachment_id, p_work_date, 'NS')
    ),
    -- No windows configured (four of the six enrolled sites): fall back to the
    -- end of the PHT work date, i.e. PHT midnight of the following day.
    ((p_work_date + 1)::timestamp AT TIME ZONE 'Asia/Manila')
  ) + (COALESCE(d.dar_submit_deadline_minutes, 0) * interval '1 minute')
  FROM public.detachments d
  WHERE d.id = p_detachment_id;
$$;

REVOKE ALL ON FUNCTION public.dar_deadline_ts(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dar_deadline_ts(uuid, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.dar_deadline_ts(uuid, date) TO service_role;

COMMENT ON FUNCTION public.dar_deadline_ts(uuid, date) IS
  'When a detachment''s DAR for a work date is due: the end of the last shift '
  'covering that date (duty_end_for_shift DS/NS, whichever is later; PHT '
  'midnight of the next day when no window is configured) plus '
  'dar_submit_deadline_minutes. Mirrored in TS by lib/dar/deadline.ts.';

-- ── The sweeper, re-anchored ────────────────────────────────────────────────
-- Two changes beyond the new anchor:
--
-- 1. `CURRENT_DATE` was the SERVER date. The session runs in UTC, so from
--    00:00 to 08:00 PHT "today" was actually yesterday in Manila — the same
--    UTC-for-PHT confusion PR4 fixed at three TypeScript call sites. Now
--    (now() AT TIME ZONE 'Asia/Manila')::date.
--
-- 2. A single work date is no longer enough. The deadline for date D can now
--    fall on D+1 (a night shift ending 07:00 plus 120 minutes is 09:00 the next
--    morning, escalating at 10:00), so the sweep looks back three PHT days.
--    That is safe to repeat: dar_entries.escalation_fired_at, the
--    dar_escalations PK and the partial unique index on the notification kind
--    each independently make a second pass a no-op, and every recent date
--    already carries a sentinel from the old behaviour — so this migration
--    fires no backlog.
CREATE OR REPLACE FUNCTION public.cron_dar_check_deadlines()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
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
      wd.work_date,
      public.dar_deadline_ts(d.id, wd.work_date) + interval '60 minutes' AS escalation_ts
    FROM detachments d
    CROSS JOIN LATERAL (
      SELECT ((v_now AT TIME ZONE 'Asia/Manila')::date - g) AS work_date
      FROM generate_series(0, 2) AS g
    ) wd
    WHERE d.is_dar_enabled = true
      AND d.status IN ('operational', 'single_post')
      AND d.dar_submit_deadline_minutes > 0
  LOOP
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

  RETURN jsonb_build_object('fired', v_escalations_fired, 'ran_at', v_now);
END;
$$;

-- CREATE OR REPLACE preserves an existing ACL, but a replay from zero runs this
-- as a plain CREATE, and this database still grants EXECUTE to anon and
-- authenticated on every NEW function. Restate the live grants explicitly
-- (postgres as owner, plus service_role) so prod and a from-zero rebuild agree.
-- Nothing calls this from a session: pg_cron invokes it as postgres.
REVOKE EXECUTE ON FUNCTION public.cron_dar_check_deadlines() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.cron_dar_check_deadlines() TO service_role;
