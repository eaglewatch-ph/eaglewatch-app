-- #2983: revoking a training invite while its login is being created must not leave an active account.
--
-- The invite landing (app/auth/training-invite/route.ts, app/auth/training-code/actions.ts) reads the invite, stamps clicked_at, re-reads it
-- and only then calls Auth's createUser. That insert into auth.users fires handle_new_user / auto_link_account_by_email (20270116150000,
-- 20270119100000), which link the employee and activate the profile BY EMAIL, independent of the invite. A revoke (invite deleted, expired
-- or consumed) that committed between the re-read and the insert still produced a confirmed, linked, active account: the route's final
-- check only withheld the sign-in link.
--
-- Fix: createUser now carries app_metadata.training_invite_id. GoTrue's admin createUser does NOT write app_metadata in the INSERT: in one
-- transaction it INSERTs the row (marker absent, address unconfirmed), UPDATEs raw_app_meta_data (marker present), then UPDATEs
-- email_confirmed_at, which is where on_auth_user_email_confirmed links and activates the account (measured on the local Auth, #2983). So a
-- BEFORE INSERT OR UPDATE OF raw_app_meta_data trigger on auth.users acts whenever the row it is about to write carries the marker: it
-- re-checks that invite in the SAME transaction, under a FOR SHARE row lock, and raises (the whole transaction rolls back, createUser fails,
-- nothing is linked) unless the invite still exists, is unconsumed, is unexpired (classifyInvite: expired means expires_at < now) and was
-- sent to the address being created (lower(trim(sent_to)) = lower(email), the route's own normalisation). On success the marker is
-- stripped, so it never rests in auth.users.raw_app_meta_data (it is not a claim). A second marker-carrying write in the same transaction
-- (Auth rewrites the whole in-memory user) simply re-passes the same check and strips again: after the first strip OLD no longer carries
-- the marker, so the second write is a fresh marker and is re-checked (idempotent). A row without the marker (normal sign-up, Google,
-- admin createUser, every other app_metadata write) is not touched.
--
-- A marker that OLD already carried (the same value) is stripped WITHOUT a re-check. Such a marker can only have been written while this
-- trigger did not exist (e.g. a restore that dropped it, or an out-of-order rollout). By the time any later
-- Auth write carries the whole app_metadata back, that invite is consumed or gone; re-checking it would raise and brick the login.
-- A marker Auth writes fresh inside a createUser transaction is never in OLD (the INSERT row has none, and the first marker UPDATE is
-- stripped here), so it is always checked.
--
-- Correctness does not depend on Auth's statement order: a raise at any point rolls back the whole transaction, the link included. The
-- order only matters for locking: the marker UPDATE (or INSERT) takes the invite lock before the confirm UPDATE reaches
-- handle_user_email_confirmed / handle_new_user, which touch the profile and the employee.
--
-- Revoke vs. create, both orders: a revoke that commits first makes the row vanish or change before this read (READ COMMITTED, a fresh
-- snapshot per statement), so the write refuses; a revoke that is still running holds the row, this read waits for it and then sees the
-- result; a revoke that comes after the share lock waits for this transaction to commit, which is the accepted "equivalent to a click that
-- completed just before it" case the route documents. clock_timestamp(), not now(): the transaction's start time can predate a revoke's
-- own now() that this transaction already sees committed.
--
-- Lock order stays invite -> profile -> employee (20270114100000_invite_link_by_employee.sql, "Lock order"): nothing here locks a profile
-- or employee, and the invite lock is taken before the link triggers run (see above).
--
-- SECURITY DEFINER with a pinned search_path, EXECUTE revoked from PUBLIC, anon and authenticated and granted to nobody else: a trigger
-- function needs no EXECUTE grant at fire time (the privilege is checked when the trigger is created). Additive; the app change ships in
-- the same PR and a createUser without the marker behaves as before.
--
-- ROLLOUT: migration FIRST. Apply on the owner's go and verify the trigger is live (function SECURITY DEFINER + pinned search_path, EXECUTE
-- revoked from PUBLIC/anon/authenticated, trigger BEFORE INSERT OR UPDATE OF raw_app_meta_data on auth.users) BEFORE the PR merges;
-- post-merge auto-apply then skips it as already live. An app-first rollout would leave the revoke-vs-create window open until the
-- migration lands, and an account created in that window stays active.
--
-- The OLD-marker strip branch (above) stays only as a backstop for a marker written while the trigger was missing; it does not make
-- app-first safe.
--
-- NOTE FOR RESTORES / REGION MOVES (20260618032100): triggers on auth.* are not carried by a project snapshot; re-check this one.

CREATE OR REPLACE FUNCTION public.guard_training_invite_user_insert()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id      uuid;
  v_invite  RECORD;
BEGIN
  IF NOT (COALESCE(NEW.raw_app_meta_data, '{}'::jsonb) ? 'training_invite_id') THEN
    RETURN NEW;
  END IF;

  -- already resting in the stored row (written before this trigger existed): drop it, do not re-check an invite that is spent by now
  IF TG_OP = 'UPDATE'
     AND OLD.raw_app_meta_data -> 'training_invite_id' IS NOT DISTINCT FROM NEW.raw_app_meta_data -> 'training_invite_id'
  THEN
    NEW.raw_app_meta_data := NEW.raw_app_meta_data - 'training_invite_id';
    RETURN NEW;
  END IF;

  -- a marker that is not a UUID string is a bug or a forgery: refuse like a dead invite
  BEGIN
    v_id := (NEW.raw_app_meta_data ->> 'training_invite_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'training invite is not valid';
  END;

  SELECT consumed_at, expires_at, sent_to
    INTO v_invite
    FROM public.training_invites
   WHERE id = v_id
     FOR SHARE;

  IF NOT FOUND
     OR v_invite.consumed_at IS NOT NULL
     OR v_invite.expires_at < clock_timestamp()
     OR lower(btrim(COALESCE(v_invite.sent_to, ''))) IS DISTINCT FROM lower(COALESCE(NEW.email, ''))
     OR COALESCE(NEW.email, '') = ''
  THEN
    RAISE EXCEPTION 'training invite is not valid';
  END IF;

  NEW.raw_app_meta_data := NEW.raw_app_meta_data - 'training_invite_id';
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_training_invite_user_insert() FROM PUBLIC, anon, authenticated;

DO $do$
BEGIN
  DROP TRIGGER IF EXISTS guard_training_invite_user_insert ON auth.users;
END
$do$;

CREATE TRIGGER guard_training_invite_user_insert
  BEFORE INSERT OR UPDATE OF raw_app_meta_data ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_training_invite_user_insert();
