-- Super Admin "Merge into another store": three hardenings around the wrapper merge_detachment_as (20270225100300). merge_detachment is not touched.
--
-- 1. A long merge was cut off by the API statement timeout. The roles that reach the database through PostgREST carry their own limit (the
--    `authenticator` role: statement_timeout = 8s, lock_timeout = 8s; service_role has no setting of its own), so a service-role RPC ran under 8s and
--    a longer merge was cancelled (query_canceled) each time it was tried. The function now carries `set statement_timeout = '45s'`. The mechanism is PostgREST's
--    db-hoisted-tx-settings (PostgREST >= 12.1; its default list includes statement_timeout): before it calls a function, PostgREST reads the
--    function's proconfig and applies the hoisted entries to the TRANSACTION with set_config(..., is_local = true), i.e. BEFORE the statement runs.
--    A plain function-level SET on its own would NOT help: Postgres arms the statement timer when the statement starts, and a SET applied at function
--    entry does not re-arm the timer of the statement that is already running. 45s stays under the 60s maxDuration of the /dashboard route tree
--    (app/dashboard/layout.tsx), which is the server action's budget on Vercel: the database gives up and rolls back before the page does, so the admin
--    gets the app's "took too long, nothing changed" text rather than a lost reply. merge_detachment's own lock_timeout (15s) was never reached under 8s
--    and is now.
--
-- 2. A row naming the old store through a column with no foreign key could survive the merge. These columns have no foreign key, so nothing stops
--    a row that names src from being written between merge_detachment's moves and its DELETE of src (or from being missed by a move): after the delete
--    the row would point at a store that no longer exists, and no foreign-key after-check can see it. AFTER merge_detachment returns, this wrapper
--    checks the four places that re-point such columns (licence_applied_ops, licence_status_changes, employee_document_records.filing_site_id,
--    doc201_licence_notice_outbox supervisor rows) and refuses, rolling the whole merge back, if any row still names src EXCEPT the rows
--    merge_detachment leaves on purpose, judged by the same predicates it uses:
--      - a licence ledger row / status change whose two stores are src and dst and whose status is not 'borrowed' (the R1-B1 carve-out: one write
--        moved the guard between the two stores, and relabelling both sides would make them equal);
--      - a supervisor outbox row that kept the old id because a terminal row's key was already taken at dst (the twin at dst proves it), or that this
--        merge superseded (its before-image is in detachment_merge_rows for this merge).
--    The check lives in the wrapper, not in merge_detachment, so the large function is not redefined and its lock order is untouched; the wrapper
--    already holds the post-merge name check. Nothing is locked or read before the merge, so merge_detachment's lock order stays first.
--
-- 3. A concurrent write could still point a filing at the old store. employee_document_records.filing_site_id has no foreign key, and merge_detachment
--    locks only the rows already at src (and src itself FOR UPDATE), so another session's INSERT or UPDATE naming src, uncommitted when the merge runs,
--    is neither held back nor visible to the after-check above: it could commit a dangling reference afterwards. The new trigger (function edr_filing_site_exists)
--    gives the column the missing foreign-key behaviour: before a write that sets filing_site_id (a new row, or a changed value) it takes FOR KEY SHARE on
--    that store's row, so it waits for the merge's FOR UPDATE on src, then finds the store gone and refuses in plain English (P0001). The merge's own
--    UPDATE src -> dst passes: dst is already locked by the same transaction. Existing rows are not re-judged: the column is a snapshot kept on purpose
--    after a store is removed (20270108100300), so only a write that names a store is checked. The column is not always typed by the caller:
--    edr_resignation_filing derives it from employees.detachment_id on a letter's INSERT and on an UPDATE of document_type_id or expiry_date. So the
--    trigger is named zz_edr_filing_site_exists (BEFORE triggers fire in name order; 'z' sorts after every other trigger on the table) and fires on every
--    INSERT and UPDATE, not only `UPDATE OF filing_site_id` (a column list matches the statement's SET list, not a value another trigger sets); the
--    function returns at once when the value is NULL or unchanged. SECURITY DEFINER with a pinned search_path because a session role may not hold the
--    UPDATE right on detachments that a row lock needs; EXECUTE is revoked from everyone (a trigger function needs no grant). The after-check above stays
--    as the backstop for any write that bypasses triggers.
--
-- Everything else in the wrapper is as in 20270225100300: SECURITY DEFINER, the same search_path, the admin-tier actor check, the claims set_config,
-- the expected-name check, and the service_role-only ACL (re-asserted below).
create or replace function public.merge_detachment_as(p_src uuid, p_dst uuid, p_actor uuid, p_expected_name text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
set statement_timeout = '45s'
as $fn$
declare
  v_roles  text[];
  v_status text;
  v_name   text;
  v_merge  uuid;
begin
  select p.roles, p.status into v_roles, v_status from profiles p where p.id = p_actor;
  if p_actor is null or not found or v_status is distinct from 'active' or not public.has_admin_tier_role(coalesce(v_roles, '{}'::text[])) then
    raise exception 'Only an admin can merge stores.' using errcode = 'P0001';
  end if;
  if nullif(btrim(coalesce(p_expected_name, '')), '') is null then
    raise exception 'Type the old store''s name to confirm the merge.' using errcode = 'P0001';
  end if;
  -- transaction-local (is_local = true): the claim lasts for this call only, never leaks to the pooled connection's next request
  perform set_config('request.jwt.claims',
    (coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb || jsonb_build_object('sub', p_actor))::text,
    true);
  perform public.merge_detachment(p_src, p_dst);
  -- the record this call just wrote carries the source name as read under merge_detachment's lock
  select m.src_name, m.id into v_name, v_merge from detachment_merges m where m.src_id = p_src and m.merge_txid = txid_current() order by m.merged_at desc, m.id limit 1;
  if not found
     or v_name is distinct from p_expected_name then
    raise exception 'The store was renamed while you were merging — nothing was changed. Check the name and try again.' using errcode = 'P0001';
  end if;
  -- no row may still name the deleted store through a column with no foreign key (see the header for what merge_detachment leaves on purpose).
  -- The ledger legs are merge_detachment's own move predicates (NULL-safe: a missing counterpart store counts as "not dst"): a row they select was meant to move.
  if exists (select 1 from licence_applied_ops o
              where (o.prior_detachment_id = p_src and (o.applied_status = 'borrowed' or o.applied_detachment_id is distinct from p_dst))
                 or (o.applied_detachment_id = p_src and (o.applied_status = 'borrowed' or o.prior_detachment_id is distinct from p_dst)))
     or exists (select 1 from licence_status_changes c
                 where (c.prior_detachment_id = p_src and (c.new_status = 'borrowed' or c.new_detachment_id is distinct from p_dst))
                    or (c.new_detachment_id = p_src and (c.new_status = 'borrowed' or c.prior_detachment_id is distinct from p_dst)))
     or exists (select 1 from employee_document_records d where d.filing_site_id = p_src)
     or exists (select 1 from doc201_licence_notice_outbox x
                 where x.recipient_role = 'supervisor' and x.detachment_id = p_src
                   and not exists (select 1 from detachment_merge_rows r
                                    where r.merge_id = v_merge and r.table_name = 'doc201_licence_notice_outbox' and r.action = 'before_update' and r.row_id = x.id::text)
                   and not (x.state in ('sent', 'failed', 'suppressed')
                            and exists (select 1 from doc201_licence_notice_outbox t
                                         where t.id <> x.id and t.stage = x.stage and t.recipient_role = x.recipient_role and t.recipient_user_id is not distinct from x.recipient_user_id
                                           and t.employee_id is not distinct from x.employee_id and t.detachment_id = p_dst and t.channel = x.channel and t.batch_key = x.batch_key))) then
    raise exception 'New records arrived at this store during the merge — nothing was changed. Run it again.' using errcode = 'P0001';
  end if;
end
$fn$;

comment on function public.merge_detachment_as(uuid, uuid, uuid, text) is
  'Super Admin "Merge into another store": merge_detachment with the pressing admin recorded as merged_by. service_role only; refuses a non-admin-tier actor. Runs under a 45s statement_timeout (hoisted by PostgREST) and refuses, rolling back, when a row still names the deleted store through a column with no foreign key.';

revoke execute on function public.merge_detachment_as(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.merge_detachment_as(uuid, uuid, uuid, text) to service_role;

create or replace function public.edr_filing_site_exists()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $fn$
begin
  if new.filing_site_id is null or (tg_op = 'UPDATE' and new.filing_site_id is not distinct from old.filing_site_id) then
    return new;
  end if;
  perform 1 from detachments d where d.id = new.filing_site_id for key share;
  if not found then
    raise exception 'That store no longer exists — it may have just been merged into another. Refresh the page and try again.' using errcode = 'P0001';
  end if;
  return new;
end
$fn$;

revoke all on function public.edr_filing_site_exists() from public, anon, authenticated, service_role;

drop trigger if exists zz_edr_filing_site_exists on public.employee_document_records;
create trigger zz_edr_filing_site_exists
  before insert or update on public.employee_document_records
  for each row execute function public.edr_filing_site_exists();

do $post$
begin
  if has_function_privilege('authenticated', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE') then
    raise exception 'merge_detachment_as is not service_role only';
  end if;
  if not (select p.prosecdef and p.proconfig @> array['search_path=public, extensions, pg_temp'] from pg_proc p where p.oid = 'public.merge_detachment_as(uuid,uuid,uuid,text)'::regprocedure) then
    raise exception 'merge_detachment_as lost SECURITY DEFINER or its search_path';
  end if;
  if not (select p.proconfig @> array['statement_timeout=45s'] from pg_proc p where p.oid = 'public.merge_detachment_as(uuid,uuid,uuid,text)'::regprocedure) then
    raise exception 'merge_detachment_as lost its statement_timeout';
  end if;
  if not exists (select 1 from pg_trigger tg where tg.tgrelid = 'public.employee_document_records'::regclass and tg.tgname = 'zz_edr_filing_site_exists' and tg.tgenabled = 'O' and not tg.tgisinternal
                    and tg.tgattr = ''::int2vector and tg.tgtype = 23)  -- ROW | BEFORE | INSERT | UPDATE, no column list
     or exists (select 1 from pg_trigger tg where tg.tgrelid = 'public.employee_document_records'::regclass and not tg.tgisinternal
                  and tg.tgtype & 2 = 2 and tg.tgname > 'zz_edr_filing_site_exists')  -- no BEFORE trigger fires after the guard
     or not (select p.prosecdef and p.proconfig @> array['search_path=public, extensions, pg_temp'] from pg_proc p where p.oid = 'public.edr_filing_site_exists()'::regprocedure)
     or has_function_privilege('public', 'public.edr_filing_site_exists()', 'EXECUTE') or has_function_privilege('authenticated', 'public.edr_filing_site_exists()', 'EXECUTE')
     or has_function_privilege('anon', 'public.edr_filing_site_exists()', 'EXECUTE') then
    raise exception 'zz_edr_filing_site_exists is missing, disabled, not last, not on every write or not closed';
  end if;
end
$post$;
