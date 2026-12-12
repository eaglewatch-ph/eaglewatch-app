-- 20261224100100_mcdo_loose_duplicates_rpcs.sql
-- Part 2 of 2 of the McDo LOOSER duplicate matcher (issue #2387). Part 1 = 20261224100000_mcdo_loose_duplicates.sql (sections 1-5: the import-row and
-- import columns and CHECKs, mcdo_receipts.import_row_id, mcdo_loose_flat_ok, the 8-argument mcdo_import_apply_match and mcdo_clear_duplicate), applied first.
-- Split only so each file fits the live-db guard's 300-line migration go (owner 2026-11-20); part 1 carries its own postconditions for its three functions.
-- Prod dry run: `begin; part 1; part 2; rollback;` (this part cannot run alone before part 1 is live).
-- Rollback (both parts): docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql.

set local lock_timeout = '5s';

-- 6. The preview generation, its claim and the exact-link bulk undo --------------------------------------------------------------------------
-- Store a new preview: replaces every undecided proposal of the import under the import's row lock and mints the new generation. Refused while an
-- apply of the current generation is running (a stale apply claim older than 10 minutes is dead and may be replaced). p_pairs is a jsonb array of
-- {response_id, uir_id, input_rev, score, margin, kind}; p_loose is the flat non-narrative provenance object (algorithm, thresholds, counts).
create function public.mcdo_loose_preview_store(p_import_id uuid, p_preview_id uuid, p_actor uuid, p_algo integer, p_loose jsonb, p_pairs jsonb) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  i         public.mcdo_form_imports%rowtype;
  v_expect  integer;
  v_set     integer;
begin
  if p_preview_id is null or p_pairs is null or jsonb_typeof(p_pairs) <> 'array' then return 'invalid'; end if;
  if not public.mcdo_loose_flat_ok(p_loose) then return 'invalid'; end if;
  select * into i from public.mcdo_form_imports where id = p_import_id for update;
  if not found then return 'unknown_import'; end if;
  if i.status not in ('finished', 'confirmed') or i.summary is null then return 'not_finished'; end if;
  if i.loose_apply_state = 'applying' and i.loose_apply_at > now() - interval '10 minutes' then return 'applying'; end if;

  -- an applied link keeps its row as the record of what was linked; everything else of an older generation goes
  update public.mcdo_form_import_rows
     set proposed_uir_id = null, proposed_input_rev = null, proposed_score = null, proposed_margin = null, proposal_kind = null, proposal_algo = null,
         preview_id = null, proposal_outcome = null
   where import_id = p_import_id and proposal_kind is not null and proposal_outcome is distinct from 'applied';

  v_expect := jsonb_array_length(p_pairs);
  update public.mcdo_form_import_rows r
     set proposed_uir_id = x.uir_id, proposed_input_rev = x.input_rev, proposed_score = x.score, proposed_margin = x.margin, proposal_kind = x.kind,
         proposal_algo = p_algo, preview_id = p_preview_id, proposal_outcome = null
    from jsonb_to_recordset(p_pairs) as x(response_id text, uir_id uuid, input_rev integer, score real, margin real, kind text)
   where r.import_id = p_import_id and r.response_id = x.response_id and r.linked_uir_id is null;
  get diagnostics v_set = row_count;
  if v_set <> v_expect then
    raise exception 'mcdo loose preview: % of % proposed pairs name a row that is not an unlinked row of this import', v_expect - v_set, v_expect using errcode = 'P0001';
  end if;

  update public.mcdo_form_imports
     set loose_preview_id = p_preview_id, loose_preview_at = now(), loose_preview_by = p_actor,
         loose_apply_state = null, loose_apply_at = null, loose_apply_by = null, loose = p_loose
   where id = p_import_id;
  return 'ok';
end
$fn$;

-- Claim a preview generation for apply: atomic, one apply per generation. 'preview_replaced' = a newer preview exists (review again).
create function public.mcdo_loose_apply_claim(p_import_id uuid, p_preview_id uuid, p_actor uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  i public.mcdo_form_imports%rowtype;
begin
  select * into i from public.mcdo_form_imports where id = p_import_id for update;
  if not found then return 'unknown_import'; end if;
  if i.status not in ('finished', 'confirmed') then return 'not_finished'; end if;
  if p_preview_id is null or i.loose_preview_id is distinct from p_preview_id then return 'preview_replaced'; end if;
  if i.loose_apply_state = 'applied' then return 'already_applied'; end if;
  if i.loose_apply_state = 'applying' and i.loose_apply_at > now() - interval '10 minutes' then return 'in_progress'; end if;
  update public.mcdo_form_imports set loose_apply_state = 'applying', loose_apply_at = now(), loose_apply_by = p_actor where id = p_import_id;
  return 'ok';
end
$fn$;

-- End of an apply: p_done = every proposal reached a decision ('applied'); otherwise the generation can be applied again (a retry skips decided rows).
create function public.mcdo_loose_apply_finish(p_import_id uuid, p_preview_id uuid, p_done boolean, p_result jsonb) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  i public.mcdo_form_imports%rowtype;
begin
  if not public.mcdo_loose_flat_ok(p_result) then return 'invalid'; end if;
  select * into i from public.mcdo_form_imports where id = p_import_id for update;
  if not found then return 'unknown_import'; end if;
  if i.loose_preview_id is distinct from p_preview_id or i.loose_apply_state is distinct from 'applying' then return 'preview_replaced'; end if;
  update public.mcdo_form_imports
     set loose_apply_state = case when p_done then 'applied' else null end,
         loose_apply_at = now(),
         loose = coalesce(i.loose, '{}'::jsonb) || p_result
   where id = p_import_id;
  return 'ok';
end
$fn$;

-- Undo ONE loose link, proving under lock that it is exactly the link this import made: the import row, the response, the UIR, link_kind
-- 'duplicate_loose' and the duplicate receipt that THIS import row wrote (mcdo_patch_send does not bump input_rev, so input_rev alone proves nothing).
-- Any mismatch is 'changed' and nothing is written (another import may have relinked the UIR and owns the receipt now).
-- admin-tier-ok: mcdo_loose_undo_link — no caller role is checked (service_role only; the route gates the admin tier before calling); the 'admin' literal in the body is the uir_mcdo_send_events.source label handed to mcdo_clear_duplicate (same value the admin clear route writes), not a role test.
create function public.mcdo_loose_undo_link(p_import_id uuid, p_response_id text, p_uir uuid, p_actor uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r        public.uir_mcdo_sends%rowtype;
  v_row    public.mcdo_form_import_rows%rowtype;
  v_rcpt   public.mcdo_receipts%rowtype;
  v_result text;
begin
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> 'skipped_duplicate' then return 'changed'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'changed'; end if;
  select * into v_row from public.mcdo_form_import_rows where import_id = p_import_id and response_id = p_response_id for update;
  if not found or v_row.linked_uir_id is distinct from p_uir or v_row.link_kind is distinct from 'duplicate_loose' then return 'changed'; end if;
  select * into v_rcpt from public.mcdo_receipts where uir_id = p_uir;
  if not found or v_rcpt.source <> 'duplicate' or v_rcpt.response_id <> p_response_id or v_rcpt.import_row_id is distinct from v_row.id then return 'changed'; end if;
  v_result := public.mcdo_clear_duplicate(p_uir, null, p_actor, 'undo loose duplicate link', 'admin');
  if v_result <> 'ok' then raise exception 'mcdo loose undo: clear_duplicate answered % after the link was proved', v_result using errcode = 'P0001'; end if;
  return 'ok';
end
$fn$;

revoke all on function public.mcdo_loose_preview_store(uuid, uuid, uuid, integer, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.mcdo_loose_apply_claim(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_loose_apply_finish(uuid, uuid, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.mcdo_loose_undo_link(uuid, text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.mcdo_loose_preview_store(uuid, uuid, uuid, integer, jsonb, jsonb) to service_role;
grant execute on function public.mcdo_loose_apply_claim(uuid, uuid, uuid) to service_role;
grant execute on function public.mcdo_loose_apply_finish(uuid, uuid, boolean, jsonb) to service_role;
grant execute on function public.mcdo_loose_undo_link(uuid, text, uuid, uuid) to service_role;

-- 7. Postconditions (any failure rolls this file back; part 1 is already committed) ------------------------------------------------------------------------------------
do $mig$
declare
  v_fn       record;
  v_problems text[] := '{}';
begin
  if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_apply_match') <> 1 then
    v_problems := v_problems || 'mcdo_import_apply_match is not exactly one function'::text;
  end if;
  if to_regprocedure('public.mcdo_import_apply_match(uuid,text,integer,text,uuid,uuid,text,text)') is null then
    v_problems := v_problems || 'the 8-argument mcdo_import_apply_match is missing'::text;
  end if;
  for v_fn in
    select p.oid, p.proname, p.prosecdef, p.proconfig, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('mcdo_import_apply_match', 'mcdo_clear_duplicate', 'mcdo_loose_preview_store', 'mcdo_loose_apply_claim', 'mcdo_loose_apply_finish',
                         'mcdo_loose_undo_link', 'mcdo_loose_flat_ok')
  loop
    if v_fn.proname <> 'mcdo_loose_flat_ok' and not v_fn.prosecdef then v_problems := v_problems || format('%s(%s) is not SECURITY DEFINER', v_fn.proname, v_fn.args); end if;
    if not exists (select 1 from unnest(coalesce(v_fn.proconfig, '{}'::text[])) c where c like 'search_path=%') then
      v_problems := v_problems || format('%s(%s) lost its search_path', v_fn.proname, v_fn.args);
    end if;
    if has_function_privilege('anon', v_fn.oid, 'execute') or has_function_privilege('authenticated', v_fn.oid, 'execute') then
      v_problems := v_problems || format('%s(%s) is executable by anon or authenticated', v_fn.proname, v_fn.args);
    end if;
    if exists (select 1 from pg_proc q, aclexplode(q.proacl) a where q.oid = v_fn.oid and a.grantee = 0) then
      v_problems := v_problems || format('%s(%s) grants EXECUTE to PUBLIC', v_fn.proname, v_fn.args);
    end if;
    if not has_function_privilege('service_role', v_fn.oid, 'execute') then
      v_problems := v_problems || format('%s(%s) is not executable by service_role', v_fn.proname, v_fn.args);
    end if;
    if v_fn.proname ~ '^mcdo_' and exists (select 1 from pg_proc q where q.oid = v_fn.oid and q.prosrc ~* 'guard_uirs[^;]{0,80}for update') then
      v_problems := v_problems || format('%s(%s) takes a guard_uirs row FOR UPDATE', v_fn.proname, v_fn.args);
    end if;
  end loop;
  if v_problems <> '{}' then
    raise exception 'mcdo loose duplicates migration postconditions failed: %', array_to_string(v_problems, '; ') using errcode = 'P0001';
  end if;
end
$mig$;
