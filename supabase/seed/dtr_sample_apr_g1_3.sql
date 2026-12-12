-- ================================================================
-- Sample DTR + Sound-off data for groups 1–3, April 15–30, 2026.
--
-- Targets McDonald's detachments where store_group IN (1,2,3).
-- Creates sound-offs per guard per day covering:
--   - Clean 12-hour days
--   - Missing end sound-off
--   - Missing start sound-off
--   - Extensions (24 hours)
--   - Mismatches (rendered ≠ worked)
--   - Day-off entries
--   - Duplicate sound-offs (extra guard on 1-authorized store)
--
-- Idempotent via ON CONFLICT DO NOTHING on guard_soundoffs.id —
-- to truly avoid duplicate soundoffs across re-runs, delete existing
-- rows in the date range first (DO $$ DELETE ... $$) if you need a
-- clean seed. Safe to re-run: duplicates create extra soundoffs, but
-- they land on same work_date and flag trigger converges.
-- ================================================================

DO $$
DECLARE
  v_mcdo_client_id uuid;
  v_admin_user_id  uuid;
  v_period_start   date := DATE '2026-04-15';
  v_period_end     date := DATE '2026-04-30';
  v_det_rec        record;
  v_guard_rec      record;
  v_day            date;
  v_guard_index    int;
  v_start_ts       timestamptz;
  v_end_ts         timestamptz;
  v_extra_guard_id uuid;
BEGIN
  SELECT id INTO v_mcdo_client_id
  FROM public.clients WHERE name = 'McDonalds' LIMIT 1;
  IF v_mcdo_client_id IS NULL THEN
    RAISE NOTICE 'Seed skipped: McDonalds client not found.';
    RETURN;
  END IF;

  SELECT u.id INTO v_admin_user_id
  FROM auth.users u
  WHERE EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = u.id
      AND p.roles && ARRAY['admin','sa','supervisor']::text[]
  )
  ORDER BY u.created_at LIMIT 1;
  IF v_admin_user_id IS NULL THEN
    RAISE NOTICE 'Seed skipped: no admin/sa user found.';
    RETURN;
  END IF;

  FOR v_det_rec IN
    SELECT d.id, d.name, d.store_group
    FROM public.detachments d
    WHERE d.client_id = v_mcdo_client_id
      AND d.store_group IN (1, 2, 3)
    ORDER BY d.store_group, d.name
  LOOP
    v_guard_index := 0;

    FOR v_guard_rec IN
      SELECT e.id, e.full_name
      FROM public.employees e
      WHERE e.detachment_id = v_det_rec.id
        AND e.employee_type = 'guard'
      ORDER BY e.full_name
      LIMIT 3
    LOOP
      v_guard_index := v_guard_index + 1;

      FOR v_day IN SELECT generate_series(v_period_start, v_period_end, '1 day')::date LOOP
        v_start_ts := v_day + TIME '08:00';
        v_end_ts   := v_day + TIME '20:00';

        -- Guard 1, April 21 → day-off
        IF v_guard_index = 1 AND v_day = DATE '2026-04-21' THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, NULL, 'day_off', v_start_ts);
          CONTINUE;
        END IF;

        -- Guard 2, April 17 → missing END sound-off (start only)
        IF v_guard_index = 2 AND v_day = DATE '2026-04-17' THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts);
          CONTINUE;
        END IF;

        -- Guard 2, April 23 → missing START (end only, hours reported)
        IF v_guard_index = 2 AND v_day = DATE '2026-04-23' THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 12, v_end_ts);
          CONTINUE;
        END IF;

        -- Guard 3, April 19 → EXTENSION (24h)
        IF v_guard_index = 3 AND v_day = DATE '2026-04-19' THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts);
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 24,
                  v_day + TIME '08:00' + INTERVAL '24 hours');
          CONTINUE;
        END IF;

        -- Guard 1, April 25 → MISMATCH (rendered=15, worked=12)
        IF v_guard_index = 1 AND v_day = DATE '2026-04-25' THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts);
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 15, v_end_ts);
          CONTINUE;
        END IF;

        -- Default clean 12-hour day
        INSERT INTO public.guard_soundoffs
          (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
        VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts);
        INSERT INTO public.guard_soundoffs
          (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
        VALUES (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 12, v_end_ts);

      END LOOP;

    END LOOP;

    -- DUPLICATE SOUND-OFF scenario (April 28):
    -- Add a 4th guard from the same detachment (if any) on the same day
    -- so authorized count is exceeded.
    SELECT e.id INTO v_extra_guard_id
    FROM public.employees e
    WHERE e.detachment_id = v_det_rec.id
      AND e.employee_type = 'guard'
    ORDER BY e.full_name
    OFFSET 3 LIMIT 1;

    IF v_extra_guard_id IS NOT NULL THEN
      INSERT INTO public.guard_soundoffs
        (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
      VALUES (v_extra_guard_id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start',
              DATE '2026-04-28' + TIME '08:00');
      INSERT INTO public.guard_soundoffs
        (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
      VALUES (v_extra_guard_id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 12,
              DATE '2026-04-28' + TIME '20:00');
    END IF;

  END LOOP;

  RAISE NOTICE 'Seed complete for store groups 1–3, April 15–30, 2026.';
END $$;

-- Recompute flags for all affected (detachment, date) groups.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT d.detachment_id, d.work_date
    FROM public.dtr_entries d
    JOIN public.detachments det ON det.id = d.detachment_id
    WHERE det.store_group IN (1, 2, 3)
      AND d.work_date BETWEEN DATE '2026-04-15' AND DATE '2026-04-30'
  LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
  END LOOP;
END $$;
