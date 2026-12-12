-- Split per-day guard counts into DS + NS columns so a single IDOF row can
-- carry both shifts. Old `shift` column + old `*_count` columns stay for
-- backward compat with existing data; consumers move to *_ds_count / *_ns_count.

ALTER TABLE idof_entries
  ADD COLUMN IF NOT EXISTS mon_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tue_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS wed_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS thu_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fri_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sat_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sun_ds_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mon_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tue_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS wed_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS thu_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fri_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sat_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sun_ns_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS remarks TEXT NULL;

-- Backfill: route existing single-shift rows into the right side.
UPDATE idof_entries
SET
  mon_ds_count = CASE WHEN shift = 'day'   THEN mon_count ELSE 0 END,
  tue_ds_count = CASE WHEN shift = 'day'   THEN tue_count ELSE 0 END,
  wed_ds_count = CASE WHEN shift = 'day'   THEN wed_count ELSE 0 END,
  thu_ds_count = CASE WHEN shift = 'day'   THEN thu_count ELSE 0 END,
  fri_ds_count = CASE WHEN shift = 'day'   THEN fri_count ELSE 0 END,
  sat_ds_count = CASE WHEN shift = 'day'   THEN sat_count ELSE 0 END,
  sun_ds_count = CASE WHEN shift = 'day'   THEN sun_count ELSE 0 END,
  mon_ns_count = CASE WHEN shift = 'night' THEN mon_count ELSE 0 END,
  tue_ns_count = CASE WHEN shift = 'night' THEN tue_count ELSE 0 END,
  wed_ns_count = CASE WHEN shift = 'night' THEN wed_count ELSE 0 END,
  thu_ns_count = CASE WHEN shift = 'night' THEN thu_count ELSE 0 END,
  fri_ns_count = CASE WHEN shift = 'night' THEN fri_count ELSE 0 END,
  sat_ns_count = CASE WHEN shift = 'night' THEN sat_count ELSE 0 END,
  sun_ns_count = CASE WHEN shift = 'night' THEN sun_count ELSE 0 END
WHERE shift IN ('day', 'night');
