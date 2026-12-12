-- 20261006100100_ai_grammar_reserve_review.sql
--
-- AI grammar 3a (Codex 3a plan review finding 2): a LIVE reviewer's primary
-- reservation refuses to reserve — so the caller never calls the model — while
-- another live review run for the SAME report and the SAME texts is still in
-- flight. Before this, two tabs, a reload during a check, or Edit → Cancel
-- while checking each reserved budget and paid for an identical model call:
-- ai_grammar_reserve (20260928110100) only takes the budget row lock and checks
-- the cap; it never looks at report_id.
--
-- Atomicity: this function takes the SAME ai_grammar_budget row lock that
-- ai_grammar_reserve takes, BEFORE the in-flight check, so two concurrent
-- callers serialise and the second sees the first's committed pending run
-- (proof: scripts/test_ai_grammar_races.sh race 8).
--
-- Check order: in flight FIRST, already checked SECOND (see the ORDER MATTERS comment
-- in the function body: it closes a two-snapshot READ COMMITTED double-pay window).
--
-- Already checked (Codex recheck P1): if ANY sent field already has a published
-- check for this report + exact text (review or filing check — the same match
-- ai_grammar_field_state uses; textHash in lib/ai-grammar/hash.ts is byte-equal
-- to encode(sha256(convert_to(t, 'UTF8')), 'hex')), the caller classified
-- stale facts: answer 'already_checked' so it re-reads and sends only what is
-- still unchecked. Together with the review path publishing its checks BEFORE
-- it finalizes its run (lib/ai-grammar/review.ts), there is no moment at which
-- a run looks finished while its checks are missing.
--
-- What counts as in flight: stage 'review', outcome 'pending', NOT a batch run
-- (batch_id is null — the overnight batch can sit pending for hours and must
-- never block a reviewer), same kind + report, created within
-- p_inflight_seconds (the app passes REVIEW_INFLIGHT_SECONDS = 90, past the
-- 60 s function maxDuration set in app/dashboard/layout.tsx, so a run whose
-- serverless call died stops blocking), and whose sent_texts CONTAIN every
-- text this request would send (@>; a request for different text is a new
-- check and is never blocked).
--
-- ai_grammar_reserve is deliberately NOT replaced: its 4-parameter contract,
-- SET clauses and grants stay byte-identical (no CREATE OR REPLACE proconfig
-- trap). This is a new wrapper that delegates the admission decision to it.
-- SECURITY INVOKER, called only by the service role (EXECUTE below).

create index if not exists ai_grammar_runs_review_pending_idx
  on public.ai_grammar_runs (report_id, created_at)
  where outcome = 'pending' and stage = 'review' and batch_id is null;

create or replace function public.ai_grammar_reserve_review(
  p_actor uuid, p_item jsonb, p_inflight_seconds int default 90)
returns table (status text, run_id uuid)
language plpgsql
set search_path = public
as $fn$
declare
  v_kind   text  := p_item ->> 'kind';
  v_report uuid  := nullif(p_item ->> 'report_id', '')::uuid;
  v_sent   jsonb := p_item -> 'sent_texts';
  v_row    record;
  v_any    boolean := false;
begin
  if v_kind is null or v_report is null or jsonb_typeof(v_sent) is distinct from 'object' then
    raise exception 'ai_grammar_reserve_review: item needs kind, report_id and a sent_texts object' using errcode = '22023';
  end if;
  if p_inflight_seconds is null or p_inflight_seconds < 1 then
    raise exception 'ai_grammar_reserve_review: p_inflight_seconds must be >= 1' using errcode = '22023';
  end if;

  -- Same lock, same order as ai_grammar_reserve: serialises every reservation.
  perform 1 from public.ai_grammar_budget b where b.id = true for update;

  -- ORDER MATTERS: the in-flight check reads ai_grammar_runs FIRST, the already-checked
  -- check reads ai_grammar_checks SECOND. Under READ COMMITTED every statement takes its
  -- own snapshot, and the review path (lib/ai-grammar/review.ts) PUBLISHES its checks
  -- BEFORE it FINALIZES its run. So if this session's runs read misses another session
  -- A's pending run (A has already finalized, or never reserved), A has already
  -- published, and the checks read that follows sees A's checks. With the order the
  -- other way round, B could read checks before A publishes (miss) and runs after A
  -- finalizes (miss), reserve, and pay a second time. Pinned by proof case 14e
  -- (scripts/test_ai_grammar_reserve_review.sql) and the concurrent race 8.
  if exists (
    select 1 from public.ai_grammar_runs r
     where r.stage = 'review'
       and r.outcome = 'pending'
       and r.batch_id is null
       and r.kind = v_kind
       and r.report_id = v_report
       and r.created_at > now() - make_interval(secs => p_inflight_seconds)
       and r.sent_texts @> v_sent
  ) then
    status := 'in_flight'; run_id := null; return next;
    return;
  end if;

  if exists (
    select 1
      from jsonb_each_text(v_sent) s
      join public.ai_grammar_checks c
        on c.kind = v_kind and c.report_id = v_report and c.field = s.key
       and c.source_hash = encode(sha256(convert_to(s.value, 'UTF8')), 'hex')
  ) then
    status := 'already_checked'; run_id := null; return next;
    return;
  end if;

  for v_row in
    select q.run_id as rid from public.ai_grammar_reserve('review', p_actor, jsonb_build_array(p_item), false) q
  loop
    v_any := true;
    status := 'reserved'; run_id := v_row.rid; return next;
  end loop;
  if not v_any then
    status := 'paused'; run_id := null; return next;
  end if;
  return;
end
$fn$;
revoke execute on function public.ai_grammar_reserve_review(uuid, jsonb, int) from public, anon, authenticated;
grant execute on function public.ai_grammar_reserve_review(uuid, jsonb, int) to service_role;
