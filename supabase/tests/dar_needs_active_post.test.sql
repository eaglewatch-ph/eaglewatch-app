-- Proof for 20270317100000_dar_needs_active_post.sql (a site with DAR on keeps at least one active post), run by `supabase test db`.
-- Each assertion names the production failure it catches. The two-session races are in scripts/sql-arms/20270317100000-dar-needs-active-post.mjs.
-- `set constraints all immediate` fires the deferred check inside this transaction. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('31700000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.off_on(n int) returns text language sql immutable as $$ select format('update public.detachments set is_dar_enabled = true where id = %L', pg_temp.u(n)) $$;
create function pg_temp.deactivate(n int) returns text language sql immutable as $$ select format('update public.detachment_posts set is_active = false where id = %L', pg_temp.u(n)) $$;

\set off_msg 'This site has no active posts yet. Add its posts first, then turn DAR on.'
\set on_msg 'DAR is on at this site, so it needs at least one active post. Add another post first, or turn DAR off.'

insert into auth.users (id, email, aud, role) values (pg_temp.u(1), 'pgtap-dnp-admin@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
insert into public.clients (id, name) values (pg_temp.u(2), 'pgTAP DNP client');

create function pg_temp.site(n int, p_dar boolean) returns void language sql as $$
  insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
  values (pg_temp.u(n), 'pgTAP DNP site ' || n, 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', p_dar) $$;

-- site 14 is a site from before the rule (DAR on, no post): the insert check is off for that one row
alter table public.detachments disable trigger zz_detachments_dar_needs_post_ins_trg;
select pg_temp.site(14, true);
set constraints all immediate; -- ALTER TABLE refuses while other deferred triggers are pending on the table
set constraints all deferred;
alter table public.detachments enable trigger zz_detachments_dar_needs_post_ins_trg;

-- sites 10-13 DAR off, 15-23 DAR on with their posts added below, in the same transaction
select pg_temp.site(n, n >= 14) from generate_series(10, 23) n where n <> 14;

-- post id = site number * 10 + k (also its display_order, which is unique per site)
create function pg_temp.post(p_site int, p_k int, p_active boolean default true) returns void language sql as $$
  insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, is_active)
  values (pg_temp.u(p_site * 10 + p_k), pg_temp.u(p_site), 'P' || p_site || '-' || p_k, 'Post', p_site * 10 + p_k, p_active) $$;
select pg_temp.post(11, 1, false);
select pg_temp.post(12, 1);
select pg_temp.post(13, 1), pg_temp.post(13, 2);
select pg_temp.post(n, 1) from generate_series(15, 17) n;
select pg_temp.post(18, 1), pg_temp.post(18, 2);
select pg_temp.post(n, 1) from generate_series(19, 23) n;

set constraints all immediate;

-- ===== a new site ===========================================================================================================
set constraints all deferred;
-- catches: a site created with DAR on and nobody able to file its hours
select throws_ok($$ select pg_temp.site(24, true); set constraints all immediate $$, 'P0001', :'off_msg', 'insert with DAR on and no post is refused at commit');
-- catches: a site and its first post no longer being creatable together
select lives_ok($$ select pg_temp.site(25, true); select pg_temp.post(25, 1); set constraints all immediate $$, 'insert with DAR on plus its first post in one transaction');
set constraints all deferred;
-- catches: the insert check reaching sites that do not file DARs
select lives_ok($$ select pg_temp.site(26, false); set constraints all immediate $$, 'insert with DAR off is not checked');
set constraints all deferred;
-- catches: a new site's id changed before commit, so the insert check looks for a site that is no longer there
select throws_ok($$ select pg_temp.site(27, true); update public.detachments set id = pg_temp.u(28) where id = pg_temp.u(27); set constraints all immediate $$,
  'P0001', :'off_msg', 'a new DAR site with no post cannot be given another id before commit');
set constraints all immediate;

-- ===== switching DAR on / giving it a start date ==============================================================================
-- catches: DAR switched on where nobody can file it, so nobody can enter the site's hours
select throws_ok(pg_temp.off_on(10), 'P0001', :'off_msg', 'off -> on is refused at a site with no post');
select throws_ok(pg_temp.off_on(11), 'P0001', :'off_msg', 'off -> on is refused at a site with only an inactive post');
-- catches: the trigger refusing a healthy site
select lives_ok(pg_temp.off_on(12), 'off -> on is allowed with one active post');
-- catches: an already-ON site with no post becoming uneditable
select lives_ok(format('update public.detachments set name = %L where id = %L', 'pgTAP DNP renamed', pg_temp.u(14)), 'a site already on with no post can still be renamed');
select lives_ok(format('update public.detachments set dar_owns_hours_from = null where id = %L', pg_temp.u(14)), 'and its DAR hours period can still be stopped');
-- catches: the DAR taking over payroll hours again (a new start date) at a site with no post
select throws_ok(format('update public.detachments set dar_owns_hours_from = current_date + 30 where id = %L', pg_temp.u(14)), 'P0001', :'off_msg', 'a start date is refused at a site with no post');
select pg_temp.post(14, 1);
select lives_ok(format('update public.detachments set dar_owns_hours_from = current_date + 30 where id = %L', pg_temp.u(14)), 'a start date is allowed once the site has a post');

-- ===== DAR on: the last active post ===========================================================================================
-- catches: each of the three ways a DAR site can be left with no post
select throws_ok(pg_temp.deactivate(151), 'P0001', :'on_msg', 'deactivating the last post is refused');
select throws_ok(format('delete from public.detachment_posts where id = %L', pg_temp.u(161)), 'P0001', :'on_msg', 'deleting the last post is refused');
select throws_ok(format('update public.detachment_posts set detachment_id = %L where id = %L', pg_temp.u(12), pg_temp.u(171)), 'P0001', :'on_msg', 'moving the last post away is refused');
select is((select count(*)::int from public.detachment_posts where id in (pg_temp.u(151), pg_temp.u(161), pg_temp.u(171)) and is_active
             and detachment_id in (pg_temp.u(15), pg_temp.u(16), pg_temp.u(17))), 3, 'the refused writes changed nothing');
-- catches: ordinary post upkeep being blocked
select lives_ok(pg_temp.deactivate(181), 'deactivating one of two posts is allowed');
-- catches: an inactive post counting as cover for the last active one
select throws_ok(pg_temp.deactivate(182), 'P0001', :'on_msg', 'the remaining one is then refused');

-- ===== only the state at COMMIT counts ========================================================================================
set constraints all deferred;
-- catches: replacing the only post being refused because the deactivate came first
select lives_ok(format($$ update public.detachment_posts set is_active = false where id = %L;
  insert into public.detachment_posts (detachment_id, post_code, post_name, display_order) values (%L, 'P19-2', 'New post', 999);
  set constraints all immediate $$, pg_temp.u(191), pg_temp.u(19)), 'deactivate the last post and add another in one transaction');
set constraints all deferred;
-- catches: a merge of a DAR site (every post moved off, then the site deleted) being refused
select lives_ok(format($$ update public.detachment_posts set detachment_id = %L where id = %L;
  delete from public.detachments where id = %L;
  set constraints all immediate $$, pg_temp.u(12), pg_temp.u(201), pg_temp.u(20)), 'move the posts off a DAR site and delete it in one transaction');
set constraints all deferred;
-- catches: a site with DAR on no longer being deletable because its posts cascade
select lives_ok(format($$ delete from public.detachments where id = %L; set constraints all immediate $$, pg_temp.u(21)), 'deleting a DAR site cascades its posts');
select is((select count(*)::int from public.detachment_posts where detachment_id = pg_temp.u(21)), 0, 'the posts went with the site');

-- ===== DAR off: nothing is checked ============================================================================================
set constraints all immediate;
-- catches: the rule reaching sites that do not file DARs
select lives_ok(pg_temp.deactivate(131), 'DAR off: deactivate');
select lives_ok(format('update public.detachment_posts set detachment_id = %L where id = %L', pg_temp.u(10), pg_temp.u(132)), 'DAR off: move the last post away');
select lives_ok(format('delete from public.detachment_posts where id = %L', pg_temp.u(132)), 'DAR off: delete the last post');

-- ===== apply_post_proposal ====================================================================================================
set constraints all deferred;
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at) values
  (pg_temp.u(901), pg_temp.u(22), 'submitted', pg_temp.u(1), now()),
  (pg_temp.u(902), pg_temp.u(23), 'submitted', pg_temp.u(1), now());
-- the deactivate is applied BEFORE the create
insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, sort_order, post_code, post_name, note)
select pg_temp.u(v.proposal), 'deactivate', p.id, p.updated_at, 0, p.post_code, p.post_name, 'closing'
  from (values (901, 221), (902, 231)) v(proposal, post) join public.detachment_posts p on p.id = pg_temp.u(v.post);
insert into public.detachment_post_proposal_items (proposal_id, op, sort_order, post_code, post_name, shift_filter, days_active, post_type) values
  (pg_temp.u(901), 'create', 1, 'P22-2', 'New post', 'BOTH', array['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], 'temporary');
-- catches: an approval that replaces the only post being refused halfway through
select lives_ok(format('select public.apply_post_proposal(%L, %L, false); set constraints all immediate', pg_temp.u(901), pg_temp.u(1)), 'apply: replacing the only post is allowed');
select is((select string_agg(post_code, ',') from public.detachment_posts where detachment_id = pg_temp.u(22) and is_active), 'P22-2', 'apply: the new post is the active one');
set constraints all deferred;
-- catches: an approval that empties a DAR site going through
select throws_ok(format('select public.apply_post_proposal(%L, %L, false); set constraints all immediate', pg_temp.u(902), pg_temp.u(1)), 'P0001', :'on_msg', 'apply: deactivating every post at a DAR site is refused');
select is((select status from public.detachment_post_proposals where id = pg_temp.u(902)), 'submitted', 'apply: the refused request stays submitted');

-- ===== an admin's own session =================================================================================================
set constraints all immediate;
-- catches: the refusal turning into a permission error (or passing) for the signed-in admin who does the edit
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select throws_ok(format('update public.detachment_posts set is_active = false where detachment_id = %L', pg_temp.u(19)),
  'P0001', :'on_msg', 'authenticated admin: deactivating the last post gets the same sentence');
select throws_ok(pg_temp.off_on(10), 'P0001', :'off_msg', 'authenticated admin: switching DAR on with no post gets the same sentence');
reset role;

-- ===== grants =================================================================================================================
-- catches: a session role able to call either trigger function
select ok(not has_function_privilege(r, f, 'EXECUTE'), format('deny: %s cannot execute %s', r, f))
  from unnest(array['anon', 'authenticated']) r, unnest(array['public.detachments_dar_needs_post()', 'public.detachment_posts_keep_one_for_dar()']) f;

select * from finish();
rollback;
