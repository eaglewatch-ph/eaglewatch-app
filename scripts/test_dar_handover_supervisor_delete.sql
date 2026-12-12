-- scripts/test_dar_handover_supervisor_delete.sql
--
-- Proves 2d Task 7 (migration 20261005100200_dar_handover_supervisor_delete),
-- on the LOCAL stack only, in one transaction that rolls back. Supervisors
-- (detachment_supervisors) and covering supervisors (live dar_supervisor_coverage
-- window) can clear a DAR handover note; everyone else cannot. One note per case,
-- deleted as role `authenticated` with a forged JWT subject:
--   1. mapped supervisor                                    => 1 row
--   2. coverage supervisor, work_date INSIDE the window     => 1 row
--   3. coverage supervisor, work_date OUTSIDE the window    => 0 rows
--   4. coverage supervisor whose coverage is REVOKED        => 0 rows
--   5. outsider (supervisor of another detachment only)     => 0 rows
--   6. mapped supervisor, profiles.status = 'inactive'      => 0 rows
--      (is_active_user() reads profiles.status = 'active')
-- Finally the notes the denied cases targeted must still exist.
--
-- NOTE: cases 3/4/6 (and 5) are ALSO enforced by the SELECT policy
-- dar_handover_notes_select_scoped — a DELETE only reaches rows the caller can
-- see — so a regression in the new DELETE policy alone does not turn them red;
-- only a regression at BOTH layers does. The mutation that bites is dropping
-- the DELETE policy itself (cases 1 and 2 then match 0 rows).
--
-- HOW TO RUN (local stack only; everything rolls back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_dar_handover_supervisor_delete.sql
-- Expected output ends: NOTICE:  dar handover delete proof: ALL PASS

\set ON_ERROR_STOP on
begin;

set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('e2d20000-0000-0000-0000-000000000001', 'zz-hd-mapped@example.test'),
  ('e2d20000-0000-0000-0000-000000000002', 'zz-hd-cover@example.test'),
  ('e2d20000-0000-0000-0000-000000000003', 'zz-hd-outsider@example.test'),
  ('e2d20000-0000-0000-0000-000000000004', 'zz-hd-revoked@example.test');
insert into public.profiles (id, email, full_name, roles, status) values
  ('e2d20000-0000-0000-0000-000000000001', 'zz-hd-mapped@example.test',   'ZZ HD Mapped',   array['supervisor']::text[], 'active'),
  ('e2d20000-0000-0000-0000-000000000002', 'zz-hd-cover@example.test',    'ZZ HD Cover',    array['supervisor']::text[], 'active'),
  ('e2d20000-0000-0000-0000-000000000003', 'zz-hd-outsider@example.test', 'ZZ HD Outsider', array['supervisor']::text[], 'active'),
  ('e2d20000-0000-0000-0000-000000000004', 'zz-hd-revoked@example.test',  'ZZ HD Revoked',  array['supervisor']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;

insert into public.detachments (id, name, area, city) values
  ('e2d20000-0000-0000-0000-0000000000d1', 'ZZ HD Detachment',       'NCR', 'ZZ'),
  ('e2d20000-0000-0000-0000-0000000000d2', 'ZZ HD Other Detachment', 'NCR', 'ZZ');

insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e2d20000-0000-0000-0000-0000000000a1', 'supervisor', 'on_duty', 'ZZ HD Mapped Sup',   'e2d20000-0000-0000-0000-000000000001'),
  ('e2d20000-0000-0000-0000-0000000000a2', 'supervisor', 'on_duty', 'ZZ HD Cover Sup',    'e2d20000-0000-0000-0000-000000000002'),
  ('e2d20000-0000-0000-0000-0000000000a3', 'supervisor', 'on_duty', 'ZZ HD Outsider Sup', 'e2d20000-0000-0000-0000-000000000003'),
  ('e2d20000-0000-0000-0000-0000000000a4', 'supervisor', 'on_duty', 'ZZ HD Revoked Sup',  'e2d20000-0000-0000-0000-000000000004');

-- mapped supervisor of d1; the outsider supervises d2 only
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('e2d20000-0000-0000-0000-0000000000d1', 'e2d20000-0000-0000-0000-0000000000a1'),
  ('e2d20000-0000-0000-0000-0000000000d2', 'e2d20000-0000-0000-0000-0000000000a3');

-- live coverage window 2026-09-01..2026-09-07 on d1 for the cover supervisor;
-- an identical window for the revoked-coverage supervisor, revoked
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  ('e2d20000-0000-0000-0000-0000000000d1', 'e2d20000-0000-0000-0000-0000000000a2', '2026-09-01', '2026-09-07', null),
  ('e2d20000-0000-0000-0000-0000000000d1', 'e2d20000-0000-0000-0000-0000000000a4', '2026-09-01', '2026-09-07', now());

-- one note per case, all on d1
insert into public.dar_handover_notes (id, detachment_id, work_date, shift, notes) values
  ('e2d20000-0000-0000-0000-00000000b001', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-03', 'DS', 'case 1 mapped'),
  ('e2d20000-0000-0000-0000-00000000b002', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-03', 'NS', 'case 2 coverage in window'),
  ('e2d20000-0000-0000-0000-00000000b003', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-20', 'DS', 'case 3 coverage outside window'),
  ('e2d20000-0000-0000-0000-00000000b004', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-04', 'DS', 'case 4 revoked coverage'),
  ('e2d20000-0000-0000-0000-00000000b005', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-04', 'NS', 'case 5 outsider'),
  ('e2d20000-0000-0000-0000-00000000b006', 'e2d20000-0000-0000-0000-0000000000d1', '2026-09-05', 'DS', 'case 6 inactive mapped');
set local session_replication_role = origin;

-- Deletes one note as `authenticated` with the given JWT subject and returns
-- the deleted-row count, then restores the superuser role.
create function pg_temp.del(p_uid uuid, p_id uuid)
returns int language plpgsql as $f$
declare n int;
begin
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  with d as (delete from public.dar_handover_notes where id = p_id returning id)
    select count(*) into n from d;
  reset role;
  return n;
end
$f$;
grant execute on function pg_temp.del(uuid, uuid) to public;

do $proof$
declare
  v_mapped   uuid := 'e2d20000-0000-0000-0000-000000000001';
  v_cover    uuid := 'e2d20000-0000-0000-0000-000000000002';
  v_outsider uuid := 'e2d20000-0000-0000-0000-000000000003';
  v_revoked  uuid := 'e2d20000-0000-0000-0000-000000000004';
  v_n int;
begin
  -- 1. mapped supervisor
  v_n := pg_temp.del(v_mapped, 'e2d20000-0000-0000-0000-00000000b001');
  if v_n <> 1 then raise exception '1: mapped supervisor deleted % rows (want 1)', v_n; end if;

  -- 2. coverage supervisor inside the window
  v_n := pg_temp.del(v_cover, 'e2d20000-0000-0000-0000-00000000b002');
  if v_n <> 1 then raise exception '2: coverage supervisor in window deleted % rows (want 1)', v_n; end if;

  -- 3. coverage supervisor, work_date outside the window
  v_n := pg_temp.del(v_cover, 'e2d20000-0000-0000-0000-00000000b003');
  if v_n <> 0 then raise exception '3: coverage supervisor OUTSIDE window deleted % rows (want 0)', v_n; end if;

  -- 4. revoked coverage
  v_n := pg_temp.del(v_revoked, 'e2d20000-0000-0000-0000-00000000b004');
  if v_n <> 0 then raise exception '4: REVOKED coverage supervisor deleted % rows (want 0)', v_n; end if;

  -- 5. outsider
  v_n := pg_temp.del(v_outsider, 'e2d20000-0000-0000-0000-00000000b005');
  if v_n <> 0 then raise exception '5: outsider deleted % rows (want 0)', v_n; end if;

  -- 6. inactive mapped supervisor
  update public.profiles set status = 'inactive' where id = v_mapped;
  v_n := pg_temp.del(v_mapped, 'e2d20000-0000-0000-0000-00000000b006');
  update public.profiles set status = 'active' where id = v_mapped;
  if v_n <> 0 then raise exception '6: INACTIVE mapped supervisor deleted % rows (want 0)', v_n; end if;

  -- the denied cases must have left their notes in place
  select count(*) into v_n from public.dar_handover_notes
   where id in ('e2d20000-0000-0000-0000-00000000b003', 'e2d20000-0000-0000-0000-00000000b004',
                'e2d20000-0000-0000-0000-00000000b005', 'e2d20000-0000-0000-0000-00000000b006');
  if v_n <> 4 then raise exception 'denied cases left % of 4 notes (want 4)', v_n; end if;
  select count(*) into v_n from public.dar_handover_notes
   where id in ('e2d20000-0000-0000-0000-00000000b001', 'e2d20000-0000-0000-0000-00000000b002');
  if v_n <> 0 then raise exception 'allowed cases left % notes behind (want 0)', v_n; end if;

  raise notice 'dar handover delete proof: ALL PASS';
end
$proof$;

rollback;
