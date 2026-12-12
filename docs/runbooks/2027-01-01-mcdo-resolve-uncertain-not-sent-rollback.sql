-- docs/runbooks/2027-01-01-mcdo-resolve-uncertain-not-sent-rollback.sql
-- ROLLBACK of supabase/migrations/20270101100100_mcdo_resolve_uncertain_not_sent.sql. OWNER-RUN ONLY, on the owner's go; dry-run first inside `begin; <this file's body>; rollback;`.
-- Never `supabase db push`.
-- Drops the new function. Roll the app back FIRST (the app's "NOT in the form" resolve calls it); until then that action answers the fixed retry text.
-- Safe at any time otherwise: nothing else depends on it.
-- Verify after: select count(*) from pg_proc where proname = 'mcdo_resolve_uncertain_not_sent' (0).

begin;

drop function if exists public.mcdo_resolve_uncertain_not_sent(uuid, integer, boolean, uuid, uuid, text);

commit;
