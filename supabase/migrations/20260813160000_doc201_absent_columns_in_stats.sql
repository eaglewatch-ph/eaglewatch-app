-- Backfill doc201_import_batches.stats.absentOptionalColumns from parsed_payload.
--
-- The importer has always recorded which optional columns a 201 export did NOT
-- carry (APE / Chest PA / LESC), but only inside parsed_payload — ~660 KB of
-- parsed rows per batch, far too heavy for a page read. From this deploy on,
-- commitDoc201Import also writes the list into the small `stats` jsonb, which
-- every freshness reader already selects. This copies it across for the
-- batches committed before that.
--
-- Idempotent (skips rows that already have the key) and self-limiting: on a
-- fresh database there are no batches, so it is a no-op — no assertion, no
-- hardcoded ids, nothing for the migration-replay CI to trip over.

UPDATE public.doc201_import_batches
SET stats = jsonb_set(
      COALESCE(stats, '{}'::jsonb),
      '{absentOptionalColumns}',
      parsed_payload -> 'absentOptionalColumns',
      true
    )
WHERE status = 'committed'
  AND parsed_payload ? 'absentOptionalColumns'
  AND jsonb_typeof(parsed_payload -> 'absentOptionalColumns') = 'array'
  AND NOT (COALESCE(stats, '{}'::jsonb) ? 'absentOptionalColumns');

-- Batches whose parsed_payload predates the field (or was cleared) are left
-- WITHOUT the key on purpose. computeDoc201Freshness reads a missing key as
-- "carried everything", which is correct for every export before the
-- 2026-08-12 file that first dropped the two medical columns — writing a
-- literal '[]' here would assert that as fact rather than as a default.
