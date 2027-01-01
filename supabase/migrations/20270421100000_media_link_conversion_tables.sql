-- One stored form for photo and video links: the tables of the conversion of the links already saved.
--
--   media_link_conversions           one row per converted column of a record: the value before and after. It is the way back.
--   media_link_cleanup_lists         one row per list of unused files TAKEN ('before', 'after'), so a list of 0 names is still taken.
--   media_link_cleanup_candidates    the names of each list.
--
-- All three are reached by the service role only (RLS on, no policy). ONE transaction (SET LOCAL lock_timeout = '2s').
-- Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

-- table-grant-ok: media_link_conversions — reached only by the service role through the conversion functions; no session role
CREATE TABLE IF NOT EXISTS public.media_link_conversions (
  table_name   text NOT NULL,
  column_name  text NOT NULL,
  row_id       uuid NOT NULL,
  old_value    jsonb NOT NULL,
  new_value    jsonb NOT NULL,
  run_id       uuid NOT NULL,
  converted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (table_name, column_name, row_id)
);

-- table-grant-ok: media_link_cleanup_lists — reached only by the service role through the conversion functions; no session role
CREATE TABLE IF NOT EXISTS public.media_link_cleanup_lists (
  label    text PRIMARY KEY CHECK (label IN ('before', 'after')),
  taken_at timestamptz NOT NULL DEFAULT now(),
  names    integer NOT NULL
);

-- table-grant-ok: media_link_cleanup_candidates — reached only by the service role through the conversion functions; no session role
CREATE TABLE IF NOT EXISTS public.media_link_cleanup_candidates (
  label      text NOT NULL REFERENCES public.media_link_cleanup_lists (label),
  bucket     text NOT NULL,
  name       text NOT NULL,
  created_at timestamptz,
  PRIMARY KEY (label, bucket, name)
);

ALTER TABLE public.media_link_conversions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_link_cleanup_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_link_cleanup_candidates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.media_link_conversions, public.media_link_cleanup_lists, public.media_link_cleanup_candidates FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.media_link_conversions, public.media_link_cleanup_lists, public.media_link_cleanup_candidates TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_link_conversion_tables$
DECLARE
  t text;
  v_oid oid;
  problems text[] := ARRAY[]::text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['media_link_conversions', 'media_link_cleanup_lists', 'media_link_cleanup_candidates'] LOOP
    v_oid := ('public.' || t)::regclass;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_oid) THEN
      problems := problems || format('%s has no row level security', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = v_oid) THEN
      problems := problems || format('%s has a policy', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                WHERE c.oid = v_oid AND x.grantee NOT IN (c.relowner, 'service_role'::regrole)) THEN
      problems := problems || format('%s is granted to a role other than its owner and service_role', t);
    END IF;
    IF NOT has_table_privilege('service_role', v_oid, 'SELECT, INSERT, UPDATE, DELETE') THEN
      problems := problems || format('service_role cannot use %s', t);
    END IF;
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_conversion_tables problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_conversion_tables$;
