-- Column grants of public.detachments and public.clients (migration site_and_company_contact_columns), and the three functions
-- that go with them, executed as the REAL session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Logins share one database role, so a column is open to all of them or to none; each kind of account is asserted anyway.
-- pg_temp.refused(table, mode) = the columns a read is refused for, by name, each tried alone:
--   mode select = in the select list · where = as a filter · order = in ORDER BY. A code other than 42501 is printed with it.
-- A column added to either table without a grant shows up here, before a screen that reads it is refused.
-- Users: 1 super_admin · 2 admin · 3 supervisor · 4 SA · 5 guard · 6 INACTIVE admin
-- Sites: 1 own recipients · 2 company recipients only · 3 no company, no recipients · 4 both lists empty · 5 both lists set ·
--        6 main and 7 its future sub (company B)
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('51c00000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('51c00000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.c(n int) returns uuid language sql immutable as $$ select ('51c00000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e() returns uuid language sql immutable as $$ select '51c00000-0000-4000-8000-0000000e0001'::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.refused(p_table text, p_mode text) returns text language plpgsql as $$
declare
  v_out text[] := '{}';
  c text;
begin
  for c in select a.attname::text from pg_attribute a
            where a.attrelid = format('public.%I', p_table)::regclass and a.attnum > 0 and not a.attisdropped
            order by a.attname collate "C"
  loop
    begin
      execute format(case p_mode
        when 'select' then 'select %1$I from public.%2$I limit 1'
        when 'where'  then 'select id from public.%2$I where %1$I is not null limit 1'
        else               'select id from public.%2$I order by %1$I limit 1' end, c, p_table);
    exception when insufficient_privilege then v_out := v_out || c;
              when others then v_out := v_out || (c || '!' || sqlstate);
    end;
  end loop;
  return array_to_string(v_out, ' ');
end $$;
create function pg_temp.refused_as(n int, p_table text, p_mode text) returns text language plpgsql as $$
begin perform pg_temp.act(n); return pg_temp.refused(p_table, p_mode); end $$;
create function pg_temp.closed(p_table text) returns text language sql immutable as $$ select case p_table
  when 'detachments' then
    'client_email_recipients contact_name contact_number contact_position dmc_signatory_email dmc_signatory_name dmc_signatory_phone dmc_signatory_title email franchise_owner primary_contact'
  else 'client_email_bcc client_email_cc client_email_recipients dmc_portal_email dmc_portal_signatory_name' end $$;
-- The two figures of ci_stats that say how many sites with an incident have nobody to e-mail.
create function pg_temp.no_recipient_figures() returns text language sql volatile as $$
  select concat_ws('/', s->'delivery'->>'sites_without_recipient', s->'data_quality'->>'sites_without_recipient')
    from (select public.ci_stats(jsonb_build_object('from', '2019-03-01', 'to', '2019-04-01', 'by', 'month', 'basis', 'incident',
                                                    'keys', jsonb_build_array('delivery', 'data_quality'))) s) q $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-sit-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) i;
update public.profiles p set roles = v.roles, status = v.status
  from (values (1, array['super_admin','admin'], 'active'), (2, array['admin'], 'active'), (3, array['supervisor'], 'active'),
               (4, array['sa'], 'active'), (5, array['guard'], 'active'), (6, array['admin'], 'inactive')
       ) v(n, roles, status)
 where p.id = pg_temp.u(v.n);
insert into public.clients (id, name, client_email_recipients) values
  (pg_temp.c(1), 'pgTAP Sit Company A', array['a@pgtap.invalid']),
  (pg_temp.c(2), 'pgTAP Sit Company B', '{}');
insert into public.detachments (id, name, area, city, client_id, start_date, client_email_recipients)
select pg_temp.d(v.n), 'pgTAP Sit ' || v.n, 'NCR', 'Pgtap City', case when v.co is null then null else pg_temp.c(v.co) end, '2019-01-01', v.list
  from (values (1, 2, array['s1@pgtap.invalid']), (2, 1, '{}'::text[]), (3, null::int, '{}'), (4, 2, '{}'),
               (5, 1, array['s5@pgtap.invalid']), (6, 2, '{}'), (7, 2, '{}')) v(n, co, list);
insert into public.employees (id, employee_type, user_id, linked_user_ids) values (pg_temp.e(), 'sa', pg_temp.u(4), '{}');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(2), pg_temp.e(), 'Security Assistant');
insert into public.sa_critical_incidents (submitted_by, sa_id, detachment_id, incident_date, risk_category, status)
select pg_temp.u(4), pg_temp.e(), pg_temp.d(i), '2019-03-10 12:00+08', 'blue', 'email_sent' from generate_series(1, 5) i;

-- ===== every kind of login: exactly the closed columns are refused, in all three places a column can be named =====
-- Failure caught: a contact column left readable, or a column a screen needs closed with it.
set local role authenticated;
select is(pg_temp.refused_as(n, t, m), pg_temp.closed(t), who || ': ' || t || ' columns refused (' || m || ')')
  from (values (1, 'super_admin'), (2, 'admin'), (3, 'supervisor'), (4, 'SA'), (5, 'guard')) p(n, who),
       (values ('detachments'), ('clients')) t(t), (values ('select'), ('where'), ('order')) m(m);

-- ===== writes, judged by the stored values =====
-- Failure caught: a save of the contact fields refused once their columns cannot be read.
select pg_temp.act(2);
select lives_ok($$ update public.detachments set primary_contact = 'pgTAP Person', contact_number = '0900 000 0001', contact_name = 'pgTAP Name',
    contact_position = 'Manager', email = 'site@pgtap.invalid', client_email_recipients = array['new@pgtap.invalid'],
    dmc_signatory_name = 'pgTAP Signer', dmc_signatory_title = 'Head', dmc_signatory_email = 'signer@pgtap.invalid',
    dmc_signatory_phone = '0900 000 0002', franchise_owner = 'pgTAP Owner', remarks = 'edited' where id = pg_temp.d(6) $$,
  'an admin saves a site with its contact fields');
select pg_temp.act(1);
select lives_ok($$ update public.clients set client_email_recipients = array['b@pgtap.invalid'], client_email_cc = array['cc@pgtap.invalid'],
    client_email_bcc = array['bcc@pgtap.invalid'], dmc_portal_email = 'portal@pgtap.invalid', dmc_portal_signatory_name = 'pgTAP Portal',
    partner_since = '2019-01-01' where id = pg_temp.c(2) $$,
  'an admin who may edit companies saves one with its contact fields');
-- Failure caught: the sub-detachment rules reading the parent's whole row, which refuses every link.
select pg_temp.act(2);
select lives_ok($$ update public.detachments set parent_detachment_id = pg_temp.d(6) where id = pg_temp.d(7) $$,
  'an admin links a sub-detachment to its main');
select throws_ok($$ update public.detachments set parent_detachment_id = pg_temp.d(2) where id = pg_temp.d(6) $$,
  '23514', null, '... and the rules still judge the parent: a main of another company is refused');
reset role;
select is((select concat_ws('/', primary_contact, contact_number, contact_name, contact_position, email, client_email_recipients[1],
             dmc_signatory_name, dmc_signatory_title, dmc_signatory_email, dmc_signatory_phone, franchise_owner, remarks)
             from public.detachments where id = pg_temp.d(6)),
          'pgTAP Person/0900 000 0001/pgTAP Name/Manager/site@pgtap.invalid/new@pgtap.invalid/pgTAP Signer/Head/signer@pgtap.invalid/0900 000 0002/pgTAP Owner/edited',
          'the site''s contact fields are stored');
select is((select concat_ws('/', client_email_recipients[1], client_email_cc[1], client_email_bcc[1], dmc_portal_email,
             dmc_portal_signatory_name, partner_since) from public.clients where id = pg_temp.c(2)),
          'b@pgtap.invalid/cc@pgtap.invalid/bcc@pgtap.invalid/portal@pgtap.invalid/pgTAP Portal/2019-01-01', 'the company''s contact fields are stored');
select is((select parent_detachment_id from public.detachments where id = pg_temp.d(7)), pg_temp.d(6), 'the sub-detachment link is stored');
-- Company B has a list from here on only because of the save above; put it back for the figures below.
update public.clients set client_email_recipients = '{}' where id = pg_temp.c(2);
update public.detachments set client_email_recipients = '{}' where id = pg_temp.d(6);

-- Failure caught: the SA column guard or the SA's own save broken by the new grants.
set local role authenticated;
select pg_temp.act(4);
select lives_ok($$ update public.detachments set duty_ds_start = '07:00', duty_ds_end = '19:00' where id = pg_temp.d(2) $$,
  'an SA saves the duty window of a site of their own company');
select throws_ok($$ update public.detachments set contact_number = '0900 000 0009' where id = pg_temp.d(2) $$,
  '42501', 'An SA may only change a store''s duty windows.', 'an SA still cannot change a contact field');
reset role;
select is((select concat_ws('/', duty_ds_start, duty_ds_end, coalesce(contact_number, 'none')) from public.detachments where id = pg_temp.d(2)),
          '07:00:00/19:00:00/none', 'the window is stored and the contact field is untouched');

-- ===== has-recipient figures: as the old rule =====
-- Failure caught: a dashboard figure that changes (a list missed on the site or the company side), or ci_stats refused.
select is((select string_agg(right(d.id::text, 1), '' order by d.id)
             from public.detachments d left join public.clients cl on cl.id = d.client_id
            where d.id in (select pg_temp.d(i) from generate_series(1, 7) i)
              and (coalesce(array_length(d.client_email_recipients, 1), 0) > 0 or coalesce(array_length(cl.client_email_recipients, 1), 0) > 0)),
          '125', 'the old rule, read by the test owner: sites 1, 2 and 5 have a recipient');
set local role authenticated;
select pg_temp.act(2);
select is(pg_temp.no_recipient_figures(), '2/2', 'an active admin: sites 3 and 4 have nobody to e-mail');
select pg_temp.act(4);
select is(pg_temp.no_recipient_figures(), '2/2', 'an SA: the same figures');

-- ===== ci_detachments_with_recipient(): ids only, and only for an active account =====
select is((select string_agg(right(x::text, 1), '' order by x) from public.ci_detachments_with_recipient() x
            where x in (select pg_temp.d(i) from generate_series(1, 7) i)), '125', 'an active login gets the ids of the sites with a recipient');
-- Failure caught: the function answering a switched-off account, which the two tables' read rules do not.
select pg_temp.act(6);
select is((select count(*)::int from public.ci_detachments_with_recipient()), 0, 'an INACTIVE account gets no rows');
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.ci_detachments_with_recipient()), 0, 'a login''s role with no claims gets no rows');
reset role;
select is((select count(*)::int from public.ci_detachments_with_recipient() x where x in (select pg_temp.d(i) from generate_series(1, 7) i)),
          3, 'a plain database session gets all');
set local role anon;
select throws_ok($$ select public.ci_detachments_with_recipient() $$, '42501', null, 'a visitor cannot execute it');
reset role;

-- ===== the server reads every column of both tables =====
-- Failure caught: recipients or contacts lost to the server, so that an e-mail goes out to nobody.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.refused('detachments', 'select') || pg_temp.refused('clients', 'select'), '', 'the service role reads every column of both tables');
select is((select count(*)::int from public.ci_detachments_with_recipient() x where x in (select pg_temp.d(i) from generate_series(1, 7) i)),
          3, 'the service role gets all');
reset role;

select * from finish();
rollback;
