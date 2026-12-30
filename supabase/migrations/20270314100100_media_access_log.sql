-- media_access_log: one row per authorised photo request; the route that writes it ships separately, so nothing writes it yet.
--
-- request_id is made once per request and is UNIQUE, so a writer that retries after a lost acknowledgement never records a request twice.
-- No foreign key on purpose: the trail outlives an account. No session role reaches the table (RLS on, no policy, no grant); the service role
-- reads, appends and prunes (the nightly clean-up job deletes rows older than 180 days). Nothing may rewrite a row.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Replay-safe: CREATE ... IF NOT EXISTS, grants restated, the postcondition re-checks the effect.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS public.media_access_log (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id      uuid        NOT NULL UNIQUE,
  user_id         uuid        NOT NULL,
  impersonator_id uuid,
  bucket          text        NOT NULL CONSTRAINT media_access_log_bucket_check CHECK (bucket IN ('photos', 'videos')),
  object_name     text        NOT NULL,
  at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_access_log_at_idx ON public.media_access_log (at);
CREATE INDEX IF NOT EXISTS media_access_log_object_at_idx ON public.media_access_log (object_name, at);

ALTER TABLE public.media_access_log ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: media_access_log: sessions and anon hold nothing and there is no policy (the trail names who opened which photo); service_role holds SELECT, INSERT and DELETE (the 180-day prune) and no UPDATE.
REVOKE ALL ON public.media_access_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.media_access_log TO service_role;
-- an identity column needs no sequence privilege to insert: close the sequence explicitly.
REVOKE ALL ON SEQUENCE public.media_access_log_id_seq FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.media_access_log IS
  'One row per authorised photo or video request: who (user_id, and impersonator_id for a view-as session), which object (bucket, object_name), when. request_id is unique per request. No session role may touch it; service_role SELECT, INSERT, DELETE. Rows older than 180 days are pruned by the nightly clean-up job.';

DO $verify_media_access_log$
DECLARE
  v_tbl oid := 'public.media_access_log'::regclass;
  v_role text;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = v_tbl AND relrowsecurity) THEN
    problems := problems || 'RLS is not enabled on media_access_log'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'media_access_log') THEN
    problems := problems || 'media_access_log has a policy (it must admit nobody)'::text;
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_table_privilege(v_role, v_tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(v_role, v_tbl, 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_sequence_privilege(v_role, 'public.media_access_log_id_seq', 'USAGE, SELECT, UPDATE') THEN
      problems := problems || (v_role || ' holds a privilege on media_access_log or its sequence')::text;
    END IF;
  END LOOP;
  IF NOT (has_table_privilege('service_role', v_tbl, 'SELECT') AND has_table_privilege('service_role', v_tbl, 'INSERT')
          AND has_table_privilege('service_role', v_tbl, 'DELETE')) THEN
    problems := problems || 'service_role lacks SELECT, INSERT or DELETE on media_access_log'::text;
  END IF;
  IF has_table_privilege('service_role', v_tbl, 'UPDATE, TRUNCATE, REFERENCES, TRIGGER') THEN
    problems := problems || 'service_role holds more than SELECT, INSERT, DELETE on media_access_log'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                  WHERE i.indrelid = v_tbl AND i.indisunique AND i.indnatts = 1 AND a.attname = 'request_id') THEN
    problems := problems || 'media_access_log.request_id is not unique'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_access_log problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_access_log$;
