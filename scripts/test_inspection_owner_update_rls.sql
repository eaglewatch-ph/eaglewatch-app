-- scripts/test_inspection_owner_update_rls.sql
--
-- Proves 2d Task 6 (migration 20261005100100_inspection_owner_update) and 3a
-- Task 10 (migration 20261006100200_inspection_owner_insert_guard), on the
-- LOCAL stack only, in one transaction that rolls back. For EACH of the four
-- inspection tables (sa_inspections_sp, sa_inspections_det,
-- sa_inspections_planet_sports_sp, sa_inspections_planet_sports_det):
--   1. the owner (active SA) updates their own LIVE row            => 1 row
--   2. the owner updates their own TRASHED row                     => 0 rows
--   3. the owner re-assigns submitted_by to another SA             => 42501
--   4. the owner sets deleted_at on the live row                   => 42501
--      (owners trash through the service-role path only)
--   5. another (active) SA updates the owner's live row            => 0 rows
--   6. the owner, once made inactive, updates the live row         => 0 rows
--   7. an active admin updates the live row                        => 1 row;
--      an inactive admin                                           => 0 rows
--      (the Planet Sports tables newly gain the is_active_user() check)
--   8. anon (role anon, no sub)                                    => 0 rows or 42501
--   9. the owner sets review_status (self-approve)                 => 42501
--  10. the owner sets reviewer_notes                               => 42501
--  11. the owner sets sa_id (re-attributes the inspection)         => 42501
--  12. an active admin sets review_status + reviewer_notes         => 1 row
--      (admins still review; the column guard exempts them)
--  14. the owner changes the row's id (primary key)                => 42501,
--      and the original id still exists
--  3b/4b. with the column guard trigger DISABLED (inside this rolled-back
--      transaction), handing the row over / trashing it is still refused by the
--      policy's WITH CHECK alone — so the RLS layer is proven on its own.
-- The INSERT side (3a Task 10, cases 15-27; the same column guard now also runs
-- BEFORE INSERT, and the Planet Sports "sa insert" policies become TO
-- authenticated + is_active_user()):
--  15. the owner files a normal inspection (own sa_id)             => ok, pending
--  15b. (_sp only) a NON-admin files with sa_id NULL               => 42501
--       (FU-10, 20261019120000: the INSERT policy ties sa_id to the filer's own /
--       linked record; only the admin tier may file unlinked, and a NULL-sa_id
--       inspection counts in nobody's payroll ledger. The column-guard trigger
--       alone still admits it, so the policy is what refuses.)
--  15c. (_sp only) an ACTIVE admin-tier filer files with sa_id NULL => ok
--  16. owner inserts review_status = approved                      => 42501
--  17. owner inserts review_status = reviewed                      => 42501
--  18. owner inserts reviewer_notes                                => 42501
--  19. owner inserts a pre-trashed row (deleted_at)                => 42501
--  20. owner inserts deleted_by                                    => 42501
--  21. (_sp only) owner supplies inspection_ref                    => 42501
--  22. owner files for ANOTHER employee's sa_id                    => 42501
--  23. a backdated submitted_at is OVERWRITTEN with now()          => ok
--  24. an ACTIVE admin may insert an approved row for another SA   => ok
--  25. an INACTIVE SA's otherwise-legit insert                     => 42501 (all 4 tables)
--  26. policy-only control: guard DISABLED, inactive SA            => 42501
--  27. SA linked to their employee row only via linked_user_ids    => ok
-- Assertion 3 runs WITHOUT RETURNING (row count via GET DIAGNOSTICS), so the
-- refusal can come only from WITH CHECK or the column guard, never from the
-- SELECT-on-RETURNING check. With the guard installed the guard fires first
-- (BEFORE trigger), so 3 and 4 accept either layer's 42501; 3b/4b pin the policy.
-- Cases 9-12 and 14 are the column guard (enforce_inspection_owner_columns).
-- Each UPDATE ... RETURNING id runs under SET LOCAL ROLE with a forged
-- request.jwt.claims, so the RETURNING also proves the owner can SEE the row
-- they just wrote (SELECT visibility).
--
-- HOW TO RUN (local stack only; everything rolls back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_inspection_owner_update_rls.sql
-- Expected output ends: NOTICE:  inspection owner update + insert proof: ALL PASS

\set ON_ERROR_STOP on
begin;

set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('e2d10000-0000-0000-0000-000000000001', 'zz-ioU-owner@example.test'),
  ('e2d10000-0000-0000-0000-000000000002', 'zz-ioU-other@example.test'),
  ('e2d10000-0000-0000-0000-000000000003', 'zz-ioU-admin@example.test');
insert into public.profiles (id, email, full_name, roles, status) values
  ('e2d10000-0000-0000-0000-000000000001', 'zz-ioU-owner@example.test', 'ZZ IOU Owner', array['sa']::text[], 'active'),
  ('e2d10000-0000-0000-0000-000000000002', 'zz-ioU-other@example.test', 'ZZ IOU Other', array['sa']::text[], 'active'),
  ('e2d10000-0000-0000-0000-000000000003', 'zz-ioU-admin@example.test', 'ZZ IOU Admin', array['admin']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e2d10000-0000-0000-0000-0000000000a1', 'sa', 'on_duty', 'ZZ IOU Owner SA', 'e2d10000-0000-0000-0000-000000000001'),
  ('e2d10000-0000-0000-0000-0000000000a2', 'sa', 'on_duty', 'ZZ IOU Other SA', null);
-- ALIAS-ONLY employee for case 27: linked to the "other" SA only through linked_user_ids
insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e2d10000-0000-0000-0000-0000000000a3', 'sa', 'on_duty', 'ZZ IOU Alias SA', null, array['e2d10000-0000-0000-0000-000000000002']::uuid[]);

-- one LIVE and one TRASHED row per table, all submitted by the owner
insert into public.sa_inspections_sp (id, submitted_by, sa_id, deleted_at) values
  ('e2d10000-0000-0000-0000-00000000b101', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', null),
  ('e2d10000-0000-0000-0000-00000000b102', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', now());
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id, deleted_at) values
  ('e2d10000-0000-0000-0000-00000000b201', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', null),
  ('e2d10000-0000-0000-0000-00000000b202', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', now());
insert into public.sa_inspections_det (id, submitted_by, sa_id, deleted_at) values
  ('e2d10000-0000-0000-0000-00000000b301', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', null),
  ('e2d10000-0000-0000-0000-00000000b302', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', now());
insert into public.sa_inspections_planet_sports_det (id, submitted_by, sa_id, deleted_at) values
  ('e2d10000-0000-0000-0000-00000000b401', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', null),
  ('e2d10000-0000-0000-0000-00000000b402', 'e2d10000-0000-0000-0000-000000000001', 'e2d10000-0000-0000-0000-0000000000a1', now());
set local session_replication_role = origin;

-- Runs one UPDATE ... RETURNING id as <role> with the given JWT subject and
-- returns the matched row count. A policy violation propagates as an error
-- (the caller catches 42501); the role switch is reverted by the caller's
-- subtransaction abort in that case.
create function pg_temp.upd(p_table text, p_role text, p_uid uuid, p_set text, p_id uuid)
returns int language plpgsql as $f$
declare n int;
begin
  execute format('set local role %I', p_role);
  perform set_config('request.jwt.claims',
    case when p_uid is null then json_build_object('role', p_role)::text
         else json_build_object('sub', p_uid, 'role', p_role)::text end, true);
  execute format('with u as (update public.%I set %s where id = %L returning id) select count(*) from u',
    p_table, p_set, p_id) into n;
  execute 'reset role';
  return n;
end
$f$;
grant execute on function pg_temp.upd(text, text, uuid, text, uuid) to public;

-- Same, but a plain UPDATE (no RETURNING): the count comes from GET DIAGNOSTICS,
-- so only the UPDATE-side checks (USING / WITH CHECK / triggers) can refuse it.
create function pg_temp.upd_noret(p_table text, p_role text, p_uid uuid, p_set text, p_id uuid)
returns int language plpgsql as $f$
declare n int;
begin
  execute format('set local role %I', p_role);
  perform set_config('request.jwt.claims',
    case when p_uid is null then json_build_object('role', p_role)::text
         else json_build_object('sub', p_uid, 'role', p_role)::text end, true);
  execute format('update public.%I set %s where id = %L', p_table, p_set, p_id);
  get diagnostics n = row_count;
  execute 'reset role';
  return n;
end
$f$;
grant execute on function pg_temp.upd_noret(text, text, uuid, text, uuid) to public;

-- Runs one INSERT with NO RETURNING (so only INSERT-side checks — the
-- policy's WITH CHECK and BEFORE INSERT triggers — can refuse it) as
-- <role> with the given JWT subject. Returns 'ok' or the SQLSTATE; the
-- exception block's subtransaction abort also reverts the role switch.
create function pg_temp.ins(p_table text, p_role text, p_uid uuid, p_cols text, p_vals text)
returns text language plpgsql as $f$
begin
  execute format('set local role %I', p_role);
  perform set_config('request.jwt.claims',
    case when p_uid is null then json_build_object('role', p_role)::text
         else json_build_object('sub', p_uid, 'role', p_role)::text end, true);
  execute format('insert into public.%I (%s) values (%s)', p_table, p_cols, p_vals);
  execute 'reset role';
  return 'ok';
exception when others then
  return sqlstate;
end
$f$;
grant execute on function pg_temp.ins(text, text, uuid, text, text) to public;

do $proof$
declare
  v_owner uuid := 'e2d10000-0000-0000-0000-000000000001';
  v_other uuid := 'e2d10000-0000-0000-0000-000000000002';
  v_admin uuid := 'e2d10000-0000-0000-0000-000000000003';
  t       record;
  v_n     int;
  v_set   text;
  v_live  uuid;
  v_trash uuid;
  v_state text;
  v_guard text;
  v_col   text;
  v_val   text;
  v_exists boolean;
  v_is_sp boolean;
  v_new   uuid;
  c       record;
  v_owner_emp uuid := 'e2d10000-0000-0000-0000-0000000000a1';
  v_other_emp uuid := 'e2d10000-0000-0000-0000-0000000000a2';
  v_alias_emp uuid := 'e2d10000-0000-0000-0000-0000000000a3';
  v_base  text := 'id, submitted_by, sa_id, client_submission_id';
begin
  for t in
    select * from (values
      ('sa_inspections_sp',                 'rm_mic_concerns', 'e2d10000-0000-0000-0000-00000000b101'::uuid, 'e2d10000-0000-0000-0000-00000000b102'::uuid),
      ('sa_inspections_planet_sports_sp',   'rm_mic_concerns', 'e2d10000-0000-0000-0000-00000000b201'::uuid, 'e2d10000-0000-0000-0000-00000000b202'::uuid),
      ('sa_inspections_det',                'remarks',         'e2d10000-0000-0000-0000-00000000b301'::uuid, 'e2d10000-0000-0000-0000-00000000b302'::uuid),
      ('sa_inspections_planet_sports_det',  'remarks',         'e2d10000-0000-0000-0000-00000000b401'::uuid, 'e2d10000-0000-0000-0000-00000000b402'::uuid)
    ) as x(tbl, col, live_id, trash_id)
  loop
    v_set := format('%I = %L', t.col, 'owner edit');
    v_live := t.live_id; v_trash := t.trash_id;

    -- 1. owner updates the live row
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_owner, v_set, v_live);
    if v_n <> 1 then raise exception '[%] 1: owner update of own live row matched % rows (want 1)', t.tbl, v_n; end if;

    -- 2. owner updates the trashed row
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_owner, v_set, v_trash);
    if v_n <> 0 then raise exception '[%] 2: owner update of own TRASHED row matched % rows (want 0)', t.tbl, v_n; end if;

    -- 3. owner re-assigns submitted_by (no RETURNING). The column guard fires
    --    first once installed; either layer's 42501 satisfies this case.
    v_state := 'no error';
    begin
      v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, format('submitted_by = %L', v_other), v_live);
      v_state := format('no error, matched %s rows', v_n);
    exception when insufficient_privilege then
      v_state := case when sqlerrm like '%row-level security%' or sqlerrm like 'Only an admin can change%' then 'ok' else sqlerrm end;
    end;
    if v_state <> 'ok' then raise exception '[%] 3: handing the row to another SA was not refused with 42501 (%)', t.tbl, v_state; end if;

    -- 3b. the same UPDATE with the column guard switched off (rolled back with
    --     the transaction): the policy's WITH CHECK alone must refuse it.
    v_guard := format('trg_%s_owner_column_guard', t.tbl);
    if exists (select 1 from pg_trigger where tgrelid = format('public.%I', t.tbl)::regclass and tgname = v_guard) then
      execute format('alter table public.%I disable trigger %I', t.tbl, v_guard);
      v_state := 'no error';
      begin
        v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, format('submitted_by = %L', v_other), v_live);
        v_state := format('no error, matched %s rows', v_n);
      exception when insufficient_privilege then
        v_state := case when sqlerrm like '%row-level security%' then 'ok' else sqlerrm end;
      end;
      execute format('alter table public.%I enable trigger %I', t.tbl, v_guard);
      if v_state <> 'ok' then raise exception '[%] 3b: WITH CHECK alone did not refuse the hand-over (%)', t.tbl, v_state; end if;
    end if;
    -- 4. owner trashes the live row (guard first once installed; either layer's 42501 counts)
    v_state := 'no error';
    begin
      v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, 'deleted_at = now()', v_live);
      v_state := format('no error, matched %s rows', v_n);
    exception when insufficient_privilege then
      v_state := case when sqlerrm like '%row-level security%' or sqlerrm like 'Only an admin can change%' then 'ok' else sqlerrm end;
    end;
    if v_state <> 'ok' then raise exception '[%] 4: owner setting deleted_at was not refused with 42501 (%)', t.tbl, v_state; end if;

    -- 4b. same with the guard off: WITH CHECK (deleted_at is null) alone refuses it.
    if exists (select 1 from pg_trigger where tgrelid = format('public.%I', t.tbl)::regclass and tgname = v_guard) then
      execute format('alter table public.%I disable trigger %I', t.tbl, v_guard);
      v_state := 'no error';
      begin
        v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, 'deleted_at = now()', v_live);
        v_state := format('no error, matched %s rows', v_n);
      exception when insufficient_privilege then
        v_state := case when sqlerrm like '%row-level security%' then 'ok' else sqlerrm end;
      end;
      execute format('alter table public.%I enable trigger %I', t.tbl, v_guard);
      if v_state <> 'ok' then raise exception '[%] 4b: WITH CHECK alone did not refuse the trashing (%)', t.tbl, v_state; end if;
    end if;

    -- 5. another active SA
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_other, v_set, v_live);
    if v_n <> 0 then raise exception '[%] 5: another SA updated the owner''s row (% rows, want 0)', t.tbl, v_n; end if;

    -- 6. owner made inactive
    update public.profiles set status = 'inactive' where id = v_owner;
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_owner, v_set, v_live);
    update public.profiles set status = 'active' where id = v_owner;
    if v_n <> 0 then raise exception '[%] 6: INACTIVE owner updated the row (% rows, want 0)', t.tbl, v_n; end if;

    -- 7. admin active / inactive
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_admin, v_set, v_live);
    if v_n <> 1 then raise exception '[%] 7: active admin matched % rows (want 1)', t.tbl, v_n; end if;
    update public.profiles set status = 'inactive' where id = v_admin;
    v_n := pg_temp.upd(t.tbl, 'authenticated', v_admin, v_set, v_live);
    update public.profiles set status = 'active' where id = v_admin;
    if v_n <> 0 then raise exception '[%] 7: INACTIVE admin updated the row (% rows, want 0)', t.tbl, v_n; end if;

    -- 8. anon
    -- (anon holds no UPDATE grant on some tables: a 42501 is as good as 0 rows)
    v_n := -1;
    begin
      v_n := pg_temp.upd(t.tbl, 'anon', null, v_set, v_live);
    exception when insufficient_privilege then v_n := 0;
    end;
    if v_n <> 0 then raise exception '[%] 8: anon updated the row (% rows, want 0)', t.tbl, v_n; end if;

    -- 9-11. the owner may not change review / reviewer notes / sa_id
    foreach v_col in array array['review_status', 'reviewer_notes', 'sa_id'] loop
      v_val := case v_col when 'review_status' then 'approved'
                          when 'reviewer_notes' then 'looks fine to me'
                          else 'e2d10000-0000-0000-0000-0000000000a2' end;
      v_state := 'no error';
      begin
        v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, format('%I = %L', v_col, v_val), v_live);
        v_state := format('no error, matched %s rows', v_n);
      exception when insufficient_privilege then
        v_state := 'ok';
      end;
      if v_state <> 'ok' then
        raise exception '[%] %: owner change of % was not refused with 42501 (%)', t.tbl,
          case v_col when 'review_status' then 9 when 'reviewer_notes' then 10 else 11 end, v_col, v_state;
      end if;
    end loop;

    -- 12. an active admin still reviews: review_status + reviewer_notes => 1 row
    begin
      v_n := pg_temp.upd(t.tbl, 'authenticated', v_admin, format('review_status = %L, reviewer_notes = %L', 'reviewed', 'admin note'), v_live);
    exception when insufficient_privilege then
      raise exception '[%] 12: active admin review was refused by the column guard (%)', t.tbl, sqlerrm;
    end;
    if v_n <> 1 then raise exception '[%] 12: active admin review matched % rows (want 1)', t.tbl, v_n; end if;

    -- 14. the owner may not change the primary key (breaks detail/share links and
    --     detaches grammar records that store table:id). No RETURNING; and the
    --     original id must still exist afterwards.
    v_state := 'no error';
    begin
      v_n := pg_temp.upd_noret(t.tbl, 'authenticated', v_owner, format('id = %L', gen_random_uuid()), v_live);
      v_state := format('no error, matched %s rows', v_n);
    exception when insufficient_privilege then
      v_state := 'ok';
    end;
    if v_state <> 'ok' then raise exception '[%] 14: owner change of id was not refused with 42501 (%)', t.tbl, v_state; end if;
    execute format('select exists (select 1 from public.%I where id = %L)', t.tbl, v_live) into v_exists;
    if not v_exists then raise exception '[%] 14: the original id no longer exists after the refused id change', t.tbl; end if;

    -- ===== 3a Task 10: the INSERT side (cases 15–27) =====
    -- Case 6 deactivates the owner; every INSERT case starts from an ACTIVE owner.
    update public.profiles set status = 'active' where id = v_owner;
    v_is_sp := t.tbl like '%\_sp';

    -- 15. the owner files a normal inspection (own sa_id, everything else default) => ok, pending
    v_new := gen_random_uuid();
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base,
      format('%L, %L, %L, %L', v_new, v_owner, v_owner_emp, gen_random_uuid()));
    if v_state <> 'ok' then raise exception '[%] 15: legit owner insert refused (%)', t.tbl, v_state; end if;
    execute format('select review_status from public.%I where id = %L', t.tbl, v_new) into v_val;
    if v_val is distinct from 'pending' then raise exception '[%] 15: review_status is % (want pending)', t.tbl, v_val; end if;
    -- 15b. (_sp only) a NON-admin filing with sa_id NULL => 42501 (FU-10: refused by the INSERT policy's own/linked tie)
    -- 15c. (_sp only) the admin tier filing with sa_id NULL (the super-admin unlinked path) => ok
    if v_is_sp then
      v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base,
        format('%L, %L, null, %L', gen_random_uuid(), v_owner, gen_random_uuid()));
      if v_state <> '42501' then raise exception '[%] 15b: non-admin insert with sa_id null not refused with 42501 (%)', t.tbl, v_state; end if;
      v_state := pg_temp.ins(t.tbl, 'authenticated', v_admin, v_base,
        format('%L, %L, null, %L', gen_random_uuid(), v_admin, gen_random_uuid()));
      if v_state <> 'ok' then raise exception '[%] 15c: admin insert with sa_id null refused (%)', t.tbl, v_state; end if;
    end if;

    -- 16–22. one forbidden value each at insert => 42501
    for c in
      select * from (values
        (16, ', review_status',  format(', %L', 'approved'),                     v_owner_emp, false),
        (17, ', review_status',  format(', %L', 'reviewed'),                     v_owner_emp, false),
        (18, ', reviewer_notes', format(', %L', 'pre-approved'),                 v_owner_emp, false),
        (19, ', deleted_at',     ', now()',                                      v_owner_emp, false),
        (20, ', deleted_by',     format(', %L', v_owner),                        v_owner_emp, false),
        (21, ', inspection_ref', format(', %L', 'FORGED-0001'),                  v_owner_emp, true),
        (22, '',                 '',                                             v_other_emp, false)
      ) as x(no, cols, vals, sa, sp_only)
    loop
      if c.sp_only and not v_is_sp then continue; end if;
      v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base || c.cols,
        format('%L, %L, %L, %L', gen_random_uuid(), v_owner, c.sa, gen_random_uuid()) || c.vals);
      if v_state <> '42501' then raise exception '[%] %: forbidden insert not refused with 42501 (%)', t.tbl, c.no, v_state; end if;
    end loop;

    -- 23. a backdated submitted_at is OVERWRITTEN with the server's time (not refused)
    v_new := gen_random_uuid();
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base || ', submitted_at',
      format('%L, %L, %L, %L, %L', v_new, v_owner, v_owner_emp, gen_random_uuid(), now() - interval '30 days'));
    if v_state <> 'ok' then raise exception '[%] 23: insert with a backdated submitted_at refused (%)', t.tbl, v_state; end if;
    execute format('select (submitted_at = now())::text from public.%I where id = %L', t.tbl, v_new) into v_val;
    if v_val is distinct from 'true' then raise exception '[%] 23: submitted_at was not overwritten with now()', t.tbl; end if;

    -- 24. an ACTIVE admin may create an already-approved row for another SA => ok (admins exempt)
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_admin, v_base || ', review_status',
      format('%L, %L, %L, %L, %L', gen_random_uuid(), v_admin, v_other_emp, gen_random_uuid(), 'approved'));
    if v_state <> 'ok' then raise exception '[%] 24: active admin insert refused (%)', t.tbl, v_state; end if;

    -- 25. an INACTIVE SA's otherwise-legit insert (own sa_id) => 42501 on ALL FOUR tables.
    --     The column guard admits an own-sa_id insert, so only the policy's
    --     is_active_user() can refuse it (the Planet Sports fix). (Before FU-10 the
    --     _sp rows used sa_id NULL for this; the policy now refuses NULL for a
    --     non-admin whatever the status, which would make the case vacuous.)
    update public.profiles set status = 'inactive' where id = v_owner;
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base,
      format('%L, %L, %L, %L', gen_random_uuid(), v_owner, v_owner_emp, gen_random_uuid()));
    if v_state <> '42501' then raise exception '[%] 25: inactive SA insert not refused (%)', t.tbl, v_state; end if;

    -- 26. POLICY-ONLY control (Codex 3a finding 7): with the column guard DISABLED
    --     (rolled back with the transaction, like 3b/4b) the inactive SA's insert —
    --     own sa_id, on every table incl. _det where sa_id is mandatory — is still
    --     refused, by the INSERT policy alone.
    execute format('alter table public.%I disable trigger %I', t.tbl, format('trg_%s_owner_column_guard', t.tbl));
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_owner, v_base,
      format('%L, %L, %L, %L', gen_random_uuid(), v_owner, v_owner_emp, gen_random_uuid()));
    execute format('alter table public.%I enable trigger %I', t.tbl, format('trg_%s_owner_column_guard', t.tbl));
    if v_state <> '42501' then raise exception '[%] 26: the INSERT policy alone did not refuse an inactive SA (%)', t.tbl, v_state; end if;
    update public.profiles set status = 'active' where id = v_owner;

    -- 27. an SA linked to their employee row ONLY through linked_user_ids files with that sa_id => ok
    v_state := pg_temp.ins(t.tbl, 'authenticated', v_other, v_base,
      format('%L, %L, %L, %L', gen_random_uuid(), v_other, v_alias_emp, gen_random_uuid()));
    if v_state <> 'ok' then raise exception '[%] 27: alias-linked SA insert refused (%)', t.tbl, v_state; end if;

  end loop;

  raise notice 'inspection owner update + insert proof: ALL PASS';
end
$proof$;

rollback;
