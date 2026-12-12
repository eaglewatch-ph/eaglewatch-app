-- Head SA per client (spec docs/superpowers/specs/2026-10-08-head-sa-design.md §3–4).
-- An admin marks SAs as head SA of a client; a head SA acts as SA for every store of
-- that client. Inert until a row exists. Payroll, allowance, roster and store-group
-- ownership read detachment_supervisors and are untouched.

-- ── 1. Table ─────────────────────────────────────────────────────────
CREATE TABLE public.sa_client_heads (
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  client_id   uuid NOT NULL REFERENCES public.clients(id)   ON DELETE CASCADE,
  created_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, client_id)
);
CREATE INDEX sa_client_heads_client_id_idx ON public.sa_client_heads (client_id);
ALTER TABLE public.sa_client_heads ENABLE ROW LEVEL SECURITY;
-- Readable by SA / supervisor / the whole admin tier (admin | super_admin | department_manager,
-- ADMIN_TIER_ROLES in lib/roles.ts; spelled out rather than relying on the injected `admin` bit,
-- invariant #18, as 20261008130000 does) -- the home chip, the admin list. No write
-- policies: the only writer is set_client_head_sas() (SECURITY DEFINER).
CREATE POLICY "sa_client_heads: staff read" ON public.sa_client_heads
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user())
     AND (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['sa','supervisor','admin','super_admin','department_manager']::text[]);
GRANT SELECT ON public.sa_client_heads TO authenticated;
GRANT ALL ON public.sa_client_heads TO service_role;

-- ── 2. The one predicate ────────────────────────────────────────────
-- Effective head clients of the CALLER (auth.uid()), primary or linked login.
CREATE OR REPLACE FUNCTION public.sa_head_client_ids()
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT h.client_id
  FROM public.sa_client_heads h
  JOIN public.employees e ON e.id = h.employee_id
  JOIN public.profiles  p ON p.id = (SELECT auth.uid())
  WHERE ((SELECT auth.uid()) = e.user_id OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    AND e.employee_type = 'sa'
    AND coalesce(e.status, '') NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
    AND p.status = 'active'
    AND 'sa' = ANY (coalesce(p.roles, '{}'::text[]))
$$;
REVOKE ALL ON FUNCTION public.sa_head_client_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sa_head_client_ids() TO authenticated, service_role;

-- ── 3. sa_supervised_client_ids(): + head clients ───────────────────
-- Feeds "detachments: sa_update" and can_edit_store_groups(). Body = 20260604145000 verbatim
-- + the UNION; SET list carried forward unchanged.
create or replace function public.sa_supervised_client_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select distinct asg_d.client_id
  from detachment_supervisors ds
  join employees e      on e.id = ds.employee_id
  join detachments asg_d on asg_d.id = ds.detachment_id
  where ds.position = 'Security Assistant'
    and ((select auth.uid()) = e.user_id or (select auth.uid()) = any(e.linked_user_ids))
    and asg_d.client_id is not null
  union
  select public.sa_head_client_ids();
$$;
-- Grants restated (CREATE OR REPLACE keeps them; the guard wants them in the file): as 20260604145000 / 20260907090000.
revoke execute on function public.sa_supervised_client_ids() from public, anon;
grant  execute on function public.sa_supervised_client_ids() to authenticated;

-- ── 4. Manpower: slot + history policies gain a head arm ─────────────
-- Each policy restates 20260910000000 verbatim and ORs one arm:
--   exists (select 1 from public.detachments hd where hd.id = <row>.detachment_id
--           and hd.client_id in (select public.sa_head_client_ids()))
drop policy if exists branch_guard_slots_sa_insert on public.branch_guard_slots;
create policy branch_guard_slots_sa_insert on public.branch_guard_slots
  for insert to authenticated
  with check (
    (select is_active_user())
    and (
      exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        join public.detachments asg_d on asg_d.id = ds.detachment_id
        join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
        where ds."position" = 'Security Assistant'
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
          and asg_d.client_id = tgt_d.client_id
      )
      or exists (
        select 1 from public.detachments hd
        where hd.id = branch_guard_slots.detachment_id
          and hd.client_id in (select public.sa_head_client_ids())
      )
    )
  );

drop policy if exists branch_guard_slots_sa_update on public.branch_guard_slots;
create policy branch_guard_slots_sa_update on public.branch_guard_slots
  for update to authenticated
  using (
    (select is_active_user())
    and (
      exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        join public.detachments asg_d on asg_d.id = ds.detachment_id
        join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
        where ds."position" = 'Security Assistant'
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
          and asg_d.client_id = tgt_d.client_id
      )
      or exists (
        select 1 from public.detachments hd
        where hd.id = branch_guard_slots.detachment_id
          and hd.client_id in (select public.sa_head_client_ids())
      )
    )
  )
  with check (
    (select is_active_user())
    and (
      exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        join public.detachments asg_d on asg_d.id = ds.detachment_id
        join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
        where ds."position" = 'Security Assistant'
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
          and asg_d.client_id = tgt_d.client_id
      )
      or exists (
        select 1 from public.detachments hd
        where hd.id = branch_guard_slots.detachment_id
          and hd.client_id in (select public.sa_head_client_ids())
      )
    )
  );

drop policy if exists branch_guard_slots_sa_delete on public.branch_guard_slots;
create policy branch_guard_slots_sa_delete on public.branch_guard_slots
  for delete to authenticated
  using (
    (select is_active_user())
    and (
      exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        join public.detachments asg_d on asg_d.id = ds.detachment_id
        join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
        where ds."position" = 'Security Assistant'
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
          and asg_d.client_id = tgt_d.client_id
      )
      or exists (
        select 1 from public.detachments hd
        where hd.id = branch_guard_slots.detachment_id
          and hd.client_id in (select public.sa_head_client_ids())
      )
    )
  );

drop policy if exists guard_slot_history_sa_insert on public.guard_slot_history;
create policy guard_slot_history_sa_insert on public.guard_slot_history
  for insert to authenticated
  with check (
    (select is_active_user())
    and (
      exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        join public.detachments asg_d on asg_d.id = ds.detachment_id
        join public.detachments tgt_d on tgt_d.id = guard_slot_history.detachment_id
        where ds."position" = 'Security Assistant'
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
          and asg_d.client_id = tgt_d.client_id
      )
      or exists (
        select 1 from public.detachments hd
        where hd.id = guard_slot_history.detachment_id
          and hd.client_id in (select public.sa_head_client_ids())
      )
    )
  );

-- ── 4b. sa_save_duty_shift: scope check gains the head arm ───────────
-- Body = 20260604140001 verbatim except the scope block; signature, security definer and
-- `set search_path to 'public'` carried forward. Existing grants survive CREATE OR REPLACE.
create or replace function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  is_admin boolean;
  in_scope boolean;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF p_shift NOT IN ('ds', 'ns') THEN
    RAISE EXCEPTION 'shift must be ds or ns';
  END IF;

  SELECT 'admin' = ANY(COALESCE(roles, ARRAY[]::text[]))
    INTO is_admin
  FROM public.profiles WHERE id = auth.uid();

  IF NOT COALESCE(is_admin, false) THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = p_detachment_id
      WHERE ds.position = 'Security Assistant'
        AND ( e.user_id = auth.uid()
              OR auth.uid() = ANY(e.linked_user_ids) )
        AND asg_d.client_id = tgt_d.client_id
    ) OR EXISTS (
      SELECT 1 FROM public.detachments hd
      WHERE hd.id = p_detachment_id
        AND hd.client_id IN (SELECT public.sa_head_client_ids())
    ) INTO in_scope;
    IF NOT in_scope THEN
      RAISE EXCEPTION 'Forbidden: this detachment is not in your scope.';
    END IF;
  END IF;

  IF p_shift = 'ds' THEN
    UPDATE public.detachments
       SET duty_ds_start = p_start, duty_ds_end = p_end
     WHERE id = p_detachment_id;
  ELSE
    UPDATE public.detachments
       SET duty_ns_start = p_start, duty_ns_end = p_end
     WHERE id = p_detachment_id;
  END IF;
end;
$function$;
-- Grants restated as they stand today (20260601140000 + 20260907090000): authenticated + service_role, never PUBLIC/anon.
revoke execute on function public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone) from public, anon;
grant  execute on function public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone) to authenticated, service_role;

-- ── 5. Admin writer ─────────────────────────────────────────────────
-- SERVICE ROLE ONLY. The one caller is the setClientHeadSas server action, which runs
-- requireAdmin() + requireSectionEdit('clients') first and then writes the audit row
-- from the before/after this returns. Granting it to `authenticated` would let a
-- classification-restricted admin call it straight through PostgREST and skip both.
-- Serialized per client: two concurrent "replace the set" saves must not interleave
-- their DELETE/INSERT and leave a union neither admin asked for.
CREATE OR REPLACE FUNCTION public.set_client_head_sas(p_client_id uuid, p_employee_ids uuid[], p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ids    uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_employee_ids, '{}'::uuid[])) AS x WHERE x IS NOT NULL ORDER BY x);
  v_before uuid[];
  v_after  uuid[];
BEGIN
  -- The caller is the service role, so is_active_user()/auth.uid() say nothing here: validate the
  -- actor the gated action vouches for (any admin-tier role, matching requireAdmin() / ADMIN_TIER_ROLES). A deactivated admin (whose middleware profile cookie may
  -- still be warm) must not grant or revoke head scope.
  IF p_actor IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.profiles
       WHERE id = p_actor AND status = 'active' AND roles && ARRAY['admin','super_admin','department_manager']::text[]) THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('sa_client_heads:' || p_client_id::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.clients WHERE id = p_client_id) THEN
    RAISE EXCEPTION 'Client not found' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_ids) AS x LEFT JOIN public.employees e ON e.id = x
             WHERE e.id IS NULL OR e.employee_type IS DISTINCT FROM 'sa') THEN
    RAISE EXCEPTION 'Only SAs can be head SA' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(employee_id ORDER BY employee_id), '{}') INTO v_before
    FROM public.sa_client_heads WHERE client_id = p_client_id;
  DELETE FROM public.sa_client_heads WHERE client_id = p_client_id AND employee_id <> ALL (v_ids);
  INSERT INTO public.sa_client_heads (employee_id, client_id, created_by)
    SELECT x, p_client_id, p_actor FROM unnest(v_ids) AS x
    ON CONFLICT (employee_id, client_id) DO NOTHING;
  SELECT coalesce(array_agg(employee_id ORDER BY employee_id), '{}') INTO v_after
    FROM public.sa_client_heads WHERE client_id = p_client_id;
  RETURN jsonb_build_object('before', to_jsonb(v_before), 'after', to_jsonb(v_after));
END $$;
REVOKE ALL ON FUNCTION public.set_client_head_sas(uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_client_head_sas(uuid, uuid[], uuid) TO service_role;
