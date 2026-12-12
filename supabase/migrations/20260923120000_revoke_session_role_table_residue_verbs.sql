-- 20260923120000_revoke_session_role_table_residue_verbs.sql
--
-- Take TRUNCATE / REFERENCES / TRIGGER / MAINTAIN off every table in `public`
-- for the session roles, leaving SELECT / INSERT / UPDATE / DELETE exactly as
-- they are.
--
-- WHY. Measured on prod 2026-09-23: 189 tables carried `authenticated` holding
-- all eight table verbs (`arwdDxtm`). Every table created after 2026-09-07 —
-- detachment_post_proposals, detachment_post_proposal_items,
-- dtr_source_conflicts — holds the four DML verbs exactly, so the other four are
-- residue of the pre-2026-09-07 default ACL, which granted ALL, not an intent any
-- migration states. This is the table half of what 20260922120000 did for views.
--
-- SEVERITY. None of the four is reachable through the Data API today: PostgREST
-- issues none of them, and the only REFRESH / LOCK / TRUNCATE in any function
-- body in `public` is refresh_consecutive_streaks, which is SECURITY DEFINER,
-- owned by postgres and not executable by authenticated. But TRUNCATE is the one
-- table verb RLS does not gate, and TRIGGER lets the holder attach code to the
-- table, so a signed-in session holding them is one invoker function away from
-- a live surface nothing would notice. This is an unintended-surface cleanup,
-- not the closing of a live exploit.
--
-- HOW. The verbs to take are DERIVED from the catalog as "anything outside the
-- allowlist", not spelled as the four found today. The allowlist is the same one
-- the guard enforces (TABLE_ALLOWED_PRIVILEGES in
-- scripts/lib/relation-grant-invariant.mjs); a verb added by a future Postgres
-- major is taken too, and no REVOKE names a verb this server does not know.
-- Tables, partitioned tables and foreign tables only — views belong to
-- 20260922120000, and sequences to the sequence arm and its one EXCEPTIONS entry.
-- PUBLIC is included because a grant to PUBLIC reaches both session roles.
--
-- service_role and the owner are deliberately NOT touched.
--
-- 🔑 The verify block asserts BOTH directions, as 20260922120000's does: no
-- residue left, AND the four DML verbs held on exactly the same relations as
-- before. "Nothing outside the allowlist" is satisfied perfectly by a REVOKE that
-- overshot and took SELECT, which would 42501 every page of the app.

BEGIN;

DO $revoke$
DECLARE
  allowed CONSTANT text[] := array['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
  dml_before bigint;
  dml_after bigint;
  offender text;
  target record;
  revoked int := 0;
BEGIN
  -- Table-level and column-level alike: a column REVOKE is not issued here, but
  -- a table-level REVOKE also clears the same verb on every column, so the count
  -- has to see columns to prove the DML half survived.
  SELECT count(*) INTO dml_before
  FROM (
    SELECT DISTINCT c.oid, pg_get_userbyid(a.grantee) AS grantee_name, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND a.privilege_type = ANY (allowed)
    UNION
    SELECT DISTINCT c.oid, pg_get_userbyid(a.grantee) || '.' || att.attname, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND a.privilege_type = ANY (allowed)
  ) s;

  FOR target IN
    SELECT DISTINCT c.relname, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND NOT (a.privilege_type = ANY (allowed))
    ORDER BY 1, 2
  LOOP
    EXECUTE format('REVOKE %s ON TABLE public.%I FROM PUBLIC, anon, authenticated',
                   target.privilege_type, target.relname);
    revoked := revoked + 1;
  END LOOP;

  RAISE NOTICE '20260923120000: revoked % (table, verb) pairs from the session roles', revoked;

  -- Direction 1: nothing outside the allowlist remains, table- or column-level.
  SELECT string_agg(DISTINCT format('%s (%s)', s.relname, s.privilege_type), ', ')
    INTO offender
  FROM (
    SELECT c.relname, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND NOT (a.privilege_type = ANY (allowed))
    UNION ALL
    SELECT c.relname, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND NOT (a.privilege_type = ANY (allowed))
  ) s;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'table verb residue remains after the revoke: %', offender;
  END IF;

  -- Direction 2: the DML the app runs on is untouched, pair for pair.
  SELECT count(*) INTO dml_after
  FROM (
    SELECT DISTINCT c.oid, pg_get_userbyid(a.grantee) AS grantee_name, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND a.privilege_type = ANY (allowed)
    UNION
    SELECT DISTINCT c.oid, pg_get_userbyid(a.grantee) || '.' || att.attname, a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'f')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
      AND a.privilege_type = ANY (allowed)
  ) s;
  IF dml_after <> dml_before THEN
    RAISE EXCEPTION 'the revoke changed the session roles'' DML grants: % (table/column, verb) pairs before, % after — it overshot the allowlist',
      dml_before, dml_after;
  END IF;
END;
$revoke$;

COMMIT;
