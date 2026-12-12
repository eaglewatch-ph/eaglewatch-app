-- #2910 (closes the gap #2830 / PR #2909 left): resignation_actor() read auth.uid() bare. auth.uid() casts the JWT `sub` claim to uuid and raises
-- 22P02 (invalid_text_representation) when it is not one, so every employees.status UPDATE that crosses the terminal boundary
-- (tr_employees_resignation_epoch -> employees_resignation_epoch -> resignation_actor(), e.g. on_duty -> resigned and resigned -> on_duty) aborted the whole
-- statement in a session carrying such a claim; edr_resignation_reconcile (insert / delete / update of a register row) and resignation_tag_reconcile
-- (COALESCE(p_actor, resignation_actor())) call it too. A sub that is not a uuid is now treated as "no signed-in user": the actor falls through to the
-- ew.actor setting, then the system actor, exactly as for a session with no claims, so the result is still never NULL (callers write it to
-- non_conforming_tags.tagged_by / resolved_by). Only invalid_text_representation is caught, and only around auth.uid(); the ew.actor cast is unchanged
-- (the wrapper only ever sets a uuid there). Same guarded-cast pattern as 20270116100300_employees_status_audit_bad_sub.sql. LANGUAGE sql becomes
-- plpgsql to hold the handler; RETURNS uuid, VOLATILE, search_path = public and SECURITY INVOKER are unchanged. CREATE OR REPLACE keeps the ACL, so no
-- grant change is needed: the function stays closed to PUBLIC / anon / authenticated / service_role (REVOKE in 20270108100300_resignation_filing.sql).
CREATE OR REPLACE FUNCTION public.resignation_actor()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = public
AS $$
DECLARE
  v_uid uuid;
BEGIN
  BEGIN
    v_uid := auth.uid();
  EXCEPTION WHEN invalid_text_representation THEN
    v_uid := NULL;
  END;
  RETURN COALESCE(v_uid, NULLIF(current_setting('ew.actor', true), '')::uuid, '00000000-0000-0000-0000-0000000005a5'::uuid);
END;
$$;
