-- The source cleanup retry of an already-voided IAS case, as ONE database function (#3273, review items R1-B1 and R1-B4).
--
-- WHY. lib/ias/correction-actions.ts retried the cleanup of a voided case (a second void, or "Re-open source flag") as app-side writes after an app-side read:
--   R1-B1  the retry read the case as voided, then wrote the source cleanup keyed only by the case id. An Un-void that committed in between left the retry
--          detaching a case that is LIVE again (violation back to pending, link cleared, or the single-post / movement link dropped).
--   R1-B4  the retry's audit row was a second request after the source write (logAuditEvent swallows a failure): the link could be gone with no row saying so.
-- Same fix as reset_biometric_violation_voided_link (20270124140100, 7b): the case row is locked FOR SHARE (a concurrent Un-void UPDATE orders against it) and the
-- cleanup runs only while the case is still voided, and the audit row is written in the same transaction as the cleanup.
--
-- WHAT IT DOES (the port of lib/ias/void-cleanup.ts planVoidCleanup, keyed by the case id, idempotent):
--   single_post_recon      -> delete the single_post_recon_escalations row(s) of the case;
--   biometric_violation    -> a row still 'escalated' to the case goes back to 'pending' with no link; any other row linked to the case (exempt, acknowledged: a
--                             decision a reviewer made after the failed void) keeps its status and loses only the link (R1-B2);
--   a case with a parent movement -> clear guard_movement_reports.rbtd_ias_record_id;  anything else: nothing.
-- It returns the number of rows changed (>= 0), or -1 when the case is not found or is NOT voided (a live case, e.g. an Un-void that committed after the app's read:
-- nothing is changed; the app refuses instead of reporting "nothing to re-open", R2-B2). A voided case with nothing linked returns 0. Exactly one audit_log row
-- (ias_record.void, the action the app wrote, metadata { cleanup_retry, source_type, rows_changed, reason? }) is written, and only when rows changed.
--
-- SERVICE ROLE ONLY (the pattern of publish_biometric_batch): SECURITY INVOKER, empty search_path, EXECUTE revoked from public / anon / authenticated. The app's server
-- action (requireDisciplineEditor first) calls it through the admin client with the signed-in editor's id (p_actor) and the audit context it read (p_audit =
-- { actor_email, actor_role, ip, user_agent }); a missing actor or a p_audit that is not an object is refused (P0001) before anything is written. The audit row's actor_role is NOT
-- taken from p_audit (R3-B2: a failed profile lookup in the app yields 'anonymous' for an administrator): it is derived here from the profile row the Discipline check
-- already reads, in the order of auditActorRole (lib/audit-log.ts): super_admin, department_manager, any other admin-tier role 'admin', supervisor, sa, guard, else
-- 'anonymous' (a discipline_officer-only editor, R2-B4; the label stays inside audit_log.actor_role's allowed set). p_audit.actor_role is ignored, so 'system' needs no
-- special refusal: the actor id is verified against profiles. The ip is cut to 64 characters
-- and sanitised with host(inet) (a malformed one is stored as NULL, never an abort), the user agent to 512. No session role can execute it, so no caller can pick the
-- ip, user agent or actor a row records. Triggers on the written tables: the biometric detach guard (20270124140100, 4b) lets the verified service role through (it is
-- the role the app's void cleanup already wrote as); single_post_recon_escalations has none; the guard_movement_reports guards pass service_role for a non-status write.
--
-- Not a Discipline editor now (inactive, or the right was removed, or never held): 42501 'ias_void_retry_not_discipline_editor', nothing written (R2-B3).
--
-- Recovery: drop function public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text);  (the app then has no retry path: revert its change with it)

-- R2-B3: the function does not trust the app's requireDisciplineEditor alone (an editor whose right was removed between that check and this call would still commit): before
-- the case lock and any write it refuses (42501, constant message) unless p_actor is, NOW, an ACTIVE profile that may edit Discipline: the SQL twin of canEditDiscipline
-- (lib/admin-rbac/access.ts) = super_admin or department_manager, or the legacy discipline_officer role, or the 'discipline' classification AND edit rights on the
-- 'discipline' section (can_edit_admin_section_for: admin tier, no all / write restriction).
--
-- R3-B1 / R4-B1: the check is held, not just made. The call takes the shared advisory key K = hashtextextended('website_leads_edit_right', 0) FIRST (the Website Leads scaffold RPC
-- does the same, 20270116100700): every INSERT or UPDATE of admin_section_restrictions takes K EXCLUSIVELY by statement trigger before it touches a row, so a Discipline all / write
-- restriction (a new row or a changed one) either committed before this call's checks, which then read it, or waits for this transaction. A row lock cannot do that for a new
-- restriction (there is no row to lock yet), which is why K is used. A restriction DELETE only grants the right and needs no order. The actor's profiles row is then read FOR SHARE,
-- BEFORE the case lock, and the test runs on that locked row: a concurrent deactivation or rights change (an UPDATE of the profile) waits for this transaction, so it cannot commit
-- between the check and the cleanup while this call waits on the case lock. Lock order: K, the profile row, the case row. The restriction writer (applyRestrictionBatch: one upsert
-- or delete per statement) takes K and then only restriction rows, never a profile or IAS row, so no cycle forms. As in the Website Leads RPC the ordering relies on READ COMMITTED
-- (each statement after a wait sees what the waited-for writer committed): PostgREST and the app run READ COMMITTED, and the function refuses any other isolation level before it takes K (R5-B1).
-- admin-tier-ok: retry_ias_void_source_cleanup — the role names are canEditDiscipline's own rule (super_admin / department_manager / legacy discipline_officer); the section-edit term goes through can_edit_admin_section_for (admin tier on p_actor's profile); the 'admin' literal is the audit_log.actor_role label (auditActorRole order, tier test via has_admin_tier_role), not a role test
-- active-gate-ok: retry_ias_void_source_cleanup — the actor check requires profiles.status = 'active' on p_actor
create or replace function public.retry_ias_void_source_cleanup(p_ias_id uuid, p_actor uuid, p_audit jsonb, p_reason text)
returns integer
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_ip     text;
  v_ua     text;
  v_src    text;
  v_parent uuid;
  v_voided timestamptz;
  v_n      integer := 0;
  v_k      integer;
  v_may    boolean;
  v_roles  text[];
  v_cls    text[];
  v_role   text;
begin
  -- the audit context, validated BEFORE any write (constant message): no actor or a bad shape is the app's failed session read (its actor_role is ignored, R3-B2)
  if p_actor is null or jsonb_typeof(p_audit) is distinct from 'object' then
    raise exception 'ias_void_retry_bad_context' using errcode = 'P0001';
  end if;
  begin
    v_ip := case when jsonb_typeof(p_audit -> 'ip') = 'string' then host(nullif(btrim(left(p_audit ->> 'ip', 64)), '')::inet) end;
  exception when others then
    v_ip := null;  -- a malformed ip is stored as NULL, never an abort
  end;
  v_ua := case when jsonb_typeof(p_audit -> 'user_agent') = 'string' then left(p_audit ->> 'user_agent', 512) end;

  -- R5-B1: the waits below only refresh the snapshot under READ COMMITTED (same fail-closed guard as website_leads_scaffold_client, taken before the key); PostgREST and the app run READ COMMITTED.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'ias_void_retry_needs_read_committed' using errcode = 'check_violation';
  end if;
  -- R4-B1: the edit-right key first (a restriction writer holds it exclusively), so the statements below read every restriction that committed before they ran
  perform pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));
  -- the actor's active profile is read FOR SHARE, BEFORE the case lock (R3-B1): a concurrent deactivation / rights change waits for this transaction
  select p.roles, p.admin_classifications into v_roles, v_cls
    from public.profiles p where p.id = p_actor and p.status = 'active' for share;
  if not found then
    raise exception 'ias_void_retry_not_discipline_editor' using errcode = '42501';
  end if;

  -- the actor may edit Discipline NOW (canEditDiscipline on the locked profile)
  v_may := v_roles && array['super_admin', 'department_manager']::text[]
           or 'discipline_officer' = any (v_roles)
           or ('discipline' = any (v_cls) and public.can_edit_admin_section_for(p_actor, 'discipline'));
  if not coalesce(v_may, false) then
    raise exception 'ias_void_retry_not_discipline_editor' using errcode = '42501';
  end if;
  -- the audit role, from the locked profile (mirror of auditActorRole, lib/audit-log.ts; same order as biometric_audit_publish)
  v_role := case
    when 'super_admin' = any (coalesce(v_roles, '{}'::text[])) then 'super_admin'
    when coalesce(array_length(v_roles, 1), 0) = 0 then 'anonymous'
    when 'department_manager' = any (v_roles) then 'department_manager'
    when public.has_admin_tier_role(v_roles) then 'admin'
    when 'supervisor' = any (v_roles) then 'supervisor'
    when 'sa' = any (v_roles) then 'sa'
    when 'guard' = any (v_roles) then 'guard'
    else 'anonymous'
  end;

  -- the case row is locked FOR SHARE: a concurrent Un-void (an UPDATE of the row) orders against this read, and the cleanup below sees its committed result (R1-B1)
  select r.source_type, r.parent_movement_id, r.voided_at into v_src, v_parent, v_voided
    from public.ias_records r where r.id = p_ias_id for share;
  if not found or v_voided is null then
    return -1;  -- not voided (or gone): distinct from 0 = voided with nothing linked
  end if;

  if v_src = 'single_post_recon' then
    delete from public.single_post_recon_escalations where ias_id = p_ias_id;
    get diagnostics v_k = row_count;
    v_n := v_n + v_k;
  elsif v_src = 'biometric_violation' then
    update public.biometric_violations set ias_id = null, status = 'pending' where ias_id = p_ias_id and status = 'escalated';
    get diagnostics v_k = row_count;
    v_n := v_n + v_k;
    update public.biometric_violations set ias_id = null where ias_id = p_ias_id;
    get diagnostics v_k = row_count;
    v_n := v_n + v_k;
  elsif v_parent is not null then
    update public.guard_movement_reports set rbtd_ias_record_id = null where rbtd_ias_record_id = p_ias_id;
    get diagnostics v_k = row_count;
    v_n := v_n + v_k;
  end if;

  if v_n > 0 then
    insert into public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    values (clock_timestamp(), p_actor,
            case when jsonb_typeof(p_audit -> 'actor_email') = 'string' then lower(p_audit ->> 'actor_email') end,
            v_role, 'ias_record.void', 'ias_records', p_ias_id::text, v_ip, v_ua,
            jsonb_build_object('cleanup_retry', true, 'source_type', v_src, 'rows_changed', v_n)
              || case when p_reason is not null then jsonb_build_object('reason', p_reason) else '{}'::jsonb end);
  end if;
  return v_n;
end
$fn$;
revoke all on function public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text) to service_role;

-- Postcondition: one overload, service role only, search_path pinned.
do $$
begin
  if (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'retry_ias_void_source_cleanup') <> 1
     or has_function_privilege('anon', 'public.retry_ias_void_source_cleanup(uuid,uuid,jsonb,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.retry_ias_void_source_cleanup(uuid,uuid,jsonb,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.retry_ias_void_source_cleanup(uuid,uuid,jsonb,text)', 'EXECUTE')
     or not exists (select 1 from pg_proc p where p.oid = 'public.retry_ias_void_source_cleanup(uuid,uuid,jsonb,text)'::regprocedure
                      and p.proconfig @> array['search_path=""']) then
    raise exception 'retry_ias_void_source_cleanup: grants or search_path are not as intended';
  end if;
end $$;
