-- scripts/test_narrative_rev_and_history.sql
--
-- Proves PR 1's database half (spec §7.1, §7.2):
--   * narrative_rev is database-controlled: INSERT forces 0, a narrative change
--     bumps it by exactly 1, a non-narrative change keeps it, and a client
--     writing the column directly can neither reset nor advance it;
--   * every narrative change writes one report_text_history row per changed
--     field, with actor = auth.uid(), source = 'manual';
--   * status-only updates write no history;
--   * authenticated cannot read or write report_text_history.
--
-- HOW TO RUN (local stack only — it writes rows, all rolled back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_narrative_rev_and_history.sql
-- Expected last line: NOTICE:  narrative rev + history proof: ALL PASS

\set ON_ERROR_STOP on
begin;

do $proof$
declare
  v_user   uuid := 'b1000000-0000-0000-0000-000000000001';
  v_guard  uuid := 'b2000000-0000-0000-0000-000000000001';
  v_client uuid := 'b3000000-0000-0000-0000-000000000001';
  v_det    uuid := 'b4000000-0000-0000-0000-000000000001';
  v_ci     uuid := 'b5000000-0000-0000-0000-000000000001';
  v_uir    uuid := 'b6000000-0000-0000-0000-000000000001';
  v_rev    bigint;
  v_n      int;
begin
  insert into auth.users (id, email) values (v_user, 'zz-narrative@example.test');
  insert into public.profiles (id, email, full_name, roles, status)
  values (v_user, 'zz-narrative@example.test', 'ZZ Narrative', array['admin']::text[], 'active')
  on conflict (id) do update set roles = excluded.roles, status = excluded.status;
  insert into public.employees (id, employee_type, status, full_name)
  values (v_guard, 'guard', 'on_duty', 'ZZ Narrative Guard');
  insert into public.clients (id, name) values (v_client, 'ZZ Narrative Client');
  insert into public.detachments (id, name, area, city, client_id)
  values (v_det, 'ZZ Narrative Det', 'NCR', 'Test', v_client);

  -- INSERT forces 0 even when the client supplies a value.
  insert into public.sa_critical_incidents (id, sa_id, submitted_by, detachment_id, risk_category,
    incident_date, what_text, how_text, narrative_rev)
  values (v_ci, v_guard, v_user, v_det, 'red', now(), 'orig what', 'orig how', 42);
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 0 then raise exception 'FAIL insert did not force rev 0 (got %)', v_rev; end if;

  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, review_status, what_text)
  values (v_uir, v_guard, v_user, v_det, now(), 'pending', 'uir what');

  -- Act as the user for the rest (auth.uid() drives the history actor).
  perform set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  -- Narrative change bumps by exactly 1 and writes one history row per field.
  update public.sa_critical_incidents set what_text = 'new what', how_text = 'new how' where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 1 then raise exception 'FAIL narrative change rev expected 1 got %', v_rev; end if;
  select count(*) into v_n from public.report_text_history
   where kind = 'ci' and report_id = v_ci and source = 'manual' and actor = v_user and rev = 1
     and ((field = 'what_text' and old_text = 'orig what' and new_text = 'new what')
       or (field = 'how_text'  and old_text = 'orig how'  and new_text = 'new how'));
  if v_n <> 2 then raise exception 'FAIL expected 2 history rows, got %', v_n; end if;
  select count(*) into v_n from public.report_text_history
   where report_id = v_ci and new_hash = encode(sha256(convert_to('new what', 'UTF8')), 'hex');
  if v_n <> 1 then raise exception 'FAIL new_hash not sha256 of new_text'; end if;

  -- Non-narrative change keeps the rev and writes no history.
  update public.sa_critical_incidents set status = 'resolved' where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 1 then raise exception 'FAIL status change moved rev to %', v_rev; end if;
  select count(*) into v_n from public.report_text_history where report_id = v_ci;
  if v_n <> 2 then raise exception 'FAIL status change wrote history (% rows)', v_n; end if;

  -- Direct writes of the counter are overridden (reset and advance).
  update public.sa_critical_incidents set narrative_rev = 0 where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 1 then raise exception 'FAIL direct reset took effect (%)', v_rev; end if;
  update public.sa_critical_incidents set narrative_rev = 99 where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 1 then raise exception 'FAIL direct advance took effect (%)', v_rev; end if;

  -- Null-clearing a field is a change (history row, rev bump).
  update public.sa_critical_incidents set how_text = null where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  if v_rev <> 2 then raise exception 'FAIL null-clear rev expected 2 got %', v_rev; end if;
  select count(*) into v_n from public.report_text_history
   where report_id = v_ci and field = 'how_text' and new_text is null and new_hash is null;
  if v_n <> 1 then raise exception 'FAIL null-clear not recorded'; end if;

  -- UIR: when_text is NOT narrative (no bump), what_text is.
  update public.guard_uirs set when_text = '2026-01-01T10:00' where id = v_uir;
  select narrative_rev into v_rev from public.guard_uirs where id = v_uir;
  if v_rev <> 0 then raise exception 'FAIL uir when_text bumped rev'; end if;
  update public.guard_uirs set what_text = 'uir what 2' where id = v_uir;
  select narrative_rev into v_rev from public.guard_uirs where id = v_uir;
  if v_rev <> 1 then raise exception 'FAIL uir what_text rev expected 1 got %', v_rev; end if;
  select count(*) into v_n from public.report_text_history where kind = 'uir' and report_id = v_uir;
  if v_n <> 1 then raise exception 'FAIL uir history rows %', v_n; end if;

  -- Service-role / maintenance write: actor is null.
  perform set_config('request.jwt.claims', '', true);
  update public.guard_uirs set why_text = 'maintenance' where id = v_uir;
  select count(*) into v_n from public.report_text_history
   where kind = 'uir' and report_id = v_uir and field = 'why_text' and actor is null;
  if v_n <> 1 then raise exception 'FAIL maintenance write actor not null'; end if;

  raise notice 'narrative rev + history proof: DB PART PASS';
end
$proof$;

-- authenticated has no privilege on the history table.
set local role authenticated;
do $grants$
begin
  begin
    perform 1 from public.report_text_history limit 1;
    raise exception 'FAIL authenticated could read report_text_history';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.report_text_history (kind, report_id, field, rev) values ('ci', gen_random_uuid(), 'what_text', 0);
    raise exception 'FAIL authenticated could insert report_text_history';
  exception when insufficient_privilege then null;
  end;
  raise notice 'narrative rev + history proof: ALL PASS';
end
$grants$;
reset role;

rollback;
