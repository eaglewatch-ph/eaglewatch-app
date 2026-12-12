-- supabase/migrations/20261231100100_sa_dmc_print.sql
-- Security Assistant DMC print (PR B). Four NEW functions, one small trigger function (4a) and one rewritten read policy; no table or column changes.
--
--  1. public.dmc_owner_detachment_ids(p_actor uuid, p_for_write boolean default false)   service_role only
--     THE one "own store" rule of the DMC print. An actor owns nothing ({}) unless the profile is active, holds `sa` or `supervisor`
--     and is NOT in the admin tier. The employee row is picked with the app's employeeForUser rule: the unique row whose user_id is the
--     actor; else the single row that lists the actor in linked_user_ids; two primary rows or two alias rows = none (fail closed).
--     Which rows count, the SAME for read and write so the read set always contains the write set: any employee type when the actor holds
--     `supervisor` (keeps the supervisor-portal "DMC signed" badge for an {sa, supervisor} login on a non-SA row), else 'sa'-type only.
--     WRITE (p_for_write, the SA page and sa_save_dmc) additionally needs the actor to hold `sa` and the picked row to be employee_type 'sa'. Own = that employee's detachment_supervisors rows (every position). Head = every
--     detachment of each client the actor heads (the sa_head_client_ids() predicate; only for an actor holding `sa`). It does NOT read
--     the sa_store_assignments mirror and coverage windows are not ownership.
--  2. public.dmc_viewer_detachment_ids(p_for_write boolean default false)               authenticated + service_role
--     The same rule for auth.uid(): the app gate, the all-stores list and the SELECT policy call this one.
--  3. public.dmc_render_rows(p_detachment_id uuid, p_period_start date, p_period_end date) returns jsonb   SECURITY INVOKER
--     One statement, one snapshot: {rows, store, row_count, fingerprint}. `rows` has the shape buildDmcProps aggregates (dtr_entries
--     columns + a nested employees object, same inner join as the old embed, ordered by work_date, id); `fingerprint` is the md5 of
--     those rows plus the store's name / store_group / city. One value, so the PostgREST 1,000-row cap does not apply.
--  4. public.sa_save_dmc(...) returns jsonb {document_id, supplement_id}                 service_role only
--     The one write of an SA's final print (document + line items + over-12h supplement + audit row), all or nothing. It row-locks the
--     store, the period and the period's DTR rows through commit, re-checks owner / client / period identity and bounds / closed /
--     served-in-period / paths / an existing live row's compatibility, and recomputes the fingerprint over every row. Errors:
--     42501 (not allowed | period not closed | not served | invalid input | conflict), EWD01 stale (a custom SQLSTATE: 40001 would be retried by PostgREST without bound; also a lock that could not be
--     taken at once: 55P03 / 40P01), 23505 (a compatible live document of that type already exists).
--  5. dmc_documents_staff_select: admin tier unchanged; everyone else reads only rows whose store is theirs AND whose client is still
--     that store's client. dmc_line_items stays admin-only.
--
-- ROLLBACK (in this order; the new policy depends on dmc_viewer_detachment_ids):
--   1. Roll the APP back first: its actions call sa_save_dmc and its builder calls dmc_render_rows.
--   2. drop policy dmc_documents_staff_select on public.dmc_documents; then recreate the old one verbatim from 20260827150000:
--        create policy dmc_documents_staff_select on public.dmc_documents for select to authenticated
--          using ((select is_active_user()) and (select exists (select 1 from public.profiles p
--                 where p.id = (select auth.uid()) and p.roles && array['admin'::text, 'supervisor'::text])));
--      Restoring it also restores every active supervisor's read of every client's saved DMC records.
--   3. drop trigger dtr_entries_move_lock_trg on public.dtr_entries; drop function public.dtr_entries_move_lock();
--      drop function public.sa_save_dmc(uuid, uuid, uuid, uuid, text, date, date, text, text, text, jsonb, text, text, jsonb, text);
--      drop function public.dmc_render_rows(uuid, date, date);
--      drop function public.dmc_viewer_detachment_ids(boolean);
--      drop function public.dmc_owner_detachment_ids(uuid, boolean);
--
-- replay-ok: no data is read or written; the function bodies name only tables and columns of this schema.

-- 1. the ownership rule ---------------------------------------------------------------------------------------------------------
create or replace function public.dmc_owner_detachment_ids(p_actor uuid, p_for_write boolean default false)
returns uuid[]
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_roles   text[];
  v_status  text;
  v_is_sa   boolean;
  v_is_sup  boolean;
  v_any_typ boolean;
  v_prim_n  int;
  v_alias_n int;
  v_prim    uuid;
  v_alias   uuid;
  v_emp     uuid;
  v_out     uuid[];
begin
  select p.roles, p.status into v_roles, v_status from public.profiles p where p.id = p_actor;
  if not found or v_status is distinct from 'active' then return '{}'::uuid[]; end if;
  v_roles := coalesce(v_roles, '{}'::text[]);
  if public.has_admin_tier_role(v_roles) then return '{}'::uuid[]; end if;
  v_is_sa  := 'sa' = any (v_roles);
  v_is_sup := 'supervisor' = any (v_roles);
  if not (v_is_sa or v_is_sup) then return '{}'::uuid[]; end if;
  if p_for_write and not v_is_sa then return '{}'::uuid[]; end if;
  -- The row is picked from the same set for read and write (any type when the actor holds supervisor, else sa-type only); WRITE then needs
  -- the picked row to be sa-type. Picking by type first would let a login primary on a supervisor row and linked on an sa row save a
  -- record that the read policy (which picks the primary row) hides from them.
  v_any_typ := v_is_sup;

  select count(*) filter (where e.user_id = p_actor),
         count(*) filter (where e.user_id is distinct from p_actor),
         (array_agg(e.id) filter (where e.user_id = p_actor))[1],
         (array_agg(e.id) filter (where e.user_id is distinct from p_actor))[1]
    into v_prim_n, v_alias_n, v_prim, v_alias
    from public.employees e
   where (e.user_id = p_actor or p_actor = any (e.linked_user_ids))
     and (v_any_typ or e.employee_type = 'sa');

  if v_prim_n = 1 then
    v_emp := v_prim;
  elsif v_prim_n = 0 and v_alias_n = 1 then
    v_emp := v_alias;
  else
    v_emp := null;
  end if;
  if p_for_write and v_emp is not null
     and not exists (select 1 from public.employees e where e.id = v_emp and e.employee_type = 'sa') then
    v_emp := null;
  end if;

  select coalesce(array_agg(distinct x.d), '{}'::uuid[]) into v_out
    from (
      select ds.detachment_id as d
        from public.detachment_supervisors ds
       where v_emp is not null and ds.employee_id = v_emp
      union
      select dt.id
        from public.detachments dt
       where v_is_sa
         and dt.client_id in (
           select h.client_id
             from public.sa_client_heads h
             join public.employees he on he.id = h.employee_id
            where (p_actor = he.user_id or p_actor = any (he.linked_user_ids))
              and he.employee_type = 'sa'
              and coalesce(he.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
    ) x;
  return v_out;
end
$fn$;
revoke all on function public.dmc_owner_detachment_ids(uuid, boolean) from public, anon, authenticated;
grant execute on function public.dmc_owner_detachment_ids(uuid, boolean) to service_role;

-- 2. its session twin -----------------------------------------------------------------------------------------------------------
create or replace function public.dmc_viewer_detachment_ids(p_for_write boolean default false)
returns uuid[]
language sql stable security definer set search_path = ''
as $fn$
  select public.dmc_owner_detachment_ids(auth.uid(), p_for_write)
$fn$;
revoke all on function public.dmc_viewer_detachment_ids(boolean) from public, anon, authenticated;
grant execute on function public.dmc_viewer_detachment_ids(boolean) to authenticated, service_role;

-- 3. the one read of the DTR a DMC is built from ----------------------------------------------------------------------------------
create or replace function public.dmc_render_rows(p_detachment_id uuid, p_period_start date, p_period_end date)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  with src as (
    select t.id, t.work_date,
           jsonb_build_object(
             'guard_id', t.guard_id,
             'detachment_id', t.detachment_id,
             'work_date', to_char(t.work_date, 'YYYY-MM-DD'),
             'hours_rendered', t.hours_rendered,
             'hours_worked', t.hours_worked,
             'status', t.status,
             'is_extension', t.is_extension,
             'shift', t.shift,
             'employees', jsonb_build_object(
               'guard_code', e.guard_code,
               'first_name', e.first_name,
               'middle_name', e.middle_name,
               'last_name', e.last_name,
               'shift', e.shift)) as j
      from public.dtr_entries t
      join public.employees e on e.id = t.guard_id
     where t.detachment_id = p_detachment_id
       and t.work_date >= p_period_start and t.work_date <= p_period_end
  ),
  agg as (
    select coalesce(jsonb_agg(j order by work_date, id), '[]'::jsonb) as rows, count(*)::int as n from src
  ),
  st as (
    select jsonb_build_object('name', d.name, 'store_group', d.store_group, 'city', d.city) as s
      from public.detachments d where d.id = p_detachment_id
  )
  select jsonb_build_object(
           'rows', agg.rows,
           'store', (select st.s from st),
           'row_count', agg.n,
           'fingerprint', md5(agg.rows::text || coalesce((select st.s::text from st), '')))
    from agg
$fn$;
revoke all on function public.dmc_render_rows(uuid, date, date) from public, anon, authenticated;
grant execute on function public.dmc_render_rows(uuid, date, date) to authenticated, service_role;

-- 4. the one write of an SA's final print ------------------------------------------------------------------------------------------
create or replace function public.sa_save_dmc(
  p_actor uuid, p_client_id uuid, p_detachment_id uuid, p_period_id uuid, p_period_code text,
  p_period_start date, p_period_end date, p_period_type text, p_expected_fingerprint text,
  p_pdf_path text, p_render_props jsonb, p_group_label text, p_prepared_by_name text,
  p_line_items jsonb, p_supplement_pdf_path text)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_roles    text[];
  v_pstatus  text;
  v_dclient  uuid;
  v_dbatch   uuid;
  v_pbatch   uuid;
  v_pcode    text;
  v_pstart   date;
  v_pend     date;
  v_pperiod  text;
  v_live     record;
  v_doc      uuid;
  v_supp_id  uuid;
  v_main_pre text;
  v_supp_pre text;
  v_tail     constant text := '^unsigned-[0-9]+-[0-9a-f-]{36}\.pdf$';
  v_n_items  int;
begin
  -- 0. locks, in this order, held to commit: the store, the period, the period's DTR rows. A client / batch move, a reopen or date
  --    edit, and a DTR correction wait for this transaction. The store is FOR UPDATE NOWAIT because that is the one row mode that
  --    conflicts with the FOR KEY SHARE every DTR insert takes on its detachment (dtr_entries_detachment_id_fkey): a plain share lock
  --    would not stop the FIRST row of an empty day. So a DTR insert for this store is either already committed (the fingerprint below
  --    sees it), still open (this save is "stale"), or it waits here until this transaction commits (the drift check then sees it).
  --    The DTR rows are NOWAIT too: every DTR write fires a trigger that updates all rows of that store and day, so a waiting share
  --    lock could deadlock with a sound-off sync. A busy or deadlocked lock is "stale" and the caller retries once, so the existing
  --    writer is never aborted. Nothing here waits on a DTR writer, so no cycle can form through the store lock.
  --    A DTR row MOVED into the period (work_date or detachment_id edited in place) takes no key share through the foreign key, so
  --    dtr_entries_move_lock_trg (section 4a) takes the same FOR KEY SHARE on the old and new store before such an update: it waits for
  --    this save's store lock, and an update already past it makes this save's NOWAIT lock fail (stale).
  begin
    select d.client_id, d.batch_id into v_dclient, v_dbatch from public.detachments d where d.id = p_detachment_id for update nowait;
    select pp.batch_id, pp.period_code, pp.start_date, pp.end_date, pp.status
      into v_pbatch, v_pcode, v_pstart, v_pend, v_pperiod
      from public.payroll_periods pp where pp.id = p_period_id for share;
    perform 1 from public.dtr_entries t
      where t.detachment_id = p_detachment_id and t.work_date >= p_period_start and t.work_date <= p_period_end
      for share nowait;
  exception when lock_not_available or deadlock_detected then
    raise exception 'stale' using errcode = 'EWD01';
  end;

  -- 1. the actor
  select p.roles, p.status into v_roles, v_pstatus from public.profiles p where p.id = p_actor;
  if not found or v_pstatus is distinct from 'active'
     or not ('sa' = any (coalesce(v_roles, '{}'::text[])))
     or public.has_admin_tier_role(coalesce(v_roles, '{}'::text[])) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- 2. the store is the actor's (the WRITE set of the one ownership rule)
  if p_detachment_id is null or not (p_detachment_id = any (public.dmc_owner_detachment_ids(p_actor, true))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- 3. the client is the store's client; the store has a batch
  if v_dclient is null or v_dclient is distinct from p_client_id or v_dbatch is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- 4. the period row is exactly the one the caller names: same batch, code and bounds; then it must be closed
  if v_pcode is null or v_pbatch is distinct from v_dbatch or v_pcode is distinct from p_period_code
     or v_pstart is distinct from p_period_start or v_pend is distinct from p_period_end then
    raise exception 'stale' using errcode = 'EWD01';
  end if;
  if v_pperiod is distinct from 'closed' then
    raise exception 'period not closed' using errcode = '42501';
  end if;

  -- 5. the store served this period (a store that closed mid-period still gets the periods it served)
  if not public.dmc_store_served_in_period(p_detachment_id, p_period_start, p_period_end) then
    raise exception 'not served' using errcode = '42501';
  end if;

  -- 6. input shape: type, the two NEW paths (strict), the snapshot and the line items
  v_main_pre := p_detachment_id::text || '/' || p_period_code || '/' || coalesce(p_period_type, '') || '/';
  v_supp_pre := p_detachment_id::text || '/' || p_period_code || '/beyond_12h/';
  if p_period_type is null or p_period_type not in ('payroll', 'billing')
     or p_pdf_path is null or left(p_pdf_path, length(v_main_pre)) is distinct from v_main_pre
     or substr(p_pdf_path, length(v_main_pre) + 1) !~ v_tail
     or (p_supplement_pdf_path is not null and (
           p_period_type <> 'payroll'
           or left(p_supplement_pdf_path, length(v_supp_pre)) is distinct from v_supp_pre
           or substr(p_supplement_pdf_path, length(v_supp_pre) + 1) !~ v_tail))
     or jsonb_typeof(p_line_items) is distinct from 'array'
     or p_render_props is null or p_render_props->>'v' is distinct from '1'
     or jsonb_typeof(p_render_props->'props'->'guards') is distinct from 'array' then
    raise exception 'invalid input' using errcode = '42501';
  end if;
  -- (a separate test: SQL does not promise OR short-circuits, and jsonb_array_length raises on a non-array)
  if jsonb_array_length(p_render_props->'props'->'guards') <> jsonb_array_length(p_line_items) then
    raise exception 'invalid input' using errcode = '42501';
  end if;

  -- 7. a live row of this type for the store + code: compatible = already saved (23505); otherwise it belongs to another client / dates
  select dd.id, dd.client_id, dd.period_start, dd.period_end into v_live
    from public.dmc_documents dd
   where dd.detachment_id = p_detachment_id and dd.period_code = p_period_code and dd.period_type = p_period_type and dd.voided_at is null;
  if found then
    if v_live.client_id = p_client_id and v_live.period_start = p_period_start and v_live.period_end = p_period_end then
      raise exception 'duplicate' using errcode = '23505';
    end if;
    raise exception 'conflict' using errcode = '42501';
  end if;
  -- every payroll save, with or without a supplement of its own: a live over-12h row here has NO live payroll sheet (step 7 raised 23505
  -- otherwise), and its hours are not stored, so they cannot be compared with this save's (a sheet with no excess hours would otherwise
  -- be shown with a foreign supplement). The SA never builds on or repairs a record they did not make: refuse, and leave the row (it may
  -- be signed) for the payroll admin. Billing is exempt: it legitimately coexists with the payroll sheet's live supplement.
  if p_period_type = 'payroll' then
    perform 1 from public.dmc_documents dd
     where dd.detachment_id = p_detachment_id and dd.period_code = p_period_code and dd.period_type = 'beyond_12h' and dd.voided_at is null;
    if found then
      raise exception 'conflict' using errcode = '42501';
    end if;
  end if;

  -- 8. the hours: the fingerprint of every row of the period (this function sees all rows) must be the one the PDF was built from
  if (public.dmc_render_rows(p_detachment_id, p_period_start, p_period_end))->>'fingerprint' is distinct from p_expected_fingerprint then
    raise exception 'stale' using errcode = 'EWD01';
  end if;

  -- writes: one transaction, so any failure leaves nothing behind
  insert into public.dmc_documents
    (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by,
     prepared_by_name, reviewed_by_name, group_label, render_props)
  values
    (p_detachment_id, p_client_id, p_period_code, p_period_type, p_period_start, p_period_end, p_pdf_path, p_actor,
     p_prepared_by_name, null, p_group_label, p_render_props)
  returning id into v_doc;

  insert into public.dmc_line_items
    (dmc_document_id, guard_id, guard_code, last_name, first_name, mi, shift, reg, ot, total, by_date)
  select v_doc, x.guard_id, x.guard_code, x.last_name, x.first_name, x.mi, x.shift,
         coalesce(x.reg, 0), coalesce(x.ot, 0), coalesce(x.total, 0), coalesce(x.by_date, '{}'::jsonb)
    from jsonb_to_recordset(p_line_items) as x(guard_id uuid, guard_code text, last_name text, first_name text, mi text, shift text,
                                              reg numeric, ot numeric, total numeric, by_date jsonb);
  get diagnostics v_n_items = row_count;

  if p_supplement_pdf_path is not null then
    insert into public.dmc_documents
      (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by,
       prepared_by_name, reviewed_by_name, group_label)
    values
      (p_detachment_id, p_client_id, p_period_code, 'beyond_12h', p_period_start, p_period_end, p_supplement_pdf_path, p_actor,
       p_prepared_by_name, null, p_group_label)
    returning id into v_supp_id;
  end if;

  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  values (p_actor, (select lower(u.email) from auth.users u where u.id = p_actor), 'sa', 'dmc.generated', 'dmc_documents', v_doc::text,
          jsonb_build_object('source', 'sa_print', 'detachment_id', p_detachment_id, 'period_code', p_period_code,
                             'period_type', p_period_type, 'line_items', v_n_items, 'supplement_id', v_supp_id));

  return jsonb_build_object('document_id', v_doc, 'supplement_id', v_supp_id);
end
$fn$;
revoke all on function public.sa_save_dmc(uuid, uuid, uuid, uuid, text, date, date, text, text, text, jsonb, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.sa_save_dmc(uuid, uuid, uuid, uuid, text, date, date, text, text, text, jsonb, text, text, jsonb, text) to service_role;

-- 4a. a DTR row moved in place (date or store) serialises with the save's store lock -----------------------------------------------
-- A plain INSERT takes FOR KEY SHARE on its detachment through the foreign key; an UPDATE that leaves detachment_id alone does not, so a
-- date edit that moves a row INTO a period could commit between sa_save_dmc's fingerprint read and its commit. Taking the same lock here
-- (both stores in id order when the store changes) makes the move wait for the save, or the save see it. SECURITY DEFINER only because a
-- row lock needs UPDATE on public.detachments, which the session roles lack; it reads and writes nothing else.
create or replace function public.dtr_entries_move_lock()
returns trigger
language plpgsql security definer set search_path = ''
as $fn$
begin
  perform 1 from public.detachments d
   where d.id in (old.detachment_id, new.detachment_id)
   order by d.id
   for key share;
  return new;
end
$fn$;
revoke all on function public.dtr_entries_move_lock() from public, anon, authenticated;

drop trigger if exists dtr_entries_move_lock_trg on public.dtr_entries;
create trigger dtr_entries_move_lock_trg
  before update of work_date, detachment_id on public.dtr_entries
  for each row
  when (old.work_date is distinct from new.work_date or old.detachment_id is distinct from new.detachment_id)
  execute function public.dtr_entries_move_lock();

-- 5. who reads saved DMC records -------------------------------------------------------------------------------------------------
drop policy if exists dmc_documents_staff_select on public.dmc_documents;
create policy dmc_documents_staff_select on public.dmc_documents for select to authenticated
  using (
    (select public.is_active_user())
    and (
      (select public.is_admin_tier())
      or (
        detachment_id = any ((select public.dmc_viewer_detachment_ids())::uuid[])
        and client_id = (select d.client_id from public.detachments d where d.id = dmc_documents.detachment_id)
      )
    )
  );
