-- Proof for 20270319110000_apply_post_proposal_checked.sql (an approval is held to the revision the admin confirmed), run by `supabase test db`.
-- Each assertion names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('31900000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- the approval of request 901 at the given version (SQL text, for lives_ok / throws_ok)
create function pg_temp.approve(p_version timestamptz, p_dar boolean default false) returns text language sql as $$
  select format('select public.apply_post_proposal_checked(%L, %L, %L::boolean, %L::timestamptz); set constraints all immediate',
    pg_temp.u(901), pg_temp.u(1), p_dar, p_version) $$;
create function pg_temp.version() returns timestamptz language sql as $$ select updated_at from public.detachment_post_proposals where id = pg_temp.u(901) $$;
create function pg_temp.untouched() returns text language sql as $$
  select (select status from public.detachment_post_proposals where id = pg_temp.u(901)) || ' ' ||
         (select count(*) from public.detachment_posts where detachment_id = pg_temp.u(10))::text $$;

\set changed_msg 'This request was changed after you opened it, so nothing was approved. Reload the page to see the changes, then approve it again.'
\set missing_msg 'The version of the request and the DAR choice are both required to approve it.'

insert into auth.users (id, email, aud, role) values (pg_temp.u(1), 'pgtap-apc-admin@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
insert into public.clients (id, name) values (pg_temp.u(2), 'pgTAP APC client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled)
values (pg_temp.u(10), 'pgTAP APC site', 'NCR', 'Pgtap City', pg_temp.u(2), '2025-01-01', 'operational', false);
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at)
values (pg_temp.u(901), pg_temp.u(10), 'submitted', pg_temp.u(1), now());
insert into public.detachment_post_proposal_items (proposal_id, op, sort_order, post_code, post_name, shift_filter, days_active, post_type)
values (pg_temp.u(901), 'create', 0, 'APC-1', 'New post', 'BOTH', array['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], 'temporary');

-- ===== refused: nothing is published ==========================================================================================
-- catches: a request changed and sent again since the admin read it being published unseen
select throws_ok(pg_temp.approve(pg_temp.version() - interval '1 microsecond'), 'P0001', :'changed_msg', 'deny: an outdated version is refused');
select is(pg_temp.untouched(), 'submitted 0', 'deny: the request stays submitted and no post is written');
-- catches: a call without the version skipping the check
select throws_ok(pg_temp.approve(null), 'P0001', :'missing_msg', 'deny: no version is refused');
-- catches: a null DAR choice reaching apply_post_proposal
select throws_ok(pg_temp.approve(pg_temp.version(), null), 'P0001', :'missing_msg', 'deny: no DAR choice is refused');
select is(pg_temp.untouched(), 'submitted 0', 'deny: still nothing written');

-- ===== grants =================================================================================================================
-- catches: a signed-in or anonymous caller approving with a DEFINER function
select ok(has_function_privilege('service_role', 'public.apply_post_proposal_checked(uuid, uuid, boolean, timestamptz)', 'EXECUTE'), 'allow: service_role may execute');
select ok(not has_function_privilege(r, 'public.apply_post_proposal_checked(uuid, uuid, boolean, timestamptz)', 'EXECUTE'), format('deny: %s cannot execute', r))
  from unnest(array['anon', 'authenticated']) r;

-- ===== allowed ================================================================================================================
-- catches: the check refusing the very revision the admin confirmed, or approving without applying
select lives_ok(pg_temp.approve(pg_temp.version()), 'allow: the matching version approves');
select is(pg_temp.untouched(), 'approved 1', 'allow: the request is approved and its post is live');

select * from finish();
rollback;
