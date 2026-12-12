-- Restore the on_auth_user_created trigger on auth.users.
--
-- INCIDENT (2026-06-18): every new login created on/after the 2026-06-15
-- Mumbai -> Singapore region migration was stuck on /profile-setup — clicking
-- "Submit for review" silently returned to the same form. Root cause: the
-- region migration was performed via a project RESTORE (snapshot / db dump),
-- which brings over the `public` schema (incl. the public.handle_new_user()
-- function) but NOT user-defined triggers on the Supabase-managed `auth.users`
-- table. With the trigger gone, no profiles row was auto-created on signup, so
-- every onboarding write keyed on `WHERE id = auth.uid()` hit 0 rows
-- (submit_profile_setup never set profile_form_submitted_at;
-- link_profile_via_guard_code's profile UPDATE was a no-op yet still returned
-- 'linked') and middleware bounced the user back to the form.
--
-- This trigger is identical to the one originally created in 001_foundation.sql,
-- so a from-zero migration replay (local / e2e CI) was never affected — only the
-- restored prod DB. Recreated here (idempotent) so local and remote migration
-- histories stay in sync and the fix is tracked in version control. Already
-- applied to live prod on 2026-06-18 (remote version 20260618032100).
--
-- NOTE FOR FUTURE RESTORES / REGION MOVES: after any project restore, re-verify
-- triggers on auth.* tables — they are NOT carried by the snapshot. Check with:
--   select tgname from pg_trigger t join pg_class c on c.oid=t.tgrelid
--   where c.relname='users' and not t.tgisinternal;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
