-- Proof for 20270325100000_reactivate_detachment_post.sql (a request can bring a deactivated DAR post back), run by `supabase test db`.
-- Each assertion names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('32500000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.apply(p_request int) returns text language sql as $$
  select format('select public.apply_post_proposal(%L, %L, false); set constraints all immediate', pg_temp.u(p_request), pg_temp.u(1)) $$;
create function pg_temp.post(p_id int) returns text language sql as $$
  select concat_ws('|', is_active, post_code, post_name, display_order, coalesce(command_role, '-'), coalesce(ns_start::text, '-'))
    from public.detachment_posts where id = pg_temp.u(p_id) $$;
-- request 901 holds exactly this one item: post p_post coming back as it is stored, apart from what the arguments change
create function pg_temp.ask(p_post int, p_stale interval default '0', p_ns_start time default '19:00', p_ns_end time default '07:00',
  p_days text[] default array['monday','tuesday','wednesday','thursday','friday','saturday','sunday']) returns void language sql as $$
  delete from public.detachment_post_proposal_items where proposal_id = pg_temp.u(901);
  insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, post_code, post_name, shift_filter, days_active, post_type, ns_start, ns_end)
  select pg_temp.u(901), 'reactivate', p.id, p.updated_at - p_stale, 'ITEM-CODE', 'Back post', p.shift_filter, p_days, 'permanent',
         case when p.ns_start is not null then p_ns_start end, case when p.ns_end is not null then p_ns_end end
    from public.detachment_posts p where p.id = pg_temp.u(p_post) $$;

insert into auth.users (id, email, aud, role) values (pg_temp.u(1), 'pgtap-rdp-admin@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
insert into public.clients (id, name) values (pg_temp.u(2), 'pgTAP RDP client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
values (pg_temp.u(10), 'pgTAP RDP site', 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', false);
-- R-1 deactivated while still holding the DC role; R-2 a deactivated night post with its own hours; R-3 active
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, shift_filter, command_role, post_type, is_active, ns_start, ns_end) values
  (pg_temp.u(11), pg_temp.u(10), 'R-1', 'Old post', 20, 'DS', 'dc', 'permanent', false, null, null),
  (pg_temp.u(12), pg_temp.u(10), 'R-2', 'Old night post', 30, 'NS', null, 'permanent', false, '19:00', '07:00'),
  (pg_temp.u(13), pg_temp.u(10), 'R-3', 'Open post', 10, 'DS', null, 'permanent', true, null, null);
-- an area at the site, and one at another site
insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
values (pg_temp.u(30), 'pgTAP RDP other site', 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', false);
insert into public.inspection_quadrants (id, detachment_id, name, sort_order) values
  (pg_temp.u(31), pg_temp.u(10), 'Own area', 10), (pg_temp.u(32), pg_temp.u(30), 'Other area', 10);
-- two day guards authorised, no night guard
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count)
values (pg_temp.u(10), 'increase', 'day', 'permanent', '2025-01-01', 2, 2, 2, 2, 2, 2, 2);
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at)
values (pg_temp.u(901), pg_temp.u(10), 'submitted', pg_temp.u(1), now());

-- ===== what an item may carry ================================================================================================
-- catches: a post coming back holding a command role the site's one-DC index or a merge did not reserve
select throws_ok(format($$ insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, post_code, post_name, shift_filter, days_active, post_type, command_role)
  values (%L, 'reactivate', %L, now(), 'R-1', 'Back post', 'DS', array['monday'], 'permanent', 'dc') $$, pg_temp.u(901), pg_temp.u(11)), '23514', null, 'deny: a reactivate item with a command role');
-- catches: a post coming back with no name or shift written over its row
select throws_ok(format($$ insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at) values (%L, 'reactivate', %L, now()) $$,
  pg_temp.u(901), pg_temp.u(11)), '23514', null, 'deny: a reactivate item without the post fields');

-- ===== refused: nothing is published =========================================================================================
select pg_temp.ask(12);
-- catches: the gate not counting a post that comes back (the message also shows unchanged stored hours need no IDOF)
select throws_ok(pg_temp.apply(901), 'P0001', 'Mon NS: 1 permanent posts vs 0 authorized by IDOF', 'deny: over the IDOF headcount');
select pg_temp.ask(12, p_ns_start => '18:00');
-- catches: a reactivation changing duty hours with no IDOF behind it
select throws_ok(pg_temp.apply(901), 'P0001', 'duty-hour changes need an IDOF linked before approval', 'deny: other hours, no IDOF');
select pg_temp.ask(12, p_ns_start => null, p_ns_end => null);
-- catches: clearing the stored hours passing as no change
select throws_ok(pg_temp.apply(901), 'P0001', 'duty-hour changes need an IDOF linked before approval', 'deny: cleared hours, no IDOF');
select pg_temp.ask(11, p_stale => '1 microsecond');
-- catches: a post edited since the request captured it being overwritten
select throws_ok(pg_temp.apply(901), 'EWT01', null, 'deny: stale post version');
select pg_temp.ask(11, p_days => '{}');
-- catches: a post coming back that no day lists
select throws_ok(pg_temp.apply(901), 'P0001', 'post ITEM-CODE has no active days', 'deny: no active day');
select pg_temp.ask(13);
-- catches: a request made before somebody else brought the post back rewriting the working post
select throws_ok(pg_temp.apply(901), 'P0001', 'Post R-3 is already active. Remove it from this request and send it again.', 'deny: already active');
-- catches: a request putting a post under another site's area, which would then list this site's post
select pg_temp.ask(11);
update public.detachment_post_proposal_items set area_id = pg_temp.u(32) where proposal_id = pg_temp.u(901);
select throws_ok(pg_temp.apply(901), 'P0001', 'The area chosen for post R-1 is not at this site. Choose another area and send the request again.', 'deny: reactivate with another site''s area');
update public.detachment_post_proposal_items set op = 'update' where proposal_id = pg_temp.u(901);
select throws_ok(pg_temp.apply(901), 'P0001', 'The area chosen for post R-1 is not at this site. Choose another area and send the request again.', 'deny: update with another site''s area');
update public.detachment_post_proposal_items set op = 'create', post_id = null, post_code = 'R-9' where proposal_id = pg_temp.u(901);
select throws_ok(pg_temp.apply(901), 'P0001', 'The area chosen for post R-9 is not at this site. Choose another area and send the request again.', 'deny: create with another site''s area');
select pg_temp.ask(13);
-- catches: the headcount counting an already active post twice
select is((select count(*)::int from public.post_proposal_after_table(pg_temp.u(901)) where post_id = pg_temp.u(13)), 1, 'an already active post is counted once');
select is((select status from public.detachment_post_proposals where id = pg_temp.u(901)) || ' ' || pg_temp.post(11) || ' ' || pg_temp.post(12),
  'submitted f|R-1|Old post|20|dc|- f|R-2|Old night post|30|-|19:00:00', 'deny: the request stays submitted and no post changed');

-- ===== grants ================================================================================================================
-- catches: a signed-in or anonymous caller applying a request with a DEFINER function
select ok(has_function_privilege('service_role', 'public.apply_post_proposal(uuid, uuid, boolean)', 'EXECUTE'), 'allow: service_role may execute');
select ok(not has_function_privilege(r, 'public.apply_post_proposal(uuid, uuid, boolean)', 'EXECUTE'), format('deny: %s cannot execute', r))
  from unnest(array['anon', 'authenticated']) r;

-- ===== allowed ===============================================================================================================
select pg_temp.ask(11);
update public.detachment_post_proposal_items set area_id = pg_temp.u(31) where proposal_id = pg_temp.u(901);
-- catches: a reactivation within the IDOF being refused, or returning another row than the post's own
select is(public.apply_post_proposal(pg_temp.u(901), pg_temp.u(1), false), array[pg_temp.u(11)], 'allow: within the IDOF, applied to the post''s own row');
-- catches: the code or place in the list being rewritten from the item, or the old command role coming back with the post
select is(pg_temp.post(11), 't|R-1|Back post|20|-|-', 'allow: active again with its code and order, the new name and no command role');
select is((select status from public.detachment_post_proposals where id = pg_temp.u(901)), 'approved', 'allow: the request is approved');
-- catches: the area check refusing or dropping an area of the site itself
select is((select area_id from public.detachment_posts where id = pg_temp.u(11)), pg_temp.u(31), 'allow: the site''s own area is written');

-- catches: a post with stored hours needing an IDOF although they do not change
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date,
  sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count)
values (pg_temp.u(10), 'increase', 'night', 'permanent', '2025-01-01', 1, 1, 1, 1, 1, 1, 1);
update public.detachment_post_proposals set status = 'draft' where id = pg_temp.u(901);
update public.detachment_post_proposals set status = 'submitted' where id = pg_temp.u(901);
select pg_temp.ask(12);
select lives_ok(pg_temp.apply(901), 'allow: unchanged stored hours, no IDOF linked');
select is(pg_temp.post(12), 't|R-2|Back post|30|-|19:00:00', 'allow: the night post is back with its hours');

-- ===== a role handed over in one request (#635) ==============================================================================
-- R-4 holds DC, R-5 holds ADC, R-6 is a day post. The posts taking the roles sort BEFORE the ones giving them up.
insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
values (pg_temp.u(20), 'pgTAP RDP role site', 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', false);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, shift_filter, command_role, post_type, is_active) values
  (pg_temp.u(21), pg_temp.u(20), 'R-4', 'Old DC', 30, 'DS', 'dc', 'permanent', true),
  (pg_temp.u(22), pg_temp.u(20), 'R-5', 'Old ADC', 40, 'NS', 'adc', 'permanent', true),
  (pg_temp.u(23), pg_temp.u(20), 'R-6', 'Next DC', 10, 'DS', null, 'permanent', true),
  (pg_temp.u(24), pg_temp.u(20), 'R-7', 'Next ADC', 20, 'NS', null, 'permanent', true);
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at)
values (pg_temp.u(902), pg_temp.u(20), 'submitted', pg_temp.u(1), now());
insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, post_code, post_name, shift_filter, days_active, post_type, command_role, note, sort_order)
select pg_temp.u(902), v.op, p.id, p.updated_at, p.post_code, p.post_name, p.shift_filter, p.days_active, p.post_type, v.role, v.note, p.display_order
  from (values (23, 'update', 'dc', null), (24, 'update', 'adc', null), (21, 'deactivate', 'dc', 'closed'), (22, 'update', null, null)) v(n, op, role, note)
  join public.detachment_posts p on p.id = pg_temp.u(v.n);
-- catches: a role still held by a post being deactivated, or by one written later, refusing the post that takes it over
select lives_ok(pg_temp.apply(902), 'allow: DC and ADC handed over whatever the row order');
select is((select string_agg(pg_temp.post(n), ' ' order by n) from generate_series(21, 24) n),
  'f|R-4|Old DC|30|-|- t|R-5|Old ADC|40|-|- t|R-6|Next DC|10|dc|- t|R-7|Next ADC|20|adc|-', 'allow: a deactivated post keeps no role and the two roles moved');


-- ===== a deactivated post takes no update ====================================================================================
-- R-8 is the DC post being closed, R-9 a deactivated day post the same request hands the role to
insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
values (pg_temp.u(40), 'pgTAP RDP closed site', 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', false);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, shift_filter, command_role, post_type, is_active) values
  (pg_temp.u(41), pg_temp.u(40), 'R-8', 'Current DC', 10, 'DS', 'dc', 'permanent', true),
  (pg_temp.u(42), pg_temp.u(40), 'R-9', 'Closed post', 20, 'DS', null, 'permanent', false);
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at)
values (pg_temp.u(903), pg_temp.u(40), 'submitted', pg_temp.u(1), now());
insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, post_code, post_name, shift_filter, days_active, post_type, command_role, note, sort_order)
select pg_temp.u(903), v.op, p.id, p.updated_at, p.post_code, p.post_name, p.shift_filter, p.days_active, p.post_type, v.role, v.note, v.ord
  from (values (42, 'update', 'dc', null, 0), (41, 'deactivate', null, 'closed', 1)) v(n, op, role, note, ord)
  join public.detachment_posts p on p.id = pg_temp.u(v.n);
-- catches: the DC role moving onto a post that stays deactivated, where no working post can then take it
select throws_ok(pg_temp.apply(903), 'P0001', 'Post R-9 is deactivated. Use Reactivate to bring it back, then send the request again.', 'deny: update of a deactivated post');
update public.detachment_posts set is_active = true where id = pg_temp.u(42);
update public.detachment_post_proposal_items i set expected_updated_at = p.updated_at
  from public.detachment_posts p where p.id = i.post_id and i.proposal_id = pg_temp.u(903);
-- catches: the refusal also stopping the ordinary hand-over to a working post
select lives_ok(pg_temp.apply(903), 'allow: the same request once the post is active');
select is(pg_temp.post(41) || ' ' || pg_temp.post(42), 'f|R-8|Current DC|10|-|- t|R-9|Closed post|20|dc|-', 'allow: the role moved to the working post');

select * from finish();
rollback;
