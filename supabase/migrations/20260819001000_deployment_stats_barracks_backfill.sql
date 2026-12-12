-- GENERATED FILE — do not hand-edit.
-- Regenerate with: node scripts/generate-sheet-stats-backfill.mjs
-- Source: scripts/fixtures/daily-report-sheet-2026.csv
--         ("Daily Report Computation - 2026", the sheet this page replaces)
--
-- Repair for the 2026-08-18 zero-row audit: barracks_occupancy is the one
-- "sheet-covered" metric that really was encoded — but only from
-- 2026-07-08 to 2026-08-13, entirely AFTER the Jan–Apr window the main
-- sheet backfill (20260817130000) covers, so that backfill correctly wrote
-- nothing for it. 40 rows across 23 days, dims: room_1234_ds, room_1234_ns, room_1567_ds, room_1567_ns.
-- (The other two zero-row metrics — accessibility_category and hr_backout —
-- were NEVER filled in the sheet; their registry entries were corrected
-- instead of inventing data.)
--
-- EDITED 2026-10-14 (#1455): the four dim keys were renamed from the room
-- hosts' names to room-group + shift keys. Production was loaded with the
-- old keys and is renamed by 20261014120000; this file's text no longer
-- matches what was applied there.
--
-- Static data with ON CONFLICT DO NOTHING, so it replays cleanly from an
-- empty database in e2e CI and is idempotent against the live DB.
-- replay-ok: static INSERTs only — no prod-keyed ids, no assertions.

INSERT INTO public.deployment_stat_daily (day, metric_key, dim, value, source) VALUES
  ('2026-07-08'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-14'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-16'::date, 'barracks_occupancy', 'room_1234_ns', 1, 'sheet'),
  ('2026-07-17'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-20'::date, 'barracks_occupancy', 'room_1234_ns', 1, 'sheet'),
  ('2026-07-20'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-21'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-21'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-22'::date, 'barracks_occupancy', 'room_1234_ns', 1, 'sheet'),
  ('2026-07-22'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-23'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-23'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-24'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-24'::date, 'barracks_occupancy', 'room_1234_ns', 1, 'sheet'),
  ('2026-07-24'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-24'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-27'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-27'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-28'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-28'::date, 'barracks_occupancy', 'room_1234_ns', 1, 'sheet'),
  ('2026-07-28'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-29'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-29'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-30'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-30'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-07-31'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-07-31'::date, 'barracks_occupancy', 'room_1567_ds', 1, 'sheet'),
  ('2026-07-31'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-03'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-08-03'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-04'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-05'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-06'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-07'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-10'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-11'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-08-11'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-12'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet'),
  ('2026-08-13'::date, 'barracks_occupancy', 'room_1234_ds', 1, 'sheet'),
  ('2026-08-13'::date, 'barracks_occupancy', 'room_1567_ns', 1, 'sheet')
ON CONFLICT (day, metric_key, dim, source) DO NOTHING;
