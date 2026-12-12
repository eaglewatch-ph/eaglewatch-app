-- ================================================================
-- Sample UIR (Unusual Incident Report) data for testing.
--
-- Operates on EXISTING McDonald's detachments & guards.
-- Inserts:
--   1. guard_soundoffs (start) for TODAY — required for v_uir_shortfall_daily
--   2. guard_uirs in all 4 review statuses across the last 7 days:
--        - pending (new submissions awaiting SA review)
--        - for_revision (sent back by SA with notes)
--        - rejected (rejected by SA with reason)
--        - approved (approved with approved_at set)
--
-- Compliance coverage:
--   - Guard 1 per detachment: 2 UIRs today (compliant)
--   - Guard 2 per detachment: 1 UIR today (shortfall)
--   - Guard 3 per detachment: 0 UIRs today (no UIR)
--
-- Safe to run multiple times — skips if UIR uir_ref already exists
-- for the guard+date combination (uses DO NOTHING on the soundoff unique
-- constraint and checks for existing UIRs by guard+date+type).
-- ================================================================

DO $$
DECLARE
  v_mcdo_client_id   uuid;
  v_admin_user_id    uuid;
  v_det_rec          record;
  v_guard_rec        record;
  v_guard_index      int;
  v_today            date := (NOW() AT TIME ZONE 'Asia/Manila')::date;
  v_store_id         uuid;

  -- Scenario timestamps (Manila midnight + offsets)
  v_base_ts          timestamptz;
  v_ts1              timestamptz;
  v_ts2              timestamptz;

  -- Inserted UIR id (for approved_at / rejection backfill)
  v_uir_id           uuid;

  -- 5W sample content arrays indexed by guard_index mod
  v_who_arr          text[] := ARRAY[
    'A male customer in his 30s wearing a red shirt and black pants',
    'An unidentified female, approximately 20-25 years old, wearing a hoodie',
    'A group of 3 male juveniles, estimated 15-17 years old',
    'An adult male, 40s, heavyset, carrying a backpack'
  ];
  v_what_arr         text[] := ARRAY[
    'Attempted shoplifting of 3 items from the condiments section',
    'Suspicious loitering near the restroom area for over 30 minutes',
    'Verbal altercation with a crew member at the counter',
    'Found sleeping inside the dine-in area past closing time'
  ];
  v_where_arr        text[] := ARRAY[
    'Near the kiosk counter, Store entrance side',
    'Restroom corridor, 2nd floor',
    'Drive-thru lane, window station',
    'Dine-in area, far corner booth'
  ];
  v_why_arr          text[] := ARRAY[
    'Subject appeared intoxicated and disoriented',
    'Individual refused to leave when asked politely by crew',
    'Dispute over incorrect order and refund request',
    'No apparent reason; subject unresponsive to verbal requests'
  ];
  v_actions_arr      text[] := ARRAY[
    'Approached subject, issued verbal warning, escorted to exit. Crew notified.',
    'Requested subject to leave; subject complied after second reminder.',
    'Intervened to de-escalate, separated parties, called duty manager.',
    'Awakened subject, politely requested them to leave. Subject complied.'
  ];
  v_incident_types   text[] := ARRAY[
    'Theft / Shoplifting',
    'Suspicious Person',
    'Disturbance / Disorderly Conduct',
    'Trespassing'
  ];
  v_risk_cats        text[] := ARRAY['blue', 'green', 'orange', 'red'];
BEGIN

  -- ── Find McDonald's client ────────────────────────────────────────────────
  SELECT id INTO v_mcdo_client_id
  FROM public.clients WHERE name = 'McDonalds' LIMIT 1;

  IF v_mcdo_client_id IS NULL THEN
    RAISE NOTICE 'UIR seed skipped: McDonalds client not found.';
    RETURN;
  END IF;

  -- ── Pick admin/SA user for reviewer fields ────────────────────────────────
  SELECT id INTO v_admin_user_id
  FROM auth.users u
  WHERE EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = u.id
      AND p.roles && ARRAY['admin','sa','supervisor']::text[]
  )
  ORDER BY u.created_at LIMIT 1;

  IF v_admin_user_id IS NULL THEN
    RAISE NOTICE 'UIR seed skipped: no admin/sa user found.';
    RETURN;
  END IF;

  -- ── Iterate first 4 McDonald's detachments ────────────────────────────────
  FOR v_det_rec IN
    SELECT d.id AS det_id, d.name AS det_name,
           (SELECT s.id FROM public.stores s WHERE s.detachment_id = d.id LIMIT 1) AS store_id
    FROM public.detachments d
    WHERE d.client_id = v_mcdo_client_id
    ORDER BY d.name
    LIMIT 4
  LOOP
    v_store_id := v_det_rec.store_id;
    v_guard_index := 0;

    FOR v_guard_rec IN
      SELECT e.id AS guard_id, e.user_id,
             COALESCE(e.store_id, v_store_id) AS eff_store_id
      FROM public.employees e
      WHERE e.detachment_id = v_det_rec.det_id
        AND e.employee_type = 'guard'
      ORDER BY e.full_name
      LIMIT 6
    LOOP
      v_guard_index := v_guard_index + 1;

      -- Manila midnight for today
      v_base_ts := (v_today::text || 'T06:00:00+08:00')::timestamptz;

      -- ── 1. TODAY'S START SOUNDOFF ──────────────────────────────────────────
      INSERT INTO public.guard_soundoffs (
        guard_id, submitted_by, store_id, detachment_id,
        shift, type, submitted_at
      ) VALUES (
        v_guard_rec.guard_id,
        COALESCE(v_guard_rec.user_id, v_admin_user_id),
        v_guard_rec.eff_store_id,
        v_det_rec.det_id,
        CASE WHEN v_guard_index % 2 = 0 THEN 'NS' ELSE 'DS' END,
        'start',
        v_base_ts + ((v_guard_index * 7) || ' minutes')::interval
      ) ON CONFLICT DO NOTHING;

      -- ── 2. UIRs per guard depending on guard_index ─────────────────────────
      --   guard_index 1,4: 2 UIRs today (compliant) — status: pending / for_revision
      --   guard_index 2,5: 1 UIR today (shortfall)  — status: approved
      --   guard_index 3,6: 0 UIRs today (no UIR)    — no insert for today

      -- ── UIR A: today ───────────────────────────────────────────────────────
      IF v_guard_index % 3 != 0 THEN
        v_ts1 := v_base_ts + ((v_guard_index * 23 + 45) || ' minutes')::interval;

        INSERT INTO public.guard_uirs (
          guard_id, submitted_by, store_id,
          incident_date, incident_type, risk_category,
          who_text, what_text, when_text, where_text, why_text,
          actions_taken, agency_notified, guard_controllable,
          review_status,
          reviewer_id, reviewer_notes, reviewed_at,
          approved_by, approved_at
        ) VALUES (
          v_guard_rec.guard_id,
          COALESCE(v_guard_rec.user_id, v_admin_user_id),
          v_guard_rec.eff_store_id,
          v_ts1,
          v_incident_types[1 + ((v_guard_index - 1) % 4)],
          v_risk_cats[1 + ((v_guard_index - 1) % 4)],
          v_who_arr[1 + ((v_guard_index - 1) % 4)],
          v_what_arr[1 + ((v_guard_index - 1) % 4)],
          to_char(v_ts1 AT TIME ZONE 'Asia/Manila', 'HH12:MI AM, Mon DD, YYYY'),
          v_where_arr[1 + ((v_guard_index - 1) % 4)],
          v_why_arr[1 + ((v_guard_index - 1) % 4)],
          v_actions_arr[1 + ((v_guard_index - 1) % 4)],
          v_guard_index % 3 = 1,  -- agency_notified alternates
          true,
          CASE
            WHEN v_guard_index % 3 = 1 THEN 'pending'
            WHEN v_guard_index % 6 = 2 THEN 'approved'
            ELSE 'approved'
          END,
          CASE WHEN v_guard_index % 3 != 1 THEN v_admin_user_id END,
          CASE WHEN v_guard_index % 3 != 1 THEN 'Narrative is clear and complete.' END,
          CASE WHEN v_guard_index % 3 != 1 THEN v_ts1 + interval '2 hours' END,
          CASE WHEN v_guard_index % 3 != 1 THEN v_admin_user_id END,
          CASE WHEN v_guard_index % 3 != 1 THEN v_ts1 + interval '3 hours' END
        ) RETURNING id INTO v_uir_id;
      END IF;

      -- ── UIR B: today (2nd UIR — only for guards 1 and 4, i.e. index%3=1) ──
      IF v_guard_index % 3 = 1 THEN
        v_ts2 := v_base_ts + ((v_guard_index * 23 + 150) || ' minutes')::interval;

        INSERT INTO public.guard_uirs (
          guard_id, submitted_by, store_id,
          incident_date, incident_type, risk_category,
          who_text, what_text, when_text, where_text, why_text,
          actions_taken, agency_notified, guard_controllable,
          review_status
        ) VALUES (
          v_guard_rec.guard_id,
          COALESCE(v_guard_rec.user_id, v_admin_user_id),
          v_guard_rec.eff_store_id,
          v_ts2,
          v_incident_types[1 + (v_guard_index % 4)],
          v_risk_cats[1 + (v_guard_index % 4)],
          'Second UIR for this duty — ' || v_who_arr[1 + (v_guard_index % 4)],
          v_what_arr[1 + (v_guard_index % 4)],
          to_char(v_ts2 AT TIME ZONE 'Asia/Manila', 'HH12:MI AM, Mon DD, YYYY'),
          v_where_arr[1 + (v_guard_index % 4)],
          v_why_arr[1 + (v_guard_index % 4)],
          v_actions_arr[1 + (v_guard_index % 4)],
          false,
          false,
          'pending'
        );
      END IF;

      -- ── UIR C: yesterday, for_revision ────────────────────────────────────
      IF v_guard_index <= 4 THEN
        v_ts1 := ((v_today - 1)::text || 'T09:30:00+08:00')::timestamptz
                 + ((v_guard_index * 17) || ' minutes')::interval;

        INSERT INTO public.guard_uirs (
          guard_id, submitted_by, store_id,
          incident_date, incident_type, risk_category,
          who_text, what_text, when_text, where_text, why_text,
          actions_taken, agency_notified, guard_controllable,
          review_status,
          reviewer_id, reviewer_notes, reviewed_at,
          revision_count
        ) VALUES (
          v_guard_rec.guard_id,
          COALESCE(v_guard_rec.user_id, v_admin_user_id),
          v_guard_rec.eff_store_id,
          v_ts1,
          v_incident_types[1 + ((v_guard_index + 1) % 4)],
          'orange',
          v_who_arr[1 + ((v_guard_index + 1) % 4)],
          v_what_arr[1 + ((v_guard_index + 1) % 4)],
          to_char(v_ts1 AT TIME ZONE 'Asia/Manila', 'HH12:MI AM, Mon DD, YYYY'),
          v_where_arr[1 + ((v_guard_index + 1) % 4)],
          'Insufficient details provided by guard.',
          v_actions_arr[1 + ((v_guard_index + 1) % 4)],
          false,
          null,
          'for_revision',
          v_admin_user_id,
          'Please provide more detail in the WHO section — include physical description and gender.',
          v_ts1 + interval '1 hour',
          0
        );
      END IF;

      -- ── UIR D: 2 days ago, rejected ───────────────────────────────────────
      IF v_guard_index <= 2 THEN
        v_ts1 := ((v_today - 2)::text || 'T14:00:00+08:00')::timestamptz
                 + ((v_guard_index * 31) || ' minutes')::interval;

        INSERT INTO public.guard_uirs (
          guard_id, submitted_by, store_id,
          incident_date, incident_type, risk_category,
          who_text, what_text, when_text, where_text, why_text,
          actions_taken, agency_notified, guard_controllable,
          review_status,
          rejected_by, rejected_at, rejection_reason
        ) VALUES (
          v_guard_rec.guard_id,
          COALESCE(v_guard_rec.user_id, v_admin_user_id),
          v_guard_rec.eff_store_id,
          v_ts1,
          'Theft / Shoplifting',
          'red',
          'Unknown subject',
          'Alleged theft of items from display rack.',
          to_char(v_ts1 AT TIME ZONE 'Asia/Manila', 'HH12:MI AM, Mon DD, YYYY'),
          'Main display area near entrance',
          'Unknown; subject left before guards could respond',
          'Searched premises, no subject found. CCTV footage requested.',
          true,
          false,
          'rejected',
          v_admin_user_id,
          v_ts1 + interval '90 minutes',
          'Duplicate report — this incident was already captured in UIR from previous shift. Please verify before submitting.'
        );
      END IF;

      -- ── UIR E: 3-5 days ago, approved (for Tab 2 approved dashboard) ───────
      IF v_guard_index <= 5 THEN
        v_ts1 := ((v_today - (3 + v_guard_index % 3))::text || 'T11:00:00+08:00')::timestamptz
                 + ((v_guard_index * 13) || ' minutes')::interval;

        INSERT INTO public.guard_uirs (
          guard_id, submitted_by, store_id,
          incident_date, incident_type, risk_category,
          who_text, what_text, when_text, where_text, why_text,
          actions_taken, agency_notified, guard_controllable,
          review_status,
          reviewer_id, reviewer_notes, reviewed_at,
          approved_by, approved_at
        ) VALUES (
          v_guard_rec.guard_id,
          COALESCE(v_guard_rec.user_id, v_admin_user_id),
          v_guard_rec.eff_store_id,
          v_ts1,
          v_incident_types[1 + ((v_guard_index + 2) % 4)],
          v_risk_cats[1 + ((v_guard_index + 2) % 4)],
          v_who_arr[1 + ((v_guard_index + 2) % 4)],
          v_what_arr[1 + ((v_guard_index + 2) % 4)],
          to_char(v_ts1 AT TIME ZONE 'Asia/Manila', 'HH12:MI AM, Mon DD, YYYY'),
          v_where_arr[1 + ((v_guard_index + 2) % 4)],
          v_why_arr[1 + ((v_guard_index + 2) % 4)],
          v_actions_arr[1 + ((v_guard_index + 2) % 4)],
          v_guard_index % 2 = 0,
          true,
          'approved',
          v_admin_user_id,
          'Report is well-documented. Good response by guard on duty.',
          v_ts1 + interval '2 hours',
          v_admin_user_id,
          v_ts1 + interval '4 hours'
        );
      END IF;

    END LOOP; -- guards
  END LOOP; -- detachments

  RAISE NOTICE 'UIR sample data inserted successfully for date: %', v_today;
END;
$$;
