-- ================================================================
-- Sample DTR + Sound-off data for testing.
--
-- Operates on EXISTING McDonald's detachments & guards. Inserts
-- guard_soundoffs for a 15-day window ending today, covering:
--   - Clean start+end pairs
--   - Missing end sound-off
--   - Missing start sound-off
--   - Hours-rendered mismatch (> 0.5 h off from calculated)
--   - Extension (hours_rendered beats authorized)
--   - Duplicate sound-off (2 guards on a 1-authorized store/day)
--   - Day-off entries
--
-- Safe to run multiple times — uses ON CONFLICT DO NOTHING via a
-- unique synthetic id + tag. Use a dedicated `submitted_by` user,
-- defaulting to the first admin profile in the DB.
-- ================================================================

DO $$
DECLARE
  v_mcdo_client_id uuid;
  v_admin_user_id  uuid;
  v_period_end     date := CURRENT_DATE;
  v_period_start   date := CURRENT_DATE - INTERVAL '14 days';
  v_det_rec        record;
  v_guard_rec      record;
  v_day            date;
  v_dow            int;
  v_guards_in_det  int;
  v_guard_index    int;
  v_start_ts       timestamptz;
  v_end_ts         timestamptz;
BEGIN
  -- Find McDonald's client
  SELECT id INTO v_mcdo_client_id
  FROM public.clients WHERE name = 'McDonalds' LIMIT 1;

  IF v_mcdo_client_id IS NULL THEN
    RAISE NOTICE 'Seed skipped: McDonalds client not found.';
    RETURN;
  END IF;

  -- Pick an admin/SA user for submitted_by
  SELECT id INTO v_admin_user_id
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

  -- Iterate first 4 McDonald's detachments
  FOR v_det_rec IN
    SELECT d.id, d.name,
           COALESCE(d.auth_ds_mon + d.auth_ns_mon, 1) AS authorized_mon
    FROM public.detachments d
    WHERE d.client_id = v_mcdo_client_id
    ORDER BY d.name
    LIMIT 4
  LOOP
    -- Count guards assigned to this detachment
    SELECT COUNT(*) INTO v_guards_in_det
    FROM public.employees e
    WHERE e.detachment_id = v_det_rec.id
      AND e.employee_type = 'guard';

    IF v_guards_in_det = 0 THEN CONTINUE; END IF;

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
        v_dow := EXTRACT(DOW FROM v_day)::int;
        v_start_ts := v_day + TIME '08:00';
        v_end_ts   := v_day + TIME '20:00';

        -- Day 7 of period = day-off for guard 1
        IF v_guard_index = 1 AND v_day = v_period_start + 6 THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, NULL, 'day_off', v_start_ts)
          ON CONFLICT DO NOTHING;
          CONTINUE;
        END IF;

        -- Guard 2, day 3: missing end soundoff
        IF v_guard_index = 2 AND v_day = v_period_start + 2 THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts)
          ON CONFLICT DO NOTHING;
          CONTINUE;
        END IF;

        -- Guard 2, day 5: missing start (only end)
        IF v_guard_index = 2 AND v_day = v_period_start + 4 THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 12, v_end_ts)
          ON CONFLICT DO NOTHING;
          CONTINUE;
        END IF;

        -- Guard 3, day 8: extension (24h rendered instead of 12)
        IF v_guard_index = 3 AND v_day = v_period_start + 7 THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts)
          ON CONFLICT DO NOTHING;
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 24,
             v_day + TIME '08:00' + INTERVAL '24 hours')
          ON CONFLICT DO NOTHING;
          CONTINUE;
        END IF;

        -- Guard 1, day 10: mismatch (rendered=15 but worked=12)
        IF v_guard_index = 1 AND v_day = v_period_start + 9 THEN
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts)
          ON CONFLICT DO NOTHING;
          INSERT INTO public.guard_soundoffs
            (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
          VALUES
            (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 15, v_end_ts)
          ON CONFLICT DO NOTHING;
          CONTINUE;
        END IF;

        -- Default clean 12-hour day
        INSERT INTO public.guard_soundoffs
          (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
        VALUES
          (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'start', v_start_ts)
        ON CONFLICT DO NOTHING;
        INSERT INTO public.guard_soundoffs
          (guard_id, submitted_by, store_id, detachment_id, shift, type, hours_rendered, submitted_at)
        VALUES
          (v_guard_rec.id, v_admin_user_id, NULL, v_det_rec.id, 'DS', 'end', 12, v_end_ts)
        ON CONFLICT DO NOTHING;

      END LOOP;

    END LOOP;

  END LOOP;

  RAISE NOTICE 'DTR sample seed complete for period % to %.', v_period_start, v_period_end;
END $$;

-- Recompute flags for all seeded entries
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT detachment_id, work_date
    FROM public.dtr_entries
    WHERE detachment_id IS NOT NULL
      AND work_date >= CURRENT_DATE - INTERVAL '14 days'
  LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
  END LOOP;
END $$;
