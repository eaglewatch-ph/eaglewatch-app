-- 20270101100100_mcdo_resolve_uncertain_not_sent.sql
-- Resolve -> "NOT in the form" (uncertain -> received) as ONE database call that also checks which attempt the admin looked at.
-- Why: the app compared the latest attempt with the one the admin saw, then called mcdo_transition. A newer attempt can finish `replied` and put the
-- report back to `uncertain` between those two statements WITHOUT changing input_rev, so the requeue went through for an attempt nobody checked.
-- Fix: the compare and the requeue run under the same row locks, in the lock order of the sibling resolvers (guard_uirs FOR KEY SHARE, then
-- uir_mcdo_sends FOR UPDATE; see 20261210100000_mcdo_lock_order.sql). Same refusals as mcdo_transition ('stale' for no row, a state other than uncertain,
-- an input_rev mismatch, an attempt in flight) plus: when p_check_attempt is true, p_expected_attempt must be the latest target='mcdo' attempt (started_at desc, id desc,
-- the app's tie-break), compared with IS DISTINCT FROM so an expected null ("the admin saw no attempt") is refused once an attempt exists. p_check_attempt = false
-- skips that check (the detail sheet); a separate flag keeps "saw none" apart from "did not check". On 'ok' the patch and the event are exactly what the app's
-- transition(...'uncertain_not_sent') wrote. New function only; nothing existing changes. Rollback: docs/runbooks/2027-01-01-mcdo-resolve-uncertain-not-sent-rollback.sql.
create or replace function public.mcdo_resolve_uncertain_not_sent(p_uir uuid, p_expected_input_rev integer, p_check_attempt boolean, p_expected_attempt uuid, p_actor uuid, p_source text) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r        public.uir_mcdo_sends%rowtype;
  v_latest uuid;
  v_patch  jsonb := jsonb_build_object('claim_id', null, 'claimed_at', null, 'last_error_code', null, 'next_attempt_at', null);
begin
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> 'uncertain' then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;
  if p_check_attempt then
    select a.id into v_latest from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' order by a.started_at desc, a.id desc limit 1;
    if v_latest is distinct from p_expected_attempt then return 'stale'; end if;
  end if;

  perform public.mcdo_patch_send(p_uir, 'received', v_patch);
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, 'uncertain', 'received', p_actor, p_source,
          jsonb_build_object('reason', 'uncertain_not_sent', 'keys', (select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(v_patch) k)));
  return 'ok';
end
$fn$;

revoke all on function public.mcdo_resolve_uncertain_not_sent(uuid, integer, boolean, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.mcdo_resolve_uncertain_not_sent(uuid, integer, boolean, uuid, uuid, text) to service_role;
