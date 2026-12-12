-- supabase/migrations/20261020100101_sa_soundoffs_revoke_session_writes.sql
--
-- SA sound-off guards, migration D-b (plan docs/superpowers/plans/2026-10-19-sa-soundoff-guards-plan.md, rev 4, "Migration D-b").
--
-- Session clients (role `authenticated`) lose UPDATE and DELETE on public.sa_soundoffs. Every SA sound-off edit / retag / Trash now goes
-- through the locked service-role functions of D-a (edit_sa_soundoff_guarded, retag_sa_soundoff_pair_guarded, trash_own_sa_soundoffs_guarded),
-- so a direct session-client UPDATE / DELETE can only be an old-app write or a bug. SELECT and INSERT stay (the Start / End / day-off
-- insert path keeps its RLS policy and the D-a insert trigger).
--
-- ORDER: apply this AFTER the app deploy that uses the D-a functions is live, and only with the owner's go. Applied before the deploy, the
-- OLD Edit / Trash would fail with a permission error (closed, not silent).
-- The UPDATE / DELETE policies are KEPT on purpose: without the privilege they are inert, and a rollback then needs the GRANT only,
-- no policy rebuild.
-- ROLLBACK (owner-run, restores the pre-D-b behaviour exactly):
--     GRANT UPDATE, DELETE ON public.sa_soundoffs TO authenticated;
-- RI cascades (employees ON DELETE CASCADE) run as the table owner and are unaffected. service_role keeps its grants (the D-a functions
-- and the 4a apply / merge paths write as service_role; the D-a freeze trigger still guards them).
-- anon holds nothing on this table since 20260910100000; the revoke names it too so the end state does not depend on that history.

-- BEGIN SA SOUNDOFFS REVOKE
REVOKE UPDATE, DELETE ON public.sa_soundoffs FROM authenticated, anon;

DO $post$
BEGIN
  IF has_table_privilege('authenticated', 'public.sa_soundoffs', 'UPDATE') THEN
    RAISE EXCEPTION 'sa_soundoffs: authenticated still holds UPDATE';
  END IF;
  IF has_table_privilege('authenticated', 'public.sa_soundoffs', 'DELETE') THEN
    RAISE EXCEPTION 'sa_soundoffs: authenticated still holds DELETE';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_soundoffs', 'SELECT') THEN
    RAISE EXCEPTION 'sa_soundoffs: authenticated lost SELECT';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_soundoffs', 'INSERT') THEN
    RAISE EXCEPTION 'sa_soundoffs: authenticated lost INSERT';
  END IF;
  IF has_table_privilege('anon', 'public.sa_soundoffs', 'UPDATE') OR has_table_privilege('anon', 'public.sa_soundoffs', 'DELETE') THEN
    RAISE EXCEPTION 'sa_soundoffs: anon holds UPDATE or DELETE';
  END IF;
  -- the policies stay (inert without the privilege): a rollback is the GRANT alone
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND cmd IN ('UPDATE', 'DELETE')) <> 2 THEN
    RAISE EXCEPTION 'sa_soundoffs: expected the UPDATE and DELETE policies to be kept';
  END IF;
END
$post$;
-- END SA SOUNDOFFS REVOKE
