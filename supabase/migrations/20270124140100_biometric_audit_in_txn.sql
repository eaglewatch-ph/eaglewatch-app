-- The biometrics review page's two activity-log events are written IN THE TRANSACTION that makes the change (#3287, #3289, #3290).
--
-- WHY. publishViolations and createIASFromBioViolation wrote their audit row from the app AFTER the database step, so a lost connection
-- dropped or mis-credited it:
--   #3287  the publish RPC's response was lost, the re-read saw 'ready' while the publish transaction was still running, the app reported
--          failure and skipped the audit; the publish then committed: a published batch with no biometric.publish_batch event.
--   #3289  reviewer A's RPC never reached the database, reviewer B published, A's re-read saw 'published' and logged a SECOND publish
--          event under A.
--   #3290  the escalate link UPDATE committed, its response was lost, the verification read failed and the action returned early with no
--          biometric.escalate_to_ias event; a retry saw ias_id set and returned success without one.
-- Only the transaction that makes the change knows it was ITS change. Same fix as 20270116100000_self_link_audit_in_txn.sql, done as
-- AFTER UPDATE triggers that call SECURITY DEFINER functions (audit_log is deny-all to session roles: no write policy, so only a definer
-- function can insert, the repo's sanctioned pattern; the policies are NOT widened):
--   1. biometric_import_batches, AFTER UPDATE OF status, when status becomes 'published' from anything else: ONE row
--      biometric.publish_batch / biometric_import_batch / <batch id>, metadata {}.
--   2. biometric_violations, AFTER UPDATE OF ias_id, when ias_id goes from NULL to a case: ONE row biometric.escalate_to_ias /
--      biometric_violation / <violation id>, metadata { ias_id, blotter_case_no } (the case's blotter number). A re-escalation attempt
--      (ias_id already set, or changed between two cases) and a link that matched no row write nothing.
-- The strings and metadata equal what the app wrote (AUDIT_ACTIONS.biometric.publish / .escalate_ias in lib/audit-log.ts).
--
-- ACTOR. The row names the actor of the publish / link function (below) when the change came through it, else auth.uid() of the transaction.
-- actor_email = the profile / auth email, lower-cased; actor_role = the SQL mirror of auditActorRole() (lib/audit-log.ts) over the profile's roles,
-- both read from the ACTOR'S PROFILE here, never taken from the caller. No actor (service role without the function, cron, a migration, a JWT sub
-- that is not a uuid) = actor_id NULL, actor_email NULL, actor_role 'system'. created_at = clock_timestamp().
-- FAIL CLOSED: the only exception handler is the uid read (invalid_text_representation, as 20270116100300_employees_status_audit_bad_sub.sql);
-- an audit insert failure rolls the publish / the link back.
--
-- THE TWO FUNCTIONS ARE SERVICE-ROLE ONLY (R2-B5, the pattern of mcdo_import_commit, 20270122110200). A trigger cannot see the request headers, so
-- the app's server action reads the request's ip and user agent (readClientHints) and passes them, with the signed-in admin's id, to
--   * publish_biometric_batch(p_batch_id, p_actor, p_audit)
--   * link_biometric_violation_ias(p_violation_id, p_ias_id, p_actor, p_audit)
-- through the service-role client. p_audit = { actor_email, actor_role, ip, user_agent }: a bad shape or an 'anonymous' / 'system' role is refused
-- (P0001) before anything is written (the app refuses first, as the McDonald's commit does). The row's email and role come from p_actor's profile,
-- so actor_email / actor_role of p_audit are checked for shape only. The ip is cut to 64 characters and sanitised with host(inet) (a malformed one is
-- stored as NULL, never an abort, as 20270120150000_dmc_signed_scans.sql); the user agent is cut to 512. No session role can execute either function,
-- so no caller can pick the ip, user agent or actor a row records: only the server action (service role) can, and it names the signed-in user. The
-- function hands actor, ip and user agent to the triggers in transaction-local settings (ew.actor, ew.audit_ip, ew.audit_ua), which a trigger trusts
-- only while the function's own switch (ew.biometric_publish / ew.biometric_link) names the row. Direct writes carry none: NULL.
--   * publish_biometric_batch is RESTATED (body of 20270124100100 + the actor / audit / publish switch; md5-guarded); the one-argument and the
--     (uuid, text, text) versions are dropped, so exactly one overload remains.
--   * link_biometric_violation_ias is the escalate link that was a PostgREST UPDATE (same WHERE: ias_id is null, status pending); SECURITY INVOKER,
--     one overload. It returns the number of violations it changed.
--
-- MANHOUR EDIT IS CHECKED IN THE FUNCTIONS (R2-B1). can_edit_admin_section() works only for auth.uid(), which a service-role call does not have,
-- so public.can_edit_admin_section_for(p_actor, p_key) is the same rule for an explicit actor. Both functions refuse (42501) an actor who may not
-- edit 'manhour'. The table policies only ask for an active admin-tier session, so a read-only Manhour admin could also link or escalate with a plain
-- UPDATE: the BEFORE UPDATE guard below closes that.
--
-- LINK / ESCALATE ONLY THROUGH THE FUNCTION (R2-B1, R2-B2). A row is linked (ias_id NULL -> a case) or escalated (status -> 'escalated') only while
-- link_biometric_violation_ias' switch (ew.biometric_link) names it; any other caller, the service role included, is refused 42501. The function
-- raises (P0001) on a NULL case id (it would have set 'escalated' with no case and no event, leaving the queue). Other writers found: the voids of an
-- IAS case (lib/ias/correction-actions.ts, lib/ias/void-cleanup.ts: ias_id -> NULL, status -> 'pending') and the site merge (status -> 'auto_resolved',
-- detachment_id) are not link or escalate writes; reconcile (insert, auto_resolved, violation_data), the supervisor response and the publish ('resolved')
-- are not either; INSERTs are not guarded (the guide-world seeder, scripts/guides/world/audits.mjs, INSERTs violations, none 'escalated'). The one
-- other 'escalated' writer was resolveBioViolation's 'escalate_to_ias' action: no caller used it, the type no longer offers it.
--
-- THE CASE MUST BELONG TO THE VIOLATION (R2-B3). The link refuses (P0001) unless the case is an ias_records row with source_type 'biometric_violation'
-- and source_id = the violation (what createIASFromBioViolation files) AND the same guard as the violation (R7-B2: the ias_records insert policy lets any
-- admin-tier session file a case with any guard_id and source_id), so a case filed for another violation or another guard is never linked or audited.
--
-- A LIVE CASE IS DETACHED ONLY BY A MANHOUR EDITOR (R4-B1). The table policy lets any admin-tier session clear ias_id, move status away from 'escalated' or delete a
-- linked / escalated row: BEFORE UPDATE / DELETE triggers refuse (42501) such a detach from a client session that may not edit Manhour. The verified service role
-- (the IAS void cleanup and the escalate action's cleanup, all through the service-role client) and a Manhour editor pass.
--
-- PUBLISH ONLY THROUGH THE FUNCTION (R1-B2, R2-B4). The batch table's policy admits any admin-tier session to UPDATE status, and the service role can too:
-- a direct flip to 'published' skips the function's Manhour-edit, ready and resolve steps yet would log a publish. A BEFORE UPDATE OF status trigger
-- refuses (42501) a change to 'published' unless the function's transaction-local switch names this batch. The same policy admits an INSERT with status
-- 'published', which writes no publish event and skips every step: a BEFORE INSERT trigger refuses it too, EXCEPT under the verified service role
-- (JWT claims role AND effective role service_role): the guide-world seeder (synthetic fixtures, scripts/guides/world/audits.mjs) upserts published batches
-- under the service role, and an authenticated admin-tier session is refused. No other path in app/ or lib/ writes 'published' (the upload flow writes
-- ingesting / ready / failed).
--
-- DEPLOY WINDOW (R1-B1, R2-B6). The app and the database cannot change at the same instant:
--   * The OLD app still logs these two events itself. A BEFORE INSERT trigger on audit_log drops (returns NULL) a row of those two actions that does not
--     come from the audit trigger functions below ONLY when a row with the same action, resource type and resource id already exists (the transaction's
--     own row): no duplicate and no wrong reviewer (a re-read that saw someone else's publish). With no such row it is KEPT: an old-app request that
--     committed its change just before this migration (no trigger, so no row) and inserts its own row just after is the only record of that event.
--   * During the window the OLD app's publish and escalate calls FAIL, with nothing half-written: its one-argument publish_biometric_batch no longer exists
--     (the new one is service-role only, with other arguments), and its direct link UPDATE is refused by the guard above. The old escalate action then
--     voids the IAS draft it had just filed (it reads the violation, sees no link, and voids: "could not be linked ... cancelled, try again"); the old
--     publish reports that nothing was changed. Both work again once the new app is live.
--   * After this PR the NEW app writes NO row for them, so an apply that fails or lags the deploy LOSES events in that gap (nothing reports them). The
--     apply must succeed right after merge: confirm the pg_trigger rows, and treat a failed apply as urgent.
--
-- Recovery: drop trigger audit_log_biometric_writer on public.audit_log; drop trigger biometric_import_batches_publish_only on public.biometric_import_batches;
--           drop trigger biometric_import_batches_publish_only_insert on public.biometric_import_batches; drop trigger biometric_import_batches_audit_publish on public.biometric_import_batches;
--           drop trigger biometric_violations_link_only on public.biometric_violations; drop trigger biometric_violations_audit_escalate on public.biometric_violations;
--           drop trigger biometric_violations_detach_guard on public.biometric_violations; drop trigger biometric_violations_detach_guard_delete on public.biometric_violations;
--           then drop the six trigger functions, public.link_biometric_violation_ias and public.can_edit_admin_section_for, restore publish_biometric_batch(uuid)
--           from 20270124100100, and restore the app-side logAuditEvent calls and the escalate link UPDATE.

-- 0. predecessor guard: publish_biometric_batch is exactly the body 20270124100100 left (or one this file wrote: a re-run) -----------------------------
-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
do $pre_publish$
begin
  if to_regprocedure('public.publish_biometric_batch(uuid)') is not null then
    if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.publish_biometric_batch(uuid)'::regprocedure) is distinct from 'db036e18cbcacc28a4b8e8d68f2fd06b' then
      raise exception 'public.publish_biometric_batch(uuid) is not the body its newest migration left: restate from the current definition';
    end if;
  elsif to_regprocedure('public.publish_biometric_batch(uuid,text,text)') is null and to_regprocedure('public.publish_biometric_batch(uuid,uuid,jsonb)') is null then
    raise exception 'public.publish_biometric_batch does not exist';
  end if;
end
$pre_publish$;

-- 1. the audit writers ---------------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: biometric_audit_publish — no caller role is checked (publish_biometric_batch decides who may publish); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts auditActorRole, tier test via has_admin_tier_role), not a role test.
-- active-gate-ok: biometric_audit_publish — a trigger that only records the change another statement made; the role tests in the body only pick the audit_log.actor_role label, they gate nothing
create or replace function public.biometric_audit_publish()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
declare
  v_uid   uuid;
  v_roles text[];
  v_email text;
  v_role  text;
  v_txt   text;
  v_ctx   boolean := current_setting('ew.biometric_publish', true) is not distinct from new.id::text;  -- the publish function's switch names this batch
begin
  if v_ctx then
    v_txt := nullif(current_setting('ew.actor', true), '');
    if v_txt ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_uid := v_txt::uuid; end if;
  end if;
  if v_uid is null then
    begin
      v_uid := (select auth.uid());
    exception when invalid_text_representation then
      v_uid := null;  -- a non-uuid JWT sub: the system actor, never an abort of the audited write
    end;
  end if;
  if v_uid is null then
    v_role := 'system';
  else
    select p.roles, lower(coalesce(p.email, u.email))
      into v_roles, v_email
      from public.profiles p
      left join auth.users u on u.id = p.id
     where p.id = v_uid;
    -- mirror of auditActorRole() in lib/audit-log.ts
    v_role := case
      when 'super_admin' = any(coalesce(v_roles, '{}'::text[])) then 'super_admin'
      when coalesce(array_length(v_roles, 1), 0) = 0 then 'anonymous'
      when 'department_manager' = any(v_roles) then 'department_manager'
      when public.has_admin_tier_role(v_roles) then 'admin'
      when 'supervisor' = any(v_roles) then 'supervisor'
      when 'sa' = any(v_roles) then 'sa'
      when 'guard' = any(v_roles) then 'guard'
      else 'anonymous'
    end;
  end if;

  perform set_config('ew.biometric_audit_writer', 'on', true);  -- the audit_log guard below lets only this function's row through
  insert into public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (clock_timestamp(), v_uid, v_email, v_role, 'biometric.publish_batch', 'biometric_import_batch', new.id::text,
          case when v_ctx then nullif(current_setting('ew.audit_ip', true), '') end, case when v_ctx then nullif(current_setting('ew.audit_ua', true), '') end, '{}'::jsonb);
  perform set_config('ew.biometric_audit_writer', '', true);
  return null;
end
$fn$;
revoke all on function public.biometric_audit_publish() from public, anon, authenticated;

do $$ begin
  drop trigger if exists biometric_import_batches_audit_publish on public.biometric_import_batches;
end $$;
create trigger biometric_import_batches_audit_publish
  after update of status on public.biometric_import_batches
  for each row
  when (old.status is distinct from 'published' and new.status = 'published')
  execute function public.biometric_audit_publish();

-- admin-tier-ok: biometric_audit_escalate — no caller role is checked (link_biometric_violation_ias decides who may link a violation); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts auditActorRole, tier test via has_admin_tier_role), not a role test.
-- active-gate-ok: biometric_audit_escalate — a trigger that only records the change another statement made; the role tests in the body only pick the audit_log.actor_role label, they gate nothing
create or replace function public.biometric_audit_escalate()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
declare
  v_uid   uuid;
  v_roles text[];
  v_email text;
  v_role  text;
  v_case  text;
  v_txt   text;
  v_ctx   boolean := current_setting('ew.biometric_link', true) is not distinct from new.id::text;  -- the link function's switch names this violation
begin
  if v_ctx then
    v_txt := nullif(current_setting('ew.actor', true), '');
    if v_txt ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_uid := v_txt::uuid; end if;
  end if;
  if v_uid is null then
    begin
      v_uid := (select auth.uid());
    exception when invalid_text_representation then
      v_uid := null;  -- a non-uuid JWT sub: the system actor, never an abort of the audited write
    end;
  end if;
  if v_uid is null then
    v_role := 'system';
  else
    select p.roles, lower(coalesce(p.email, u.email))
      into v_roles, v_email
      from public.profiles p
      left join auth.users u on u.id = p.id
     where p.id = v_uid;
    -- mirror of auditActorRole() in lib/audit-log.ts
    v_role := case
      when 'super_admin' = any(coalesce(v_roles, '{}'::text[])) then 'super_admin'
      when coalesce(array_length(v_roles, 1), 0) = 0 then 'anonymous'
      when 'department_manager' = any(v_roles) then 'department_manager'
      when public.has_admin_tier_role(v_roles) then 'admin'
      when 'supervisor' = any(v_roles) then 'supervisor'
      when 'sa' = any(v_roles) then 'sa'
      when 'guard' = any(v_roles) then 'guard'
      else 'anonymous'
    end;
  end if;

  select i.blotter_case_no into v_case from public.ias_records i where i.id = new.ias_id;

  perform set_config('ew.biometric_audit_writer', 'on', true);
  insert into public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (clock_timestamp(), v_uid, v_email, v_role, 'biometric.escalate_to_ias', 'biometric_violation', new.id::text,
          case when v_ctx then nullif(current_setting('ew.audit_ip', true), '') end, case when v_ctx then nullif(current_setting('ew.audit_ua', true), '') end,
          jsonb_build_object('ias_id', new.ias_id, 'blotter_case_no', v_case));
  perform set_config('ew.biometric_audit_writer', '', true);
  return null;
end
$fn$;
revoke all on function public.biometric_audit_escalate() from public, anon, authenticated;

do $$ begin
  drop trigger if exists biometric_violations_audit_escalate on public.biometric_violations;
end $$;
create trigger biometric_violations_audit_escalate
  after update of ias_id on public.biometric_violations
  for each row
  when (old.ias_id is null and new.ias_id is not null)
  execute function public.biometric_audit_escalate();

-- 2. R1-B1, R2-B6: only the audit functions above write these two events, but an app row is dropped only as a DUPLICATE ------------------------------
-- admin-tier-ok: audit_log_biometric_writer_guard — no caller role is checked; it only decides whether a row of two biometric audit actions duplicates the one the audit trigger functions wrote (the 'admin' word appears nowhere in its body).
-- active-gate-ok: audit_log_biometric_writer_guard — a row filter on audit_log inserts of two actions; it gates no caller
create or replace function public.audit_log_biometric_writer_guard()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
begin
  if current_setting('ew.biometric_audit_writer', true) = 'on' then
    return new;
  end if;
  -- an app-side row (the old app, during the deploy window): a duplicate of the transaction's own row is dropped. With no such row it is the only record
  -- (a request that committed just before this migration had no trigger to write one), so it is kept. idx_audit_log_resource (resource_type, resource_id) serves the lookup.
  -- An escalation also names its case (metadata ias_id, written by the trigger and by the old app alike): a violation escalated to case A, returned to pending when A
  -- was voided, then escalated to case B has two events, and A's must not swallow B's only row (R3-B4). A publish row carries no ias_id: NULL = NULL.
  if exists (select 1 from public.audit_log a where a.resource_type = new.resource_type and a.resource_id = new.resource_id and a.action = new.action
                and a.metadata ->> 'ias_id' is not distinct from new.metadata ->> 'ias_id') then
    return null;
  end if;
  return new;
end
$fn$;
revoke all on function public.audit_log_biometric_writer_guard() from public, anon, authenticated;

do $$ begin
  drop trigger if exists audit_log_biometric_writer on public.audit_log;
end $$;
create trigger audit_log_biometric_writer
  before insert on public.audit_log
  for each row
  when (new.action in ('biometric.publish_batch', 'biometric.escalate_to_ias'))
  execute function public.audit_log_biometric_writer_guard();

-- 3. R1-B2, R2-B4: 'published' only through publish_biometric_batch ---------------------------------------------------------------------------------
-- admin-tier-ok: biometric_publish_guard — no caller role is checked; it refuses EVERY caller (the service role too, except an INSERT: the guide-world seeder) that did not come through publish_biometric_batch, which checks the role (the 'admin' word appears nowhere in its body).
-- active-gate-ok: biometric_publish_guard — a state guard that refuses every caller outside publish_biometric_batch; it gates no role
create or replace function public.biometric_publish_guard()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
declare
  v_txt    text;
  v_claims jsonb;
begin
  -- an INSERT as 'published' writes no publish event and skips every step of the publish function. Only the verified service role may (JWT claims role AND
  -- effective role, as 20270121103700_employee_edit_history.sql): the guide-world seeder (synthetic fixtures) inserts published batches. A session is refused.
  if TG_OP = 'INSERT' then
    v_txt := nullif(current_setting('request.jwt.claims', true), '');
    if v_txt is not null and pg_input_is_valid(v_txt, 'jsonb') then
      v_claims := v_txt::jsonb;
      if jsonb_typeof(v_claims) = 'object' and v_claims ->> 'role' = 'service_role'
         and coalesce(nullif(current_setting('role', true), 'none'), session_user) = 'service_role' then
        return new;
      end if;
    end if;
  end if;
  if current_setting('ew.biometric_publish', true) is distinct from new.id::text then
    raise exception 'A batch is published only through the Publish action.' using errcode = '42501';
  end if;
  return new;
end
$fn$;
revoke all on function public.biometric_publish_guard() from public, anon, authenticated;

do $$ begin
  drop trigger if exists biometric_import_batches_publish_only on public.biometric_import_batches;
  drop trigger if exists biometric_import_batches_publish_only_insert on public.biometric_import_batches;
end $$;
create trigger biometric_import_batches_publish_only
  before update of status on public.biometric_import_batches
  for each row
  when (old.status is distinct from 'published' and new.status = 'published')
  execute function public.biometric_publish_guard();
create trigger biometric_import_batches_publish_only_insert
  before insert on public.biometric_import_batches
  for each row
  when (new.status = 'published')
  execute function public.biometric_publish_guard();

-- 4. R2-B1, R2-B2, R3-B1, R3-B2: a violation is linked / escalated / re-pointed / inserted escalated only through link_biometric_violation_ias ------------
-- admin-tier-ok: biometric_violation_link_guard — no caller role is checked; it refuses EVERY caller (the service role too) that did not come through link_biometric_violation_ias, which checks the role (the 'admin' word appears nowhere in its body).
-- active-gate-ok: biometric_violation_link_guard — a state guard that refuses every caller outside link_biometric_violation_ias; it gates no role
create or replace function public.biometric_violation_link_guard()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
begin
  if current_setting('ew.biometric_link', true) is distinct from new.id::text then
    raise exception 'A violation is escalated only through the Escalate action.' using errcode = '42501';
  end if;
  return new;
end
$fn$;
revoke all on function public.biometric_violation_link_guard() from public, anon, authenticated;

do $$ begin
  drop trigger if exists biometric_violations_link_only on public.biometric_violations;
  drop trigger if exists biometric_violations_link_only_insert on public.biometric_violations;
end $$;
-- UPDATE: a link (NULL -> a case), a change from one case to another (the audit row would name the old case), or a move to 'escalated'. Setting ias_id back to NULL
-- (the void cleanup, lib/ias/correction-actions.ts) is not a link: it is guarded separately below (4b); every other write stays open.
create trigger biometric_violations_link_only
  before update of ias_id, status on public.biometric_violations
  for each row
  when ((new.ias_id is not null and new.ias_id is distinct from old.ias_id) or (old.status is distinct from 'escalated' and new.status = 'escalated'))
  execute function public.biometric_violation_link_guard();
-- INSERT: a row that starts escalated or linked skips the Manhour check and the escalate event (no writer inserts one: the guide-world seeder inserts pending rows).
create trigger biometric_violations_link_only_insert
  before insert on public.biometric_violations
  for each row
  when (new.status = 'escalated' or new.ias_id is not null)
  execute function public.biometric_violation_link_guard();

-- 4b. R4-B1: a LIVE case is detached only by a Manhour editor or the verified service role ----------------------------------------------------------------
-- The table policy admits any active admin-tier session to UPDATE and DELETE, so a read-only Manhour admin could clear ias_id / move status away from 'escalated' (or
-- delete the row) of a violation whose IAS case is still open: the case stays open and the violation, back in the pending queue, is escalated a second time. The writers
-- that detach legitimately: the IAS void cleanup (lib/ias/correction-actions.ts voidIas, lib/ias/void-cleanup.ts, the escalate action's auto-void cleanup and its
-- retry reset of a voided case: all through the service-role admin client), and a Manhour editor's own session. The site merge (merge_detachment) only sets
-- 'auto_resolved' on rows with ias_id NULL and moves detachment_id, reconcile obsoletes pending rows (service role), the supervisor response and the publish write other
-- columns / pending rows: none of them fires the trigger below.
-- A client session (JWT claims role or the effective role is authenticated / anon) is refused 42501 unless it may edit Manhour; the verified service role (claims AND
-- effective role service_role: invariant 17, a DEFINER guard reads the JWT claims) and a caller with no client role (a migration, a replay, the owner's scripts) pass.
-- admin-tier-ok: biometric_violation_detach_guard — the admin tier is decided by public.can_edit_admin_section('manhour') (active + admin tier + section edit); the body names no role itself.
-- active-gate-ok: biometric_violation_detach_guard — can_edit_admin_section('manhour') requires an active profile in the admin tier; the service role and non-client callers are trusted by the verified claims
create or replace function public.biometric_violation_detach_guard()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
declare
  v_txt    text;
  v_claims jsonb;
  v_crole  text;
  v_erole  text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
begin
  v_txt := nullif(current_setting('request.jwt.claims', true), '');
  if v_txt is not null and pg_input_is_valid(v_txt, 'jsonb') then
    v_claims := v_txt::jsonb;
    if jsonb_typeof(v_claims) = 'object' then v_crole := v_claims ->> 'role'; end if;
  end if;
  if not (v_crole = 'service_role' and v_erole = 'service_role')
     and (v_crole in ('authenticated', 'anon') or v_erole in ('authenticated', 'anon'))
     and not public.can_edit_admin_section('manhour') then
    raise exception 'A violation escalated to an IAS case is detached only by a Manhour editor or by voiding the case.' using errcode = '42501';
  end if;
  return case when TG_OP = 'DELETE' then old else new end;
end
$fn$;
revoke all on function public.biometric_violation_detach_guard() from public, anon, authenticated;

do $$ begin
  drop trigger if exists biometric_violations_detach_guard on public.biometric_violations;
  drop trigger if exists biometric_violations_detach_guard_delete on public.biometric_violations;
end $$;
-- UPDATE: the case link is dropped or changed, or the row leaves 'escalated'. (A change from one case to another is refused by the link guard above for everyone.)
create trigger biometric_violations_detach_guard
  before update of ias_id, status on public.biometric_violations
  for each row
  when ((old.ias_id is not null and new.ias_id is distinct from old.ias_id) or (old.status = 'escalated' and new.status is distinct from 'escalated'))
  execute function public.biometric_violation_detach_guard();
-- DELETE: a linked or escalated row. (A separate trigger: a WHEN clause of a DELETE trigger cannot read NEW.)
create trigger biometric_violations_detach_guard_delete
  before delete on public.biometric_violations
  for each row
  when (old.ias_id is not null or old.status = 'escalated')
  execute function public.biometric_violation_detach_guard();

-- 5. R2-B1: can_edit_admin_section for an explicit actor ------------------------------------------------------------------------------------------------
-- Body of can_edit_admin_section (20270121130000_movement_write_containment.sql) with p_actor in place of auth.uid(): the active / admin-tier tests are on p_actor's
-- own profile (has_admin_tier_role(roles), the explicit-actor test), the section rule is unchanged (an active super_admin / department_manager always; any other
-- admin needs one classification with no 'all' or 'write' restriction on the section). A NULL actor or key is refused.
-- admin-tier-ok: can_edit_admin_section_for — an explicit-actor mirror of can_edit_admin_section; the admin tier is tested with has_admin_tier_role(p.roles) on p_actor's profile, the two role names are the rule's own (an active super_admin / department_manager always may edit).
-- active-gate-ok: can_edit_admin_section_for — an explicit-actor helper: the body requires profiles.status = 'active' on p_actor
create or replace function public.can_edit_admin_section_for(p_actor uuid, p_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(
    p_actor is not null
    and p_key is not null
    and exists (
      select 1 from public.profiles p
       where p.id = p_actor and p.status = 'active'
         and public.has_admin_tier_role(p.roles)
         and (
           p.roles && array['super_admin', 'department_manager']::text[]
           or exists (
             select 1 from unnest(p.admin_classifications) as cls(c)
              where not exists (select 1 from public.admin_section_restrictions r
                                 where r.classification = cls.c and r.section_key = p_key and r.restricted_action in ('all', 'write'))
           )
         )
    ),
    false)
$fn$;
comment on function public.can_edit_admin_section_for(uuid, text) is
  'can_edit_admin_section(p_key) for an explicit actor (a service-role caller has no auth.uid()): p_actor is active, in the admin tier, and a super_admin / department_manager, else holds a classification with no all/write restriction on p_key. NULL actor or key: false. Used by publish_biometric_batch and link_biometric_violation_ias.';
revoke all on function public.can_edit_admin_section_for(uuid, text) from public, anon, authenticated;
grant execute on function public.can_edit_admin_section_for(uuid, text) to service_role;

-- 6. publish_biometric_batch: body of 20270124100100 section 3b, plus the actor / audit arguments and the switches the triggers read -----------------------
drop function if exists public.publish_biometric_batch(uuid);
drop function if exists public.publish_biometric_batch(uuid, text, text);
create or replace function public.publish_biometric_batch(p_batch_id uuid, p_actor uuid, p_audit jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_site  uuid;
  v_batch record;
  v_ip    text;
  v_ua    text;
begin
  if not public.can_edit_admin_section_for(p_actor, 'manhour') then
    raise exception 'You may not publish biometric batches.' using errcode = '42501';
  end if;
  -- the audit context, validated BEFORE any write (constant message): a bad shape or an anonymous / system role is the app's failed session read
  if jsonb_typeof(p_audit) is distinct from 'object' or jsonb_typeof(p_audit -> 'actor_role') is distinct from 'string'
     or (p_audit ->> 'actor_role') in ('anonymous', 'system') then
    raise exception 'biometric_audit_bad_context' using errcode = 'P0001';
  end if;
  begin
    v_ip := case when jsonb_typeof(p_audit -> 'ip') = 'string' then host(nullif(btrim(left(p_audit ->> 'ip', 64)), '')::inet) end;
  exception when others then
    v_ip := null;  -- a malformed ip is stored as NULL, never an abort
  end;
  v_ua := case when jsonb_typeof(p_audit -> 'user_agent') = 'string' then left(p_audit ->> 'user_agent', 512) end;

  select b.detachment_id into v_site from public.biometric_import_batches b where b.id = p_batch_id;
  if not found then raise exception 'Batch not found.' using errcode = 'P0001'; end if;
  perform 1 from public.detachments d where d.id = v_site for key share;
  if not found then raise exception 'Batch not found.' using errcode = 'P0001'; end if;

  select b.detachment_id, b.status, b.period_start, b.period_end into v_batch
    from public.biometric_import_batches b where b.id = p_batch_id for update;
  if not found then raise exception 'Batch not found.' using errcode = 'P0001'; end if;
  -- the batch was read before it was locked: a merge may have moved it, and the lock above is then on the wrong site row
  if v_batch.detachment_id is distinct from v_site then
    raise exception 'This batch was moved to another site — reload and try again.' using errcode = 'P0001';
  end if;
  if v_batch.status <> 'ready' then
    raise exception 'This batch is not ready to publish (it may still be uploading or already published).' using errcode = 'P0001';
  end if;

  perform set_config('ew.biometric_publish', p_batch_id::text, true);
  perform set_config('ew.actor', p_actor::text, true);
  perform set_config('ew.audit_ip', coalesce(v_ip, ''), true);
  perform set_config('ew.audit_ua', coalesce(v_ua, ''), true);
  update public.biometric_import_batches set status = 'published' where id = p_batch_id;
  perform set_config('ew.biometric_publish', '', true);
  perform set_config('ew.actor', '', true);
  perform set_config('ew.audit_ip', '', true);
  perform set_config('ew.audit_ua', '', true);
  -- period-scoped, batch-agnostic: matches the reconcile queue, so publishing resolves every pending discrepancy shown for the period (escalated rows stay)
  update public.biometric_violations
     set status = 'resolved'
   where detachment_id = v_site
     and work_date between v_batch.period_start and v_batch.period_end
     and status = 'pending';
end
$fn$;
revoke all on function public.publish_biometric_batch(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.publish_biometric_batch(uuid, uuid, jsonb) to service_role;

-- 7. the escalate link as a function: the actor, ip and user agent reach the trigger, and only this function may link ---------------------------------------
-- SECURITY INVOKER, called by the service role: WHERE and SET are the PostgREST UPDATE it replaces (reviewer_id is p_actor, the checked actor).
drop function if exists public.link_biometric_violation_ias(uuid, uuid, text, text);
create or replace function public.link_biometric_violation_ias(p_violation_id uuid, p_ias_id uuid, p_actor uuid, p_audit jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_ip text;
  v_ua text;
  v_n  integer;
  v_guard uuid;
begin
  if not public.can_edit_admin_section_for(p_actor, 'manhour') then
    raise exception 'You may not escalate biometric violations.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_audit) is distinct from 'object' or jsonb_typeof(p_audit -> 'actor_role') is distinct from 'string'
     or (p_audit ->> 'actor_role') in ('anonymous', 'system') then
    raise exception 'biometric_audit_bad_context' using errcode = 'P0001';
  end if;
  -- a NULL case would set 'escalated' with no case and no event, and take the violation out of the queue (R2-B2)
  if p_violation_id is null or p_ias_id is null then
    raise exception 'A violation is linked to an IAS case: a case id is required.' using errcode = 'P0001';
  end if;
  -- the case must be the one filed FOR this violation (R2-B3): createIASFromBioViolation files it with source_type 'biometric_violation' and source_id = the violation.
  -- It must also be live, and its row is locked FOR SHARE through the link (R3-B3): a concurrent void then orders against the link, so its violation cleanup sees the
  -- committed link instead of finding none and leaving the violation escalated to a closed case.
  select r.guard_id into v_guard from public.ias_records r
    where r.id = p_ias_id and r.source_type = 'biometric_violation' and r.source_id = p_violation_id and r.voided_at is null
    for share;
  if not found then
    raise exception 'That IAS case was not filed for this violation, or it was voided.' using errcode = 'P0001';
  end if;
  -- ... and for the same guard (R7-B2): a live case whose source is this violation but which names another guard is never linked. The guard is the one read under the case's
  -- lock, and the UPDATE below matches it again (R8-B1): a guard change committed after this check makes the link match no row instead of linking a mismatched case.
  if v_guard is null or v_guard is distinct from (select bv.guard_id from public.biometric_violations bv where bv.id = p_violation_id) then
    raise exception 'That IAS case is filed for a different guard than this violation.' using errcode = 'P0001';
  end if;
  begin
    v_ip := case when jsonb_typeof(p_audit -> 'ip') = 'string' then host(nullif(btrim(left(p_audit ->> 'ip', 64)), '')::inet) end;
  exception when others then
    v_ip := null;
  end;
  v_ua := case when jsonb_typeof(p_audit -> 'user_agent') = 'string' then left(p_audit ->> 'user_agent', 512) end;

  perform set_config('ew.biometric_link', p_violation_id::text, true);
  perform set_config('ew.actor', p_actor::text, true);
  perform set_config('ew.audit_ip', coalesce(v_ip, ''), true);
  perform set_config('ew.audit_ua', coalesce(v_ua, ''), true);
  update public.biometric_violations
     set ias_id = p_ias_id, status = 'escalated', resolved_action = 'escalate_to_ias', reviewer_id = p_actor, reviewed_at = now()
   where id = p_violation_id and ias_id is null and status = 'pending' and guard_id = v_guard;
  get diagnostics v_n = row_count;
  perform set_config('ew.biometric_link', '', true);
  perform set_config('ew.actor', '', true);
  perform set_config('ew.audit_ip', '', true);
  perform set_config('ew.audit_ua', '', true);
  return v_n;
end
$fn$;
revoke all on function public.link_biometric_violation_ias(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.link_biometric_violation_ias(uuid, uuid, uuid, jsonb) to service_role;

-- 7b. R5-B1, R5-B2, R5-B3: the retry's reset of a violation whose case was voided, as one function ------------------------------------------------------
-- createIASFromBioViolation, finding a violation still linked to a VOIDED case (a failed cleanup left it), puts it back to pending and files a fresh escalation. As a plain
-- UPDATE that reset (R5-B1) could land after the case was UNVOIDED and detach a case just reopened, (R5-B2) overwrote a non-escalated status ('exempt' set without clearing
-- ias_id) and re-escalated it, and (R5-B3) matching no row returned no error, so the retry still filed a draft. Here the case row is locked FOR SHARE (a concurrent unvoid
-- or void orders against it, like the link function), the reset runs only while the case is still voided and only on the row that is still 'escalated' to THAT case, and
-- the row count is returned (0 = nothing changed: the caller files nothing). SECURITY INVOKER, service role only: the detach guard (4b) lets the service role through.
-- R6-B4: the service role is not an authorization, so the reset takes the signed-in reviewer (p_actor) and refuses 42501 unless they may still edit Manhour, exactly as the link
-- function does: a classification that went read-only after the action's first check can no longer commit a reset the link that follows could not undo.
create or replace function public.reset_biometric_violation_voided_link(p_violation_id uuid, p_ias_id uuid, p_actor uuid)
returns integer
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_voided timestamptz;
  v_n      integer;
begin
  if not public.can_edit_admin_section_for(p_actor, 'manhour') then
    raise exception 'You may not escalate biometric violations.' using errcode = '42501';
  end if;
  select r.voided_at into v_voided from public.ias_records r where r.id = p_ias_id for share;
  if not found or v_voided is null then
    return 0;
  end if;
  update public.biometric_violations
     set ias_id = null, status = 'pending'
   where id = p_violation_id and ias_id = p_ias_id and status = 'escalated';
  get diagnostics v_n = row_count;
  return v_n;
end
$fn$;
revoke all on function public.reset_biometric_violation_voided_link(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.reset_biometric_violation_voided_link(uuid, uuid, uuid) to service_role;

-- 7c. R6-B1: one LIVE biometric case per violation ----------------------------------------------------------------------------------------------
-- The reset releases the old case's lock before the replacement draft is inserted, and unvoidIas checks for a live replacement only in the app: an old case reopened in that gap (or
-- next to a newer escalation) left two live cases naming one violation. Same pattern as ias_records_single_post_source_uniq (20260603010200): the database refuses the second live case
-- (23505), the escalate action refuses and names the existing live case (it adopts nothing), and unvoidIas answers with its fixed 'a newer active case covers this' message.
-- Voided cases are not counted.
-- R7-B5: where the old flow already left two live cases for one violation the index build would fail with a bare 23505 and block this whole migration. Count first and raise ONE clear
-- exception naming the violations (a NULL source_id is no violation, and the unique index treats NULLs as distinct: R8-B5): which case stays live is the owner's decision, so nothing is voided here. Zero such sources (a replay, a database without the race) does nothing.
-- replay-ok: reads only this table's own rows; on a from-zero replay there are none, and the block raises only where duplicates exist.
do $dups$
declare
  v_total integer;
  v_ids   text;
begin
  with d as (select r.source_id from public.ias_records r
              where r.source_type = 'biometric_violation' and r.voided_at is null and r.source_id is not null
              group by r.source_id having count(*) > 1)
  select (select count(*) from d),
         (select string_agg(x.source_id::text, ', ' order by x.source_id) from (select d.source_id from d order by d.source_id limit 20) x)
    into v_total, v_ids;
  if v_total > 0 then
    raise exception 'ias_records_biometric_source_live_uniq cannot be built: % biometric violation(s) already have more than one live IAS case (first 20: %). The owner decides which case stays live for each; void the others, then apply this migration again.', v_total, v_ids;
  end if;
end
$dups$;
create unique index if not exists ias_records_biometric_source_live_uniq
  on public.ias_records (source_id)
  where source_type = 'biometric_violation' and voided_at is null;

-- 8. Postconditions -----------------------------------------------------------------------------------------------------------------------------
do $post$
declare
  v_problems text[] := '{}';
  t record;
begin
  -- the nine triggers and their SECURITY DEFINER functions (empty search_path, closed to the session roles)
  for t in select * from (values
      ('public.biometric_import_batches'::regclass, 'biometric_import_batches_audit_publish', 'public.biometric_audit_publish()'::regprocedure),
      ('public.biometric_violations'::regclass, 'biometric_violations_audit_escalate', 'public.biometric_audit_escalate()'::regprocedure),
      ('public.audit_log'::regclass, 'audit_log_biometric_writer', 'public.audit_log_biometric_writer_guard()'::regprocedure),
      ('public.biometric_import_batches'::regclass, 'biometric_import_batches_publish_only', 'public.biometric_publish_guard()'::regprocedure),
      ('public.biometric_import_batches'::regclass, 'biometric_import_batches_publish_only_insert', 'public.biometric_publish_guard()'::regprocedure),
      ('public.biometric_violations'::regclass, 'biometric_violations_link_only', 'public.biometric_violation_link_guard()'::regprocedure),
      ('public.biometric_violations'::regclass, 'biometric_violations_link_only_insert', 'public.biometric_violation_link_guard()'::regprocedure),
      ('public.biometric_violations'::regclass, 'biometric_violations_detach_guard', 'public.biometric_violation_detach_guard()'::regprocedure),
      ('public.biometric_violations'::regclass, 'biometric_violations_detach_guard_delete', 'public.biometric_violation_detach_guard()'::regprocedure)) v(rel, trg, fn) loop
    if not exists (select 1 from pg_trigger g where g.tgrelid = t.rel and g.tgname = t.trg and not g.tgisinternal and g.tgenabled = 'O' and g.tgfoid = t.fn) then
      v_problems := array_append(v_problems, format('trigger %s is missing, disabled or calls another function', t.trg));
    end if;
    if not (select p.prosecdef and p.proconfig @> array['search_path=""'] from pg_proc p where p.oid = t.fn) then
      v_problems := array_append(v_problems, format('%s lost SECURITY DEFINER or its search_path', t.fn::text));
    end if;
    if has_function_privilege('anon', t.fn, 'EXECUTE') or has_function_privilege('authenticated', t.fn, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s is executable by a session role', t.fn::text));
    end if;
  end loop;
  -- the guards run BEFORE the write (tgtype bit 2), the insert guard on INSERT (bit 4) and the update guards on UPDATE (bit 16)
  if not exists (select 1 from pg_trigger g where g.tgname = 'biometric_import_batches_publish_only_insert' and g.tgrelid = 'public.biometric_import_batches'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 4) <> 0)
     or not exists (select 1 from pg_trigger g where g.tgname = 'biometric_import_batches_publish_only' and g.tgrelid = 'public.biometric_import_batches'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 16) <> 0)
     or not exists (select 1 from pg_trigger g where g.tgname = 'biometric_violations_link_only' and g.tgrelid = 'public.biometric_violations'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 16) <> 0)
     or not exists (select 1 from pg_trigger g where g.tgname = 'biometric_violations_link_only_insert' and g.tgrelid = 'public.biometric_violations'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 4) <> 0)
     or not exists (select 1 from pg_trigger g where g.tgname = 'biometric_violations_detach_guard' and g.tgrelid = 'public.biometric_violations'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 16) <> 0)
     or not exists (select 1 from pg_trigger g where g.tgname = 'biometric_violations_detach_guard_delete' and g.tgrelid = 'public.biometric_violations'::regclass and (g.tgtype & 2) <> 0 and (g.tgtype & 8) <> 0) then
    v_problems := array_append(v_problems, 'a publish / link / detach guard trigger is not BEFORE INSERT / UPDATE / DELETE as intended');
  end if;
  -- the helper: SECURITY DEFINER, empty search_path, service_role only
  if not (select p.prosecdef and p.proconfig @> array['search_path=""'] from pg_proc p where p.oid = 'public.can_edit_admin_section_for(uuid,text)'::regprocedure) then
    v_problems := array_append(v_problems, 'can_edit_admin_section_for lost SECURITY DEFINER or its search_path');
  end if;
  if has_function_privilege('anon', 'public.can_edit_admin_section_for(uuid,text)', 'EXECUTE') or has_function_privilege('authenticated', 'public.can_edit_admin_section_for(uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.can_edit_admin_section_for(uuid,text)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'can_edit_admin_section_for has the wrong EXECUTE grants');
  end if;
  -- the three functions the app calls: one overload each, SECURITY INVOKER, empty search_path, EXECUTE for service_role ONLY (no anon, no authenticated)
  for t in select * from (values
      ('public.publish_biometric_batch(uuid,uuid,jsonb)'::regprocedure, 'publish_biometric_batch'),
      ('public.link_biometric_violation_ias(uuid,uuid,uuid,jsonb)'::regprocedure, 'link_biometric_violation_ias'),
      ('public.reset_biometric_violation_voided_link(uuid,uuid,uuid)'::regprocedure, 'reset_biometric_violation_voided_link')) v(fn, nm) loop
    if (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = t.nm) <> 1 then
      v_problems := array_append(v_problems, format('%s has more than one overload', t.nm));
    end if;
    if not (select not p.prosecdef and p.proconfig @> array['search_path=""'] from pg_proc p where p.oid = t.fn) then
      v_problems := array_append(v_problems, format('%s is not SECURITY INVOKER with an empty search_path', t.fn::text));
    end if;
    if has_function_privilege('anon', t.fn, 'EXECUTE') or has_function_privilege('authenticated', t.fn, 'EXECUTE') or not has_function_privilege('service_role', t.fn, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s has the wrong EXECUTE grants (service_role only)', t.fn::text));
    end if;
  end loop;
  -- R6-B1: the live-case index is unique, on source_id, and partial on live biometric cases only
  if not exists (select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
                  where c.relname = 'ias_records_biometric_source_live_uniq' and i.indrelid = 'public.ias_records'::regclass and i.indisunique and i.indnatts = 1
                    and (select a.attname from pg_attribute a where a.attrelid = i.indrelid and a.attnum = i.indkey[0]) = 'source_id'
                    and pg_get_expr(i.indpred, i.indrelid) like '%biometric_violation%' and pg_get_expr(i.indpred, i.indrelid) like '%voided_at IS NULL%') then
    v_problems := array_append(v_problems, 'ias_records_biometric_source_live_uniq is missing, not unique, or not partial on live biometric_violation cases');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'biometric_audit_in_txn postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
