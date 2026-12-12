-- 20261012100100_notifications_insert_hardening.sql
-- Store-shift follow-ups 4, Task 2. Two holes in the per-user `notifications` table:
--   1. Policy "authenticated_insert" (20260518100500) + table-level INSERT let ANY signed-in user insert ANY
--      notification kind for ANY recipient (a raw PostgREST POST with their own token: a forged "your VL was approved"
--      or a flood in someone else's bell). Its only app caller was the DAR shortfall alert in lib/dar/submit-core.ts,
--      which now inserts through the service-role client (lib/dar/shortfall-notify.ts).
--   2. "own_notifications_update" let a recipient rewrite kind / payload / created_at (not recipient_id: USING doubled as
--      the check) of their own row. The app only ever sets read_at (markRead / markAllRead / markManyRead,
--      unified-read-actions). A column GRANT is no help (authenticated holds table-level UPDATE), hence a trigger.
--
-- ROLLOUT ORDER: apply this migration ONLY AFTER the PR's deploy is live, and a few minutes after that (so in-flight
-- DAR submits on the old build finish). The new DAR sender uses the service role and works under the old policy, so
-- deploy-then-revoke has no gap; revoke-then-deploy would silently drop shortfall alerts.
--
-- Inventory before writing (every `.from('notifications')` insert / update / delete in app, lib and components, traced to the
-- client that reaches THAT call, following helper parameters to every caller; plus the replayed catalog): the only
-- session-client (cookie / browser) writes were (1) the DAR shortfall insert in lib/dar/submit-core.ts, now the service
-- role (lib/dar/shortfall-notify.ts); (2) the LEGACY (non-registry) branches of fireMovementNotification and
-- fireFilerMovementNotification in lib/movements/notifications.ts, now the service role too (the registry branches
-- already were); (3) the read_at updates of the bell (app/dashboard/notifications/actions.ts, lib/notifications/
-- unified-read-actions.ts), which stay on the session and are the one write this migration still allows. Every other
-- writer uses the service role (admin client, or the client withCronHealth hands a cron). The only SQL function that
-- writes the table is send_dq_confirm_post (SECURITY DEFINER, owner postgres: unaffected). No session-client DELETE
-- exists. e2e fixtures use the service role. Rows are never deleted by a session role, so DELETE is revoked too (no
-- policy admitted it anyway).
--
-- The guard is SECURITY INVOKER and keys on current_user, the same deliberate choice (and reasoning) as
-- detachments_guard_sa_columns in 20261010090000: for a raw PostgREST write current_user is 'authenticated' (or
-- 'anon', closed as defence in depth; anon holds no grant), for service_role, crons, migrations and EVERY SECURITY
-- DEFINER function it is something else, so those pass untouched. It sits beside trg_notifications_guard_dq_confirm_post
-- (BEFORE INSERT OR UPDATE OF kind); the two do not interact (a kind change by a session role is refused by either).
--
-- ROLLBACK, for an APP rollback after this was applied (owner's go). A revoked grant is not brought back by a policy,
-- so BOTH halves the old sender needs are restored, and the policy is NARROW (never the old unrestricted one):
--   GRANT INSERT ON public.notifications TO authenticated;
--   DROP POLICY IF EXISTS "authenticated_insert" ON public.notifications;
--   CREATE POLICY "authenticated_insert" ON public.notifications
--     FOR INSERT TO authenticated
--     WITH CHECK ((SELECT is_active_user()) AND kind = 'dar.idof_shortfall');
-- Once the app is forward again, RE-HARDEN by re-running the forward DO block below (its DROP POLICY IF EXISTS and
-- REVOKE are idempotent and remove the narrow policy and the grant). The update guard needs no rollback of its own;
-- full removal (restores today's state exactly, owner's go only):
--   DROP TRIGGER trg_notifications_guard_user_columns ON public.notifications;
--   DROP FUNCTION public.notifications_guard_user_columns();
--   (and re-create the original policy / grants of 20260518100500 / 20260518100300 if ever wanted again; not advised.)
-- supabase/tests/notifications_insert_hardening.test.sql runs the rollback block and the forward block inside its
-- own transaction, so this text and that test must stay in step.

-- Step 1 of the forward block: the update guard FUNCTION (function DDL takes no table lock; the trigger that uses it is bound in step 2).
CREATE OR REPLACE FUNCTION public.notifications_guard_user_columns()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allowed constant text[] := ARRAY['read_at'];
BEGIN
  -- service_role, crons/migrations and every SECURITY DEFINER function pass; a signed-in ('authenticated') or
  -- anonymous ('anon') caller is judged below (fail closed).
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - v_allowed) IS DISTINCT FROM (to_jsonb(OLD) - v_allowed) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'A notification''s recipient may only change its read state.';
  END IF;
  RETURN NEW;
END
$$;

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
REVOKE ALL ON FUNCTION public.notifications_guard_user_columns() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notifications_guard_user_columns() TO service_role;

-- Step 2 of the forward block: every statement that locks the live table, in ONE DO block. Why a DO block: lock_timeout
-- must be set INSIDE it (a top-level SET LOCAL is a no-op when the file is applied statement by statement, and the same
-- block is the one statement a runner cannot split). Without it a long holder at apply time would queue this DDL, and every
-- bell / unread-count read behind it, under the ACCESS EXCLUSIVE it waits for. Each lock waits at most 5 s; IF IT TIMES OUT
-- NOTHING APPLIED (the block is one statement, so it rolls back whole): re-apply in a quiet minute. Every statement is
-- idempotent, so re-applying the whole file is safe. Precedent: the cutover block of 20261010090100_dq_notify_claims.sql.
DO $forward$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- part 1: no session role inserts or deletes.
  DROP POLICY IF EXISTS "authenticated_insert" ON public.notifications;
  REVOKE INSERT, DELETE ON public.notifications FROM authenticated;

  -- part 2: explicit check on the recipient's own-row UPDATE. Same USING as before (it was the implicit check); WITH CHECK
  -- is stated so a future edit of USING cannot silently loosen what a row may become. ALTER (not DROP + CREATE): atomic,
  -- so no instant exists in which the policy is missing and mark-as-read finds 0 rows.
  ALTER POLICY "own_notifications_update" ON public.notifications
    USING ((SELECT is_active_user()) AND (SELECT auth.uid()) = recipient_id)
    WITH CHECK ((SELECT is_active_user()) AND recipient_id = (SELECT auth.uid()));

  -- part 3: bind the update guard (CREATE OR REPLACE keeps the lock at SHARE ROW EXCLUSIVE; DROP + CREATE would take ACCESS
  -- EXCLUSIVE and block every read).
  CREATE OR REPLACE TRIGGER trg_notifications_guard_user_columns
    BEFORE UPDATE ON public.notifications
    FOR EACH ROW EXECUTE FUNCTION public.notifications_guard_user_columns();
END
$forward$;
