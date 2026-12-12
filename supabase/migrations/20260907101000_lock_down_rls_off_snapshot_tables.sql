-- 20260907101000_lock_down_rls_off_snapshot_tables.sql
--
-- The table/view/matview half of the sweep that 20260907100000 did for
-- functions. Same root cause: this database carries a pg_default_acl entry that
-- GRANTs the full DML set to `anon` and `authenticated` on every new object in
-- `public`. For a normal application table that is harmless, because RLS is what
-- actually decides the rows — every one of the ~200 such tables has RLS on and
-- policies behind it.
--
-- Three do not. These were created by hand on production during one-off data
-- repairs (a `snapped_at` restore point before the 2026-08-26 IDOF/window sweep,
-- and the before-image capture for the incident-date timezone backfill). Created
-- outside migration discipline, they never got the ALTER TABLE ... ENABLE ROW
-- LEVEL SECURITY that the repo's own tables get, so the default GRANT was the
-- only thing standing, and it grants rather than denies.
--
-- Verified at the wire against production with the public anon key before this
-- migration:
--   GET  /rest/v1/_snap_20260826_sweep_idof?select=*&limit=1          -> 200 + rows
--   GET  /rest/v1/_snap_20260826_sweep_win?select=*&limit=1           -> 200 + rows
--   GET  /rest/v1/incident_date_tz_backfill_snapshot?select=*&limit=1 -> 200 + rows
--   POST /rest/v1/<each> with an unknown column -> 400 PGRST204 (column not
--        found), i.e. the request got past the privilege check to column
--        resolution — anon holds INSERT, not just SELECT.
-- That last one is the sharp end: `incident_date_tz_backfill_snapshot` holds
-- 6,644 before-images and is the restore path if that backfill ever has to be
-- undone. Anyone with the key that ships in the browser bundle could have
-- deleted it.
--
-- This migration only takes privileges away and turns RLS on. It deliberately
-- does NOT drop the tables: they are restore points, and whether they have
-- outlived their usefulness is the owner's call, not a security fix's.
--
-- With RLS enabled and no policies, anon and authenticated see zero rows and can
-- write nothing, while `service_role` and `postgres` still have full access
-- (both bypass RLS) so any future restore still works.
--
-- Guarded on to_regclass so a fresh `supabase db reset` replays cleanly: no
-- migration in this repo creates these tables, so they do not exist locally.

DO $$
DECLARE
  t    text;
  reg  regclass;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public._snap_20260826_sweep_idof',
    'public._snap_20260826_sweep_win',
    'public.incident_date_tz_backfill_snapshot'
  ] LOOP
    reg := to_regclass(t);
    IF reg IS NULL THEN
      RAISE NOTICE 'skip % (prod-only table, absent here)', t;
      CONTINUE;
    END IF;

    EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated', reg);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', reg);
    EXECUTE format('GRANT ALL ON TABLE %s TO service_role', reg);

    -- Fail loudly rather than silently shipping a no-op.
    IF has_table_privilege('anon', reg, 'SELECT')
       OR has_table_privilege('anon', reg, 'INSERT')
       OR has_table_privilege('anon', reg, 'UPDATE')
       OR has_table_privilege('anon', reg, 'DELETE') THEN
      RAISE EXCEPTION 'anon still holds a privilege on %', t;
    END IF;
    IF has_table_privilege('authenticated', reg, 'SELECT')
       OR has_table_privilege('authenticated', reg, 'INSERT')
       OR has_table_privilege('authenticated', reg, 'UPDATE')
       OR has_table_privilege('authenticated', reg, 'DELETE') THEN
      RAISE EXCEPTION 'authenticated still holds a privilege on %', t;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = reg) THEN
      RAISE EXCEPTION 'RLS is still off on %', t;
    END IF;
    IF NOT has_table_privilege('service_role', reg, 'SELECT') THEN
      RAISE EXCEPTION 'service_role lost SELECT on % — restore path broken', t;
    END IF;
  END LOOP;
END $$;
