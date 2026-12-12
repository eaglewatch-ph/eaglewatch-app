-- #2900 PR 3, round 1 R1-B11 (migration 20270128110000): gm_revert_movement reads the provenance hold, the newer-movement probe and the apply-time audit AFTER it has locked the guard and the movement.
-- Under REPEATABLE READ / SERIALIZABLE the caller keeps the snapshot it took BEFORE the lock wait; listing a hold takes only a key-share lock on the movement (no new row version), so such a caller
-- gets its FOR UPDATE and still misses the hold. The function refuses such a transaction (P0001), as gm_review_movement and the movement-delete guard do.
-- Its OWN file because the isolation level can only be set before the first query of a transaction; the READ COMMITTED paths are proved by gm_revert_movement.test.sql. Synthetic fixtures only; everything rolls back.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(3);

select is(current_setting('transaction_isolation'), 'repeatable read', 'setup: this file runs under REPEATABLE READ');

insert into auth.users (id, email, aud, role) values ('b6b6b6b6-0000-4000-8000-0000000000a2', 'pgtap-grvi@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b6b6b6b6-0000-4000-8000-0000000000a2';

create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return coalesce(r, 'null'); exception when others then return sqlstate || '|' || sqlerrm; end $f$;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

-- catches (R1-B11): a repeatable-read caller reverting a movement whose hold was committed after its snapshot began (the hold is invisible to it)
select is(pg_temp.try($q$select public.gm_revert_movement('{}'::jsonb)::text$q$), 'P0001|gm_revert_movement: run the revert on its own, not inside a repeatable-read or serializable transaction',
          'REPEATABLE READ: the revert is refused before any lock, with P0001');
-- deny: the isolation check sits behind the permission gate, so a caller without the right is still told 42501 first
select set_config('request.jwt.claims', '{"sub":"b6b6b6b6-0000-4000-8000-0000000000ff","role":"authenticated"}', true);
select is(left(pg_temp.try($q$select public.gm_revert_movement('{}'::jsonb)::text$q$), 5), '42501', 'a caller with no Deployment right is refused 42501 before the isolation check (the gate stays first)');

select * from finish();
rollback;
