-- 20261219100400_guard_phone_gated_reads.sql
-- PR B, migration F1 (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 13 as rebuilt by Rev 3 #12 DETAIL; owner item 3b).
-- Additive. Phase 1 of the guard-phone lock: the gated read paths and the phone-safe slot writers, so migration F2 (column SELECT lock,
-- 20261219100500) can later close the phone columns without breaking a single reader or writer. Safe to apply before the code: nothing
-- here removes a privilege. F2 is the one migration that breaks OLD code, so it is applied only after the merged code is live.
--
-- WHY. branch_guard_slots.guard_phone, temp_out_guards.guard_phone and guard_slot_history.old_/new_guard_phone are readable by EVERY active user
-- (the read policies are `is_active_user() AND true`). Guard phone numbers must be readable only by SA, supervisor and the admin tier.
-- `authenticated` is ONE shared Postgres role, so a column grant cannot let an SA read what a guard cannot: F2 closes the columns for
-- everyone on the role, and the screens that still need a phone read it through the gated DEFINER readers below.
--
-- WHAT THIS MIGRATION DOES
--   1. can_read_guard_phones()              the DISPLAY gate: service role, or an active admin-tier / profile-role sa / supervisor caller.
--   2. can_write_guard_slot_phones(det)     the WRITER predicate for ONE detachment: the admin tier, or the exact predicate of the
--                                           branch_guard_slots_sa_* / guard_slot_history_sa_insert policies (Security Assistant of that client
--                                           through detachment_supervisors incl. linked accounts, or head SA of that client). Never company-wide.
--   3. branch_guard_slot_phones / temp_out_guard_phones / guard_slot_history_phones
--                                           display readers: ZERO rows (never an error) for a caller outside the gate (no oracle).
--   4. guard_slot_locked_phones(det, slots) the mutation reader: raises 42501 unless the display gate OR the writer predicate for that
--                                           detachment holds; a plain SELECT, NO lock of its own (the caller already holds the row lock).
--   5. set_guard_slot  RE-CREATED (#2233's function) with a trailing p_keep_phone boolean DEFAULT false; move_guard_slot REPLACED in place.
--      Both stay SECURITY INVOKER and keep every SET clause. They no longer name guard_phone in a column list or SELECT *: the phone is read
--      from guard_slot_locked_phones AFTER the caller's own FOR UPDATE, so it is the committed value under the lock, and the phone never
--      leaves the database. Their writes (INSERT / UPDATE / DELETE with no RETURNING) need no column SELECT, so they stay valid under F2.
--   6. link_temp_out_guard(...)             INVOKER compare-and-swap link of a temp-out row (replaces `update ... where guard_phone = <x>`,
--                                           which needs column SELECT under F2). The phone is compared through the gated reader.
--
-- p_keep_phone (set_guard_slot): true = keep the phone that is stored (p_phone is ignored); the UPDATE leaves guard_phone out of its SET list
-- (a SET expression that READS guard_phone would need column SELECT). The "clear" rule, the history action and the history phones then use the
-- LOCKED phone. false (default) = today's behaviour: p_phone is trimmed and stored, empty -> NULL (so an intentional clear stays possible).
-- Old 9-argument callers keep working (the new argument has a default); there is exactly ONE set_guard_slot, so PostgREST sees no overload.
--
-- The four slot-mutation functions the first draft of the plan created (save/clear/move/clear-for-detachment) are NOT created: #2233's per-slot
-- compare-and-swap already answers 'stale' instead of acting on a changed slot. guard_slot_phones_for_update is reshaped into
-- guard_slot_locked_phones (no lock, no company-wide arm).
--
-- ROLLBACK (app revert first; the F2 rollback in 20261219100500_guard_phone_column_lock.sql must run BEFORE this one, or the app has no way left to read a phone):
--   drop function if exists public.link_temp_out_guard(uuid, uuid, text, text, text, text);
--   drop function if exists public.guard_slot_history_phones(uuid[]);
--   drop function if exists public.temp_out_guard_phones();
--   drop function if exists public.branch_guard_slot_phones(uuid[]);
--   -- then put set_guard_slot / move_guard_slot back to sections 1 and 2 of 20261212100000_guard_slot_atomic_writes.sql (drop the 10-argument
--   -- set_guard_slot first, create the 9-argument one, re-grant), and only THEN:
--   drop function if exists public.guard_slot_locked_phones(uuid, int[]);
--   drop function if exists public.can_write_guard_slot_phones(uuid);
--   drop function if exists public.can_read_guard_phones();

set local lock_timeout = '5s';

-- ── 1. can_read_guard_phones: the display gate ──────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.can_read_guard_phones()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(auth.role() = 'service_role' or current_setting('role', true) = 'service_role', false)
      or (
        coalesce((select public.is_active_user()), false)
        and (
          coalesce((select public.is_admin_tier()), false)
          or exists (
            select 1 from public.profiles p
             where p.id = (select auth.uid())
               and p.status = 'active'
               and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]
          )
        )
      )
$fn$;
revoke execute on function public.can_read_guard_phones() from public, anon;
grant execute on function public.can_read_guard_phones() to authenticated, service_role;
comment on function public.can_read_guard_phones() is
  'Guard-phone DISPLAY gate (PR B / F1): service role, or an active admin-tier / sa / supervisor profile. Not a write predicate; see can_write_guard_slot_phones.';

-- ── 2. can_write_guard_slot_phones: the writer predicate for ONE detachment ─────────────────────────────────────────────────────────────
-- = the admin policies (active AND admin tier) OR the SA policies, copied from the deparsed live branch_guard_slots_sa_update / guard_slot_history_sa_insert
-- (docs/rls/policies.snapshot.json) with the target detachment fixed to p_detachment_id. A DEFINER copy of a policy predicate cannot drift silently:
-- supabase/tests/guard_phone_lock.test.sql pins the policy names it was copied from and its behaviour on D1 / D3 (admin, SA of the store, SA of another store, plain guard, anon, service role).
-- The service-role arm accepts a claim-less session too (psql / SET ROLE / direct-pg: current_setting('role') = 'service_role'), as before F1.
create or replace function public.can_write_guard_slot_phones(p_detachment_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(auth.role() = 'service_role' or current_setting('role', true) = 'service_role', false)
      or (
        coalesce((select public.is_active_user()), false)
        and (
          coalesce((select public.is_admin_tier()), false)
          or exists (
            select 1
              from public.detachment_supervisors ds
              join public.employees e on e.id = ds.employee_id
              join public.detachments asg_d on asg_d.id = ds.detachment_id
              join public.detachments tgt_d on tgt_d.id = p_detachment_id
             where ds."position" = 'Security Assistant'
               and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
               and asg_d.client_id = tgt_d.client_id
          )
          or exists (
            select 1 from public.detachments hd
             where hd.id = p_detachment_id
               and hd.client_id in (select public.sa_head_client_ids())
          )
        )
      )
$fn$;
revoke execute on function public.can_write_guard_slot_phones(uuid) from public, anon;
grant execute on function public.can_write_guard_slot_phones(uuid) to authenticated, service_role;
comment on function public.can_write_guard_slot_phones(uuid) is
  'Who may WRITE guard slots / slot history of one detachment (admin tier or the SA policy predicate). Lets a writer-only SA read the phones of ITS slots; never company-wide.';

-- ── 3. the display readers ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.branch_guard_slot_phones(p_detachment_ids uuid[] default null)
returns table (detachment_id uuid, slot_number int, guard_phone text)
language sql
stable
security definer
set search_path = ''
as $fn$
  select s.detachment_id, s.slot_number, s.guard_phone
    from public.branch_guard_slots s
   where s.guard_phone is not null
     and (p_detachment_ids is null or s.detachment_id = any (p_detachment_ids))
     and case when (select public.can_read_guard_phones()) then true
              else public.can_write_guard_slot_phones(s.detachment_id) end
   order by s.detachment_id, s.slot_number
$fn$;
revoke execute on function public.branch_guard_slot_phones(uuid[]) from public, anon;
grant execute on function public.branch_guard_slot_phones(uuid[]) to authenticated, service_role;
comment on function public.branch_guard_slot_phones(uuid[]) is
  'Guard phones of occupied slots (page with .range(); ordered by detachment_id, slot_number). Rows the caller may not read are simply absent.';

create or replace function public.temp_out_guard_phones()
returns table (id uuid, guard_phone text)
language sql
stable
security definer
set search_path = ''
as $fn$
  select t.id, t.guard_phone
    from public.temp_out_guards t
   where t.guard_phone is not null
     and (select public.can_read_guard_phones())
   order by t.id
$fn$;
revoke execute on function public.temp_out_guard_phones() from public, anon;
grant execute on function public.temp_out_guard_phones() to authenticated, service_role;
comment on function public.temp_out_guard_phones() is
  'Guard phones of temp-out rows (ordered by id). Zero rows for a caller outside can_read_guard_phones().';

create or replace function public.guard_slot_history_phones(p_ids uuid[])
returns table (id uuid, old_guard_phone text, new_guard_phone text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if p_ids is not null and cardinality(p_ids) > 1000 then
    raise exception 'guard_slot_history_phones: at most 1000 ids per call' using errcode = '22023';
  end if;
  return query
    select h.id, h.old_guard_phone, h.new_guard_phone
      from public.guard_slot_history h
     where h.id = any (coalesce(p_ids, '{}'::uuid[]))
       and (h.old_guard_phone is not null or h.new_guard_phone is not null)
       and case when (select public.can_read_guard_phones()) then true
                else public.can_write_guard_slot_phones(h.detachment_id) end
     order by h.id;
end
$fn$;
revoke execute on function public.guard_slot_history_phones(uuid[]) from public, anon;
grant execute on function public.guard_slot_history_phones(uuid[]) to authenticated, service_role;
comment on function public.guard_slot_history_phones(uuid[]) is
  'Phones of the guard_slot_history rows the caller already selected (<= 1000 ids). Rows the caller may not read are simply absent.';

-- ── 4. guard_slot_locked_phones: the mutation reader ────────────────────────────────────────────────────────────────────────────────────
-- Called by set_guard_slot / move_guard_slot AFTER their own SELECT ... FOR UPDATE, so under READ COMMITTED this statement sees the value the
-- row lock protects. It takes no lock itself and so adds no lock order. A mutation must fail closed: 42501, not zero rows.
create or replace function public.guard_slot_locked_phones(p_detachment_id uuid, p_slots int[])
returns table (slot_number int, guard_phone text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if not (coalesce((select public.can_read_guard_phones()), false)
          or coalesce((select public.can_write_guard_slot_phones(p_detachment_id)), false)) then
    raise exception 'guard_slot_locked_phones: not permitted' using errcode = '42501';
  end if;
  return query
    select s.slot_number, s.guard_phone
      from public.branch_guard_slots s
     where s.detachment_id = p_detachment_id
       and s.slot_number = any (coalesce(p_slots, '{}'::int[]))
     order by s.slot_number;
end
$fn$;
revoke execute on function public.guard_slot_locked_phones(uuid, int[]) from public, anon;
grant execute on function public.guard_slot_locked_phones(uuid, int[]) to authenticated, service_role;
comment on function public.guard_slot_locked_phones(uuid, int[]) is
  'Phones of the named slots of one detachment, for the slot mutations that hold the row lock. 42501 unless the display gate or the writer predicate of that detachment holds.';

-- ── 5a. set_guard_slot (#2233) + p_keep_phone ───────────────────────────────────────────────────────────────────────────────────────────
-- DROP the 9-argument signature and CREATE the 10-argument one: a second signature would be a PostgREST overload. The SET clauses are carried.
drop function if exists public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text);
drop function if exists public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text, boolean);
create function public.set_guard_slot(
  p_detachment_id uuid,
  p_slot int,
  p_name text,
  p_phone text,
  p_employee_id uuid,
  p_check_current boolean DEFAULT false,
  p_cur_employee_id uuid DEFAULT NULL,
  p_cur_name text DEFAULT NULL,
  p_cur_phone text DEFAULT NULL,
  p_keep_phone boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_name text := NULLIF(btrim(p_name), '');
  v_phone text := NULLIF(btrim(p_phone), '');
  v_seen int;
  v_id uuid;
  v_cur_emp uuid;
  v_cur_name text;
  v_cur_phone text;
  v_found boolean;
  v_new_phone text;
  v_n int;
  v_was_empty boolean;
  v_is_empty boolean;
  v_action text;
BEGIN
  -- 1. arguments
  IF p_detachment_id IS NULL OR p_slot IS NULL OR p_slot < 1 THEN
    RAISE EXCEPTION 'set_guard_slot: a detachment and a slot number >= 1 are required' USING ERRCODE = '22023';
  END IF;

  -- 2. an inactive caller sees every slot as empty through the read policy: refuse instead of answering 'unchanged'.
  IF current_user <> 'service_role' AND NOT COALESCE((SELECT public.is_active_user()), false) THEN
    RAISE EXCEPTION 'set_guard_slot: not an active user' USING ERRCODE = '42501';
  END IF;

  -- 3. serialize writers of this slot BEFORE any read.
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), p_slot);

  -- 4. visible (SELECT policies) vs lockable (also the UPDATE policies' USING). Only non-phone columns are named: the phone comes from the gated
  --    reader below, so this function stays valid when the phone columns are closed to SELECT (F2).
  SELECT count(*) INTO v_seen
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number = p_slot;
  SELECT s.id, s.employee_id, s.guard_name INTO v_id, v_cur_emp, v_cur_name
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number = p_slot
   FOR UPDATE;
  v_found := FOUND;
  IF v_seen > 0 AND NOT v_found THEN
    RAISE EXCEPTION 'set_guard_slot: this slot cannot be changed by the current user' USING ERRCODE = '42501';
  END IF;
  IF v_found THEN
    -- The row is locked: this read sees the committed value the lock protects. A locked row with no phone row means the gate or the read
    -- failed: abort the whole call rather than carry a NULL that would silently clear or mis-record the phone.
    SELECT lp.guard_phone INTO v_cur_phone
      FROM public.guard_slot_locked_phones(p_detachment_id, ARRAY[p_slot]) lp
     WHERE lp.slot_number = p_slot;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'set_guard_slot: the slot phone could not be read, try again' USING ERRCODE = '55P03';
    END IF;
  END IF;

  -- The phone the slot holds after this call: kept (the locked one) or the new, normalised one.
  v_new_phone := CASE WHEN p_keep_phone THEN v_cur_phone ELSE v_phone END;

  -- Compare-and-swap: the row (absent = all NULL) must still hold what the caller last saw.
  IF p_check_current
     AND ROW(v_cur_emp, v_cur_name, v_cur_phone)
         IS DISTINCT FROM ROW(p_cur_employee_id, p_cur_name, p_cur_phone) THEN
    RETURN 'stale';
  END IF;

  IF v_name IS NULL AND NULLIF(btrim(v_new_phone), '') IS NULL AND p_employee_id IS NULL THEN
    -- Clear. The prologue verified the slot is absent (no write, no history) or locked it.
    IF NOT v_found THEN
      RETURN 'unchanged';
    END IF;
    DELETE FROM public.branch_guard_slots WHERE id = v_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'set_guard_slot: the slot could not be cleared by the current user' USING ERRCODE = '42501';
    END IF;
    -- A removal is history only when there was a named guard / phone to remove (clearSlot's rule).
    IF COALESCE(v_cur_name, '') <> '' OR COALESCE(v_cur_phone, '') <> '' THEN
      INSERT INTO public.guard_slot_history (
        detachment_id, slot_number, action,
        old_employee_id, old_guard_name, old_guard_phone,
        new_employee_id, new_guard_name, new_guard_phone, changed_by
      ) VALUES (
        p_detachment_id, p_slot, 'remove',
        v_cur_emp, v_cur_name, v_cur_phone,
        NULL, NULL, NULL, (SELECT auth.uid())
      );
    END IF;
    RETURN 'cleared';
  END IF;

  -- Save. No ON CONFLICT: a row inserted since the prologue raises 23505 and rolls everything back.
  IF NOT v_found THEN
    INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
    VALUES (p_detachment_id, p_slot, v_name, v_new_phone, p_employee_id, now());
  ELSIF p_keep_phone THEN
    -- Two UPDATE statements, never one with a CASE: a SET expression that READS guard_phone would need column SELECT.
    UPDATE public.branch_guard_slots
       SET guard_name = v_name, employee_id = p_employee_id, updated_at = now()
     WHERE id = v_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'set_guard_slot: the slot could not be changed by the current user' USING ERRCODE = '42501';
    END IF;
  ELSE
    UPDATE public.branch_guard_slots
       SET guard_name = v_name, guard_phone = v_phone, employee_id = p_employee_id, updated_at = now()
     WHERE id = v_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'set_guard_slot: the slot could not be changed by the current user' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- History action, saveSlot's rule: assign when the old row had no name/phone, remove when the new values are empty, else reassign.
  v_was_empty := NOT v_found OR (COALESCE(v_cur_name, '') = '' AND COALESCE(v_cur_phone, '') = '');
  v_is_empty := v_name IS NULL AND NULLIF(btrim(v_new_phone), '') IS NULL;
  v_action := CASE WHEN v_was_empty THEN 'assign' WHEN v_is_empty THEN 'remove' ELSE 'reassign' END;
  INSERT INTO public.guard_slot_history (
    detachment_id, slot_number, action,
    old_employee_id, old_guard_name, old_guard_phone,
    new_employee_id, new_guard_name, new_guard_phone, changed_by
  ) VALUES (
    p_detachment_id, p_slot, v_action,
    v_cur_emp, v_cur_name, v_cur_phone,
    p_employee_id, v_name, v_new_phone, (SELECT auth.uid())
  );
  RETURN 'saved';
END
$fn$;

revoke execute on function public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text, boolean) from public, anon;
grant execute on function public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text, boolean) to authenticated, service_role;

comment on function public.set_guard_slot(uuid, int, text, text, uuid, boolean, uuid, text, text, boolean) is
  'Atomic guard-slot save/clear (#2147): slot write + guard_slot_history line in one transaction, per-slot advisory lock, optional compare-and-swap (p_check_current). p_keep_phone = keep the stored phone (p_phone ignored); the phone is read through guard_slot_locked_phones, never by column. SECURITY INVOKER: existing RLS decides who may write; a refused write raises 42501. Returns saved | cleared | unchanged | stale.';

-- ── 5b. move_guard_slot (#2233), same signature ─────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.move_guard_slot(
  p_detachment_id uuid,
  p_from int,
  p_to int,
  p_src_employee_id uuid,
  p_src_name text,
  p_src_phone text,
  p_check_dst boolean DEFAULT false,
  p_dst_employee_id uuid DEFAULT NULL,
  p_dst_name text DEFAULT NULL,
  p_dst_phone text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_seen int;
  v_locked int := 0;
  v_phones int := 0;
  v_row record;
  v_lp record;
  v_src_id uuid; v_src_emp uuid; v_src_name text; v_src_phone text; v_src_found boolean := false;
  v_dst_id uuid; v_dst_emp uuid; v_dst_name text; v_dst_phone text; v_dst_found boolean := false;
  v_n int;
BEGIN
  -- 1. arguments
  IF p_detachment_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from < 1 OR p_to < 1 THEN
    RAISE EXCEPTION 'move_guard_slot: a detachment and slot numbers >= 1 are required' USING ERRCODE = '22023';
  END IF;
  IF p_from = p_to THEN
    RETURN jsonb_build_object('status', 'same_slot');
  END IF;

  -- 2. an inactive caller sees every slot as empty through the read policy: refuse instead of answering 'stale'.
  IF current_user <> 'service_role' AND NOT COALESCE((SELECT public.is_active_user()), false) THEN
    RAISE EXCEPTION 'move_guard_slot: not an active user' USING ERRCODE = '42501';
  END IF;

  -- 3. serialize both slots, ascending slot order (opposite moves of one pair queue instead of deadlocking).
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), LEAST(p_from, p_to));
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), GREATEST(p_from, p_to));

  -- 4. visible (SELECT policies) vs lockable (also the UPDATE policies' USING). Non-phone columns only (valid under F2).
  SELECT count(*) INTO v_seen
    FROM public.branch_guard_slots s
   WHERE s.detachment_id = p_detachment_id AND s.slot_number IN (p_from, p_to);
  FOR v_row IN
    SELECT s.id, s.slot_number, s.employee_id, s.guard_name FROM public.branch_guard_slots s
     WHERE s.detachment_id = p_detachment_id AND s.slot_number IN (p_from, p_to)
     ORDER BY s.slot_number
       FOR UPDATE
  LOOP
    v_locked := v_locked + 1;
    IF v_row.slot_number = p_from THEN
      v_src_id := v_row.id; v_src_emp := v_row.employee_id; v_src_name := v_row.guard_name; v_src_found := true;
    ELSE
      v_dst_id := v_row.id; v_dst_emp := v_row.employee_id; v_dst_name := v_row.guard_name; v_dst_found := true;
    END IF;
  END LOOP;
  IF v_seen <> v_locked THEN
    RAISE EXCEPTION 'move_guard_slot: these slots cannot be changed by the current user' USING ERRCODE = '42501';
  END IF;

  -- The phones of the locked rows, through the gated reader (after the locks: the committed value they protect). Every locked row must
  -- answer, or the call aborts: a NULL carried by mistake would erase a phone in the re-INSERT.
  IF v_locked > 0 THEN
    FOR v_lp IN SELECT lp.slot_number, lp.guard_phone FROM public.guard_slot_locked_phones(p_detachment_id, ARRAY[p_from, p_to]) lp
    LOOP
      v_phones := v_phones + 1;
      IF v_lp.slot_number = p_from THEN v_src_phone := v_lp.guard_phone; ELSE v_dst_phone := v_lp.guard_phone; END IF;
    END LOOP;
    IF v_phones <> v_locked THEN
      RAISE EXCEPTION 'move_guard_slot: the slot phones could not be read, try again' USING ERRCODE = '55P03';
    END IF;
  END IF;

  -- Compare-and-swap: the source must still hold the guard the caller saw (an empty source is stale, never a phantom move); with
  -- p_check_dst the destination (absent = all NULL) must still hold what the caller saw too. Nothing is changed on 'stale'.
  IF NOT v_src_found
     OR ROW(v_src_emp, v_src_name, v_src_phone)
        IS DISTINCT FROM ROW(p_src_employee_id, p_src_name, p_src_phone) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF p_check_dst
     AND ROW(v_dst_emp, v_dst_name, v_dst_phone)
         IS DISTINCT FROM ROW(p_dst_employee_id, p_dst_name, p_dst_phone) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  -- Swap: delete the locked rows, insert the guards back in each other's slot (today's row semantics).
  DELETE FROM public.branch_guard_slots
   WHERE id = ANY (array_remove(ARRAY[v_src_id, v_dst_id], NULL));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> v_locked THEN
    RAISE EXCEPTION 'move_guard_slot: the slots could not be changed by the current user' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
  VALUES (p_detachment_id, p_to, v_src_name, v_src_phone, v_src_emp, now());
  IF v_dst_found THEN
    INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id, updated_at)
    VALUES (p_detachment_id, p_from, v_dst_name, v_dst_phone, v_dst_emp, now());
  END IF;

  -- History: a 'swap' line for each slot (destination first, as the TS wrote them).
  INSERT INTO public.guard_slot_history (
    detachment_id, slot_number, action,
    old_employee_id, old_guard_name, old_guard_phone,
    new_employee_id, new_guard_name, new_guard_phone, changed_by
  ) VALUES
  (
    p_detachment_id, p_to, 'swap',
    v_dst_emp, v_dst_name, v_dst_phone,
    v_src_emp, v_src_name, v_src_phone, (SELECT auth.uid())
  ),
  (
    p_detachment_id, p_from, 'swap',
    v_src_emp, v_src_name, v_src_phone,
    v_dst_emp, v_dst_name, v_dst_phone, (SELECT auth.uid())
  );

  RETURN jsonb_build_object(
    'status', 'moved',
    'displaced', CASE WHEN v_dst_found
                      THEN jsonb_build_object('employee_id', v_dst_emp, 'guard_name', v_dst_name, 'guard_phone', v_dst_phone)
                      ELSE NULL END
  );
END
$fn$;

revoke execute on function public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) from public, anon;
grant execute on function public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) to authenticated, service_role;

comment on function public.move_guard_slot(uuid, int, int, uuid, text, text, boolean, uuid, text, text) is
  'Atomic guard-slot move/swap (#2147): compare-and-swap on the source (and optionally the destination), both slots locked in ascending order, two swap history lines, all in one transaction. Phones are read through guard_slot_locked_phones after the locks, never by column. SECURITY INVOKER: existing RLS decides who may write; a refused write raises 42501. Returns {status: moved|stale|same_slot, displaced}.';

-- ── 6. link_temp_out_guard ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Link an unlinked temp-out row to an employee only when it still holds the typed name / phone the caller saw (linkTempOut's rule), as ONE
-- locked read + UPDATE. INVOKER: temp_out_admin_update (admin tier) decides who may; a row the caller can see but not lock raises 42501, a row that
-- changed, is already linked, or is invisible answers 'stale'. The phone is compared through the gated reader (a column read would need F2's SELECT).
drop function if exists public.link_temp_out_guard(uuid, uuid, text, text, text, text);
create function public.link_temp_out_guard(
  p_id uuid,
  p_employee_id uuid,
  p_name text,
  p_phone text,
  p_exp_name text,
  p_exp_phone text
) RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_seen int;
  v_cur_name text;
  v_cur_emp uuid;
  v_cur_phone text;
  v_found boolean;
  v_n int;
BEGIN
  IF p_id IS NULL OR p_employee_id IS NULL THEN
    RAISE EXCEPTION 'link_temp_out_guard: a temp-out row and an employee are required' USING ERRCODE = '22023';
  END IF;
  IF current_user <> 'service_role' AND NOT COALESCE((SELECT public.is_active_user()), false) THEN
    RAISE EXCEPTION 'link_temp_out_guard: not an active user' USING ERRCODE = '42501';
  END IF;

  SELECT count(*) INTO v_seen FROM public.temp_out_guards t WHERE t.id = p_id;
  SELECT t.employee_id, t.guard_name INTO v_cur_emp, v_cur_name
    FROM public.temp_out_guards t WHERE t.id = p_id FOR UPDATE;
  v_found := FOUND;
  IF v_seen > 0 AND NOT v_found THEN
    RAISE EXCEPTION 'link_temp_out_guard: this temp-out entry cannot be changed by the current user' USING ERRCODE = '42501';
  END IF;
  IF NOT v_found THEN
    RETURN 'stale';
  END IF;

  -- No phone row (a NULL phone, or the gate answered nothing) compares as NULL: an expectation of NULL on a phone that is not NULL cannot match
  -- the other way round, and a caller that cannot read the phone cannot have locked the row (admin tier / service role pass the gate).
  SELECT tp.guard_phone INTO v_cur_phone FROM public.temp_out_guard_phones() tp WHERE tp.id = p_id;

  IF v_cur_emp IS NOT NULL
     OR v_cur_name IS DISTINCT FROM p_exp_name
     OR v_cur_phone IS DISTINCT FROM p_exp_phone THEN
    RETURN 'stale';
  END IF;

  UPDATE public.temp_out_guards
     SET employee_id = p_employee_id, guard_name = p_name, guard_phone = p_phone
   WHERE id = p_id AND employee_id IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'link_temp_out_guard: the temp-out entry could not be changed by the current user' USING ERRCODE = '42501';
  END IF;
  RETURN 'linked';
END
$fn$;
revoke execute on function public.link_temp_out_guard(uuid, uuid, text, text, text, text) from public, anon;
grant execute on function public.link_temp_out_guard(uuid, uuid, text, text, text, text) to authenticated, service_role;
comment on function public.link_temp_out_guard(uuid, uuid, text, text, text, text) is
  'Compare-and-swap link of a temp-out row to an employee (name, phone and employee_id as the caller saw them). SECURITY INVOKER: temp_out_admin_update decides who may. Returns linked | stale; a visible-but-not-writable row raises 42501.';

notify pgrst, 'reload schema';
