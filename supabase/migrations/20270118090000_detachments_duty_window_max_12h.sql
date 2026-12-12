-- A store's day-shift window (duty_ds_start -> duty_ds_end) and night-shift window (duty_ns_start -> duty_ns_end) may each be
-- at most 12 hours (owner rule 2026-12-04). The length wraps past midnight (20:00 -> 06:00 = 10 h; 18:00 -> 06:00 = 12 h is
-- the limit; 18:00 -> 07:00 = 13 h is refused). The wrapped length must also be at least one minute: start = end reads as
-- 24 h and is refused, and so is a zero-length wrap such as 24:00 -> 00:00. A window with either side NULL (no window set)
-- stays allowed.
--
-- Root cause: Security Assistants saved 06:00 -> 06:00 on McDo stores through the duty-window editors; nothing rejected it and
-- hoursBetween() counts start = end as 24 h, so the Shift Count page showed "24 Hrs" rows.
--
-- sa_save_duty_shift is deliberately NOT redefined here (no auth/scope changes): its UPDATE hits these constraints and raises
-- SQLSTATE 23514; the app maps that to "A shift can be at most 12 hours".
--
-- Rollout: the owner reverts the live 06:00 -> 06:00 rows BEFORE applying. This file refuses to install while any row
-- violates, because a constraint on a violating row would block every later write to that store (each editor saves one shift
-- at a time, so neither shift could be repaired first). The constraints go in as ordinary valid constraints.

-- ── 1. Refuse to install while any existing row violates ─────────────
DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
    FROM public.detachments
   WHERE (duty_ds_start IS NOT NULL AND duty_ds_end IS NOT NULL
          AND NOT ((CASE WHEN duty_ds_end > duty_ds_start THEN duty_ds_end - duty_ds_start
                         ELSE duty_ds_end - duty_ds_start + interval '24 hours' END)
                   BETWEEN interval '1 minute' AND interval '12 hours'))
      OR (duty_ns_start IS NOT NULL AND duty_ns_end IS NOT NULL
          AND NOT ((CASE WHEN duty_ns_end > duty_ns_start THEN duty_ns_end - duty_ns_start
                         ELSE duty_ns_end - duty_ns_start + interval '24 hours' END)
                   BETWEEN interval '1 minute' AND interval '12 hours'));
  IF bad > 0 THEN
    RAISE EXCEPTION 'detachments duty-window 12 h cap: % store row(s) still have a day or night window outside 1 minute to 12 hours; the owner must revert those windows first, then apply this migration again', bad;
  END IF;
END
$$;

-- ── 2. The two window constraints ───────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.detachments'::regclass AND conname = 'detachments_duty_ds_window_max_12h') THEN
    ALTER TABLE public.detachments ADD CONSTRAINT detachments_duty_ds_window_max_12h CHECK (
      duty_ds_start IS NULL OR duty_ds_end IS NULL OR
      (CASE WHEN duty_ds_end > duty_ds_start THEN duty_ds_end - duty_ds_start
            ELSE duty_ds_end - duty_ds_start + interval '24 hours' END)
        BETWEEN interval '1 minute' AND interval '12 hours'
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.detachments'::regclass AND conname = 'detachments_duty_ns_window_max_12h') THEN
    ALTER TABLE public.detachments ADD CONSTRAINT detachments_duty_ns_window_max_12h CHECK (
      duty_ns_start IS NULL OR duty_ns_end IS NULL OR
      (CASE WHEN duty_ns_end > duty_ns_start THEN duty_ns_end - duty_ns_start
            ELSE duty_ns_end - duty_ns_start + interval '24 hours' END)
        BETWEEN interval '1 minute' AND interval '12 hours'
    );
  END IF;
END
$$;
