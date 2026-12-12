-- scripts/test_ai_grammar_3d.sql — PR 3d-2 migration proofs. PRIVATE STACK ONLY.
-- Run (after applying supabase/migrations/20261104100000_ai_grammar_3d_ci_rates_queue_filter.sql and
-- 20261106100000_ai_grammar_rates_reads_all.sql):
--   docker exec -i supabase_db_ew-ai3d psql -U postgres -d postgres -v ON_ERROR_STOP=1 -f - < scripts/test_ai_grammar_3d.sql
-- Never run this against e2e-ci, eaglewatch-pipeline or any shared / remote database.
-- Expected last notice: "ai grammar 3d proof: ALL PASS"
--
-- Proves:
--   1  ai_grammar_ci_sa_rates   per-SA CI counts (soft-deleted excluded), scope arrays, window, and the REQUIRED
--      p_report_ids (the caller's readable CI ids): a CI in scope but not in the ids is not counted, null ids = [],
--      ids outside the scope arrays stay excluded
--   2  ai_grammar_sa_coaching   categories / per-CI monthly trend / pairs, wrong SA, wrong scope, and p_report_ids
--      (a CI in scope but not in the ids contributes no count and none of its text; null ids = the empty shape)
--   2b ai_grammar_uir_guard_rates / ai_grammar_guard_coaching: the same REQUIRED p_report_ids (the caller's readable
--      UIR ids) as the CI pair: ANDed with the scope arrays, null/empty = nothing, a soft-deleted id never counts, and
--      only one overload of each remains (the pre-filter 4-arg / 5-arg signatures are dropped)
--   3  ai_grammar_uir_pending_candidates(p_all, stores, detachments): review-stage AND filing-stage
--      (token kept after binding) checks, p_all vs arrays, null arrays fail closed
--   4  uir_queue_section 12-arg: null p_only_ids == old behaviour (order, paging, total_count);
--      id-set rows only; scope still wins; old-caller shapes still resolve
--   5  privileges (anon / authenticated / PUBLIC can not run the new ai_grammar_* functions),
--      a single uir_queue_section overload, search_path pins, the helper's grants, the pre-#1650 signatures gone
--   6  #1650 ai_grammar_viewer_reads_all + p_all_readable: helper true/false matrix per role (incl. no uid and a real
--      anon call), p_all_readable true + null ids == the full readable id array on all four functions (non-empty
--      fixtures), false/null/omitted + null ids == empty, scope arrays / window / soft-delete still apply with true
\set ON_ERROR_STOP on
begin;

-- Fixtures (as postgres; triggers off so unrelated mirrors do not interfere).
set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('e3d00000-0000-0000-0000-0000000000a1', 'zz-3d-supervisor@example.test');
insert into public.profiles (id, email, full_name, roles, status) values
  ('e3d00000-0000-0000-0000-0000000000a1', 'zz-3d-supervisor@example.test', 'ZZ 3d Supervisor', array['supervisor']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
-- #1650 helper matrix users: active admin, SA-only, inactive admin, guard (the supervisor above is the fourth role).
insert into auth.users (id, email) values
  ('e3d00000-0000-0000-0000-0000000000b1', 'zz-3d-admin@example.test'),
  ('e3d00000-0000-0000-0000-0000000000b2', 'zz-3d-sa@example.test'),
  ('e3d00000-0000-0000-0000-0000000000b3', 'zz-3d-inactive-admin@example.test'),
  ('e3d00000-0000-0000-0000-0000000000b4', 'zz-3d-guard@example.test');
insert into public.profiles (id, email, full_name, roles, status) values
  ('e3d00000-0000-0000-0000-0000000000b1', 'zz-3d-admin@example.test', 'ZZ 3d Admin', array['admin']::text[], 'active'),
  ('e3d00000-0000-0000-0000-0000000000b2', 'zz-3d-sa@example.test', 'ZZ 3d SA only', array['sa']::text[], 'active'),
  ('e3d00000-0000-0000-0000-0000000000b3', 'zz-3d-inactive-admin@example.test', 'ZZ 3d Inactive Admin', array['admin']::text[], 'inactive'),
  ('e3d00000-0000-0000-0000-0000000000b4', 'zz-3d-guard@example.test', 'ZZ 3d Guard user', array['guard']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name) values
  ('e3d00000-0000-0000-0000-0000000000e0', 'guard', 'on_duty', 'ZZ 3d Guard'),
  ('e3d00000-0000-0000-0000-0000000000a5', 'sa', 'on_duty', 'ZZ 3d SA A'),
  ('e3d00000-0000-0000-0000-0000000000a6', 'sa', 'on_duty', 'ZZ 3d SA B');
insert into public.clients (id, name) values ('e3d00000-0000-0000-0000-0000000000f0', 'ZZ 3d Client');
insert into public.detachments (id, name, area, city, client_id) values
  ('e3d00000-0000-0000-0000-0000000000f1', 'ZZ 3d D1', 'NCR', 'Test', 'e3d00000-0000-0000-0000-0000000000f0'),
  ('e3d00000-0000-0000-0000-0000000000f2', 'ZZ 3d D2', 'NCR', 'Test', 'e3d00000-0000-0000-0000-0000000000f0');

-- One run per kind satisfies ai_grammar_checks.run_id.
insert into public.ai_grammar_runs (id, kind, model, outcome, stage) values
  ('e3d00000-0000-0000-0004-000000000001', 'uir', 'test', 'ok', 'review'),
  ('e3d00000-0000-0000-0004-000000000002', 'ci',  'test', 'ok', 'review'),
  ('e3d00000-0000-0000-0004-000000000003', 'uir', 'test', 'ok', 'filing');

-- CI fixtures. A: 3 live CIs in D1 (c1 two changed checks, c2 one changed, c3 unchanged) + 1 soft-deleted with a changed check.
-- B: 2 CIs in D2 (c5 changed check AND an accepted history row, c6 no check). All incident dates are mid-March 2026 PHT.
insert into public.sa_critical_incidents (id, sa_id, submitted_by, assigned_to, detachment_id, risk_category, incident_date, status, what_text, how_text, deleted_at) values
  ('e3d00000-0000-0000-0003-000000000001', 'e3d00000-0000-0000-0000-0000000000a5', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f1', 'red', '2026-03-10 02:00:00+00', 'resolved', 'guard seen sleep', 'nag roving', null),
  ('e3d00000-0000-0000-0003-000000000002', 'e3d00000-0000-0000-0000-0000000000a5', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f1', 'red', '2026-03-11 02:00:00+00', 'resolved', 'late', 'late', null),
  ('e3d00000-0000-0000-0003-000000000003', 'e3d00000-0000-0000-0000-0000000000a5', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f1', 'red', '2026-03-12 02:00:00+00', 'resolved', 'fine', 'fine', null),
  ('e3d00000-0000-0000-0003-000000000004', 'e3d00000-0000-0000-0000-0000000000a5', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f1', 'red', '2026-03-13 02:00:00+00', 'resolved', 'gone', 'gone', now()),
  ('e3d00000-0000-0000-0003-000000000005', 'e3d00000-0000-0000-0000-0000000000a6', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f2', 'red', '2026-03-14 02:00:00+00', 'resolved', 'b one', 'b one', null),
  ('e3d00000-0000-0000-0003-000000000006', 'e3d00000-0000-0000-0000-0000000000a6', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0000-0000000000f2', 'red', '2026-03-15 02:00:00+00', 'resolved', 'b two', 'b two', null);
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id, created_at) values
  ('e3d00000-0000-0000-0006-000000000001', 'ci', 'e3d00000-0000-0000-0003-000000000001', 'what_text', 'h-c1-w', 'guard seen sleep', 'The guard was seen sleeping.', array['grammar'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-10 03:00:00+00'),
  ('e3d00000-0000-0000-0006-000000000002', 'ci', 'e3d00000-0000-0000-0003-000000000001', 'how_text', 'h-c1-h', 'nag roving', 'While doing rounds.', array['grammar','spelling'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-10 03:01:00+00'),
  ('e3d00000-0000-0000-0006-000000000003', 'ci', 'e3d00000-0000-0000-0003-000000000002', 'what_text', 'h-c2-w', 'late', 'The guard was late.', array['spelling'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-11 03:00:00+00'),
  ('e3d00000-0000-0000-0006-000000000004', 'ci', 'e3d00000-0000-0000-0003-000000000003', 'what_text', 'h-c3-w', 'fine', 'fine', array['grammar'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-12 03:00:00+00'),
  ('e3d00000-0000-0000-0006-000000000005', 'ci', 'e3d00000-0000-0000-0003-000000000004', 'what_text', 'h-c4-w', 'gone', 'It is gone.', array['punctuation_capitalisation'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-13 03:00:00+00'),
  ('e3d00000-0000-0000-0006-000000000006', 'ci', 'e3d00000-0000-0000-0003-000000000005', 'what_text', 'h-c5-w', 'b one', 'B one.', array['grammar'], 'e3d00000-0000-0000-0004-000000000002', '2026-03-14 03:00:00+00');
insert into public.report_text_history (kind, report_id, field, old_text, new_text, rev, source, check_id, actor) values
  ('ci', 'e3d00000-0000-0000-0003-000000000005', 'what_text', 'b one', 'B one.', 1, 'ai_approved', 'e3d00000-0000-0000-0006-000000000006', 'e3d00000-0000-0000-0000-0000000000a1');

-- UIR fixtures. 130 pending D1 UIRs (created_at one minute apart); ids 90..95 carry a changed REVIEW-stage check.
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, review_status, what_text, detachment_id, created_at)
select ('e3d00000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid,
       'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1',
       timestamptz '2026-03-01 00:00:00+00' + n * interval '1 minute', 'pending', 'uir text ' || n,
       'e3d00000-0000-0000-0000-0000000000f1', timestamptz '2026-03-01 00:00:00+00' + n * interval '1 minute'
  from generate_series(1, 130) n;
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id)
select ('e3d00000-0000-0000-0006-' || lpad((100 + n)::text, 12, '0'))::uuid, 'uir',
       ('e3d00000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, 'what_text', 'h-uir-' || n,
       'uir text ' || n, 'Uir text ' || n || '.', array['grammar'], 'e3d00000-0000-0000-0004-000000000001'
  from generate_series(90, 95) n;

-- Others (all D1 unless noted). ...0002-1/2/3 are FILING-STAGE-ONLY candidates: the check keeps its filing_token
-- after binding to the report. 1 has a "keep mine" decision, 2's current text already equals the suggestion,
-- 3 has a rejection. 4 = D2 pending changed. 5 = soft-deleted pending changed. 6 = approved changed. 7 = pending unchanged.
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, review_status, what_text, detachment_id, created_at, deleted_at) values
  ('e3d00000-0000-0000-0002-000000000001', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:00:00+00', 'pending',  'filing keep',  'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:00:00+00', null),
  ('e3d00000-0000-0000-0002-000000000002', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:01:00+00', 'pending',  'Filing equals.', 'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:01:00+00', null),
  ('e3d00000-0000-0000-0002-000000000003', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:02:00+00', 'pending',  'filing rejected', 'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:02:00+00', null),
  ('e3d00000-0000-0000-0002-000000000004', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:03:00+00', 'pending',  'other detachment', 'e3d00000-0000-0000-0000-0000000000f2', '2026-03-02 00:03:00+00', null),
  ('e3d00000-0000-0000-0002-000000000005', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:04:00+00', 'pending',  'soft deleted', 'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:04:00+00', now()),
  ('e3d00000-0000-0000-0002-000000000006', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:05:00+00', 'approved', 'approved already', 'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:05:00+00', null),
  ('e3d00000-0000-0000-0002-000000000007', 'e3d00000-0000-0000-0000-0000000000e0', 'e3d00000-0000-0000-0000-0000000000a1', '2026-03-02 00:06:00+00', 'pending',  'unchanged', 'e3d00000-0000-0000-0000-0000000000f1', '2026-03-02 00:06:00+00', null);
insert into public.ai_grammar_filing_tokens (token, kind, actor, report_id) values
  ('e3d00000-0000-0000-0005-000000000001', 'uir', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0002-000000000001'),
  ('e3d00000-0000-0000-0005-000000000002', 'uir', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0002-000000000002'),
  ('e3d00000-0000-0000-0005-000000000003', 'uir', 'e3d00000-0000-0000-0000-0000000000a1', 'e3d00000-0000-0000-0002-000000000003');
insert into public.ai_grammar_checks (id, kind, report_id, filing_token, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('e3d00000-0000-0000-0006-000000000201', 'uir', 'e3d00000-0000-0000-0002-000000000001', 'e3d00000-0000-0000-0005-000000000001', 'what_text', 'h-f1', 'filing keep', 'Filing keep.', array['grammar'], 'e3d00000-0000-0000-0004-000000000003'),
  ('e3d00000-0000-0000-0006-000000000202', 'uir', 'e3d00000-0000-0000-0002-000000000002', 'e3d00000-0000-0000-0005-000000000002', 'what_text', 'h-f2', 'filing equals', 'Filing equals.', array['grammar'], 'e3d00000-0000-0000-0004-000000000003'),
  ('e3d00000-0000-0000-0006-000000000203', 'uir', 'e3d00000-0000-0000-0002-000000000003', 'e3d00000-0000-0000-0005-000000000003', 'what_text', 'h-f3', 'filing rejected', 'Filing rejected.', array['grammar'], 'e3d00000-0000-0000-0004-000000000003');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('e3d00000-0000-0000-0006-000000000204', 'uir', 'e3d00000-0000-0000-0002-000000000004', 'what_text', 'h-u4', 'other detachment', 'Other detachment.', array['grammar'], 'e3d00000-0000-0000-0004-000000000001'),
  ('e3d00000-0000-0000-0006-000000000205', 'uir', 'e3d00000-0000-0000-0002-000000000005', 'what_text', 'h-u5', 'soft deleted', 'Soft deleted.', array['grammar'], 'e3d00000-0000-0000-0004-000000000001'),
  ('e3d00000-0000-0000-0006-000000000206', 'uir', 'e3d00000-0000-0000-0002-000000000006', 'what_text', 'h-u6', 'approved already', 'Approved already.', array['grammar'], 'e3d00000-0000-0000-0004-000000000001'),
  ('e3d00000-0000-0000-0006-000000000207', 'uir', 'e3d00000-0000-0000-0002-000000000007', 'what_text', 'h-u7', 'unchanged', 'unchanged', array['grammar'], 'e3d00000-0000-0000-0004-000000000001');
insert into public.ai_grammar_filing_decisions (check_id, kind, filing_token, decided_by, choice) values
  ('e3d00000-0000-0000-0006-000000000201', 'uir', 'e3d00000-0000-0000-0005-000000000001', 'e3d00000-0000-0000-0000-0000000000a1', 'keep');
insert into public.ai_grammar_rejections (check_id, decided_by) values
  ('e3d00000-0000-0000-0006-000000000203', 'e3d00000-0000-0000-0000-0000000000a1');
set local session_replication_role = origin;

-- Order-insensitive jsonb form for the equivalence checks: the functions' jsonb_agg calls have no ORDER BY (per-group
-- order is plan-dependent) and the UIR checks share one created_at, so pairs tie. Arrays sorted by text, objects keyed.
create function pg_temp.zz_norm(j jsonb) returns jsonb language sql immutable as $n$
  select case jsonb_typeof(j)
    when 'array' then coalesce((select jsonb_agg(e order by e::text) from jsonb_array_elements(j) e), '[]'::jsonb)
    when 'object' then coalesce((select jsonb_object_agg(k, case when jsonb_typeof(v) = 'array' then pg_temp.zz_norm(v) else v end)
                                   from jsonb_each(j) kv(k, v)), '{}'::jsonb)
    else j end
$n$;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $p$
declare
  d1 uuid := 'e3d00000-0000-0000-0000-0000000000f1';
  d2 uuid := 'e3d00000-0000-0000-0000-0000000000f2';
  sa_a uuid := 'e3d00000-0000-0000-0000-0000000000a5';
  sa_b uuid := 'e3d00000-0000-0000-0000-0000000000a6';
  supv uuid := 'e3d00000-0000-0000-0000-0000000000a1';
  w_from timestamptz := '2026-03-01 00:00:00+08';
  w_to   timestamptz := '2026-04-01 00:00:00+08';
  v jsonb; ra jsonb; rb jsonb; v_n int; v_ids uuid[]; v_cand uuid[]; v_ref uuid[]; v_page uuid[]; v_tc bigint;
  v_review uuid[] := (select array_agg(('e3d00000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid order by n)
                        from generate_series(90, 95) n);
  v_filing uuid[] := array['e3d00000-0000-0000-0002-000000000001', 'e3d00000-0000-0000-0002-000000000002',
                           'e3d00000-0000-0000-0002-000000000003']::uuid[];
  v_d2uir uuid := 'e3d00000-0000-0000-0002-000000000004';
  v_fn text;
  v_cfg text[];
  -- every fixture CI id (the stand-in for "all CIs the caller can read"); c1..c6, c4 is soft-deleted
  v_all_ci uuid[] := (select array_agg(('e3d00000-0000-0000-0003-' || lpad(n::text, 12, '0'))::uuid order by n) from generate_series(1, 6) n);
  c1 uuid := 'e3d00000-0000-0000-0003-000000000001';
  c2 uuid := 'e3d00000-0000-0000-0003-000000000002';
  c5 uuid := 'e3d00000-0000-0000-0003-000000000005';
  v_empty_coaching jsonb := '{"pairs": [], "categories": {}, "monthlyTrend": []}';
  g0 uuid := 'e3d00000-0000-0000-0000-0000000000e0';
  -- every fixture UIR id of the guard, soft-deleted one included (the stand-in for "all UIRs the caller can read")
  v_all_uir uuid[] := (select array_agg(id) from public.guard_uirs where guard_id = 'e3d00000-0000-0000-0000-0000000000e0');
begin
  -- 0  a stale 11-arg overload would make every old-shape call ambiguous: fail first, with the reason.
  select count(*) into v_n from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 0 % uir_queue_section overloads (expected exactly 1; the migration must drop the 11-arg one)', v_n; end if;

  ------------------------------------------------------------------ 1  CI rates
  -- null/null = all; other data on this stack is ignored by picking out the fixture SAs.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, v_all_ci);
  select e into ra from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_a;
  select e into rb from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_b;
  if ra is null or (ra->>'checked')::int <> 3 or (ra->>'proposed')::int <> 2 or (ra->>'accepted')::int <> 0 then
    raise exception 'FAIL 1a SA A rates % (expected checked 3, proposed 2, accepted 0; soft-deleted CI excluded)', ra;
  end if;
  if rb is null or (rb->>'checked')::int <> 1 or (rb->>'proposed')::int <> 1 or (rb->>'accepted')::int <> 1 then
    raise exception 'FAIL 1b SA B rates % (expected checked 1, proposed 1, accepted 1)', rb;
  end if;
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d2], v_all_ci);
  if jsonb_array_length(v) <> 1 or (v->0->>'sa_id')::uuid <> sa_b then raise exception 'FAIL 1c D2 scope returned %', v; end if;
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[gen_random_uuid()], v_all_ci);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1d foreign detachment returned %', v; end if;
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, array[]::uuid[], v_all_ci);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1d2 null stores + empty detachments returned %', v; end if;
  v := public.ai_grammar_ci_sa_rates('2026-05-01+08', '2026-06-01+08', array[]::uuid[], array[d1, d2], v_all_ci);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1e a window without the incident dates returned %', v; end if;
  v := public.ai_grammar_ci_sa_rates(w_from, '2026-03-10 02:00:00+00', array[]::uuid[], array[d1], v_all_ci);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1f p_to must be exclusive: %', v; end if;
  -- p_report_ids is the caller's RLS-readable set: it restricts INSIDE the scope. c1 only: SA A counts that one CI
  -- (checked 1, proposed 1); SA B (c5, c6 in scope but not in the ids) disappears.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, array[c1]);
  select e into ra from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_a;
  select e into rb from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_b;
  if ra is null or (ra->>'checked')::int <> 1 or (ra->>'proposed')::int <> 1 or (ra->>'accepted')::int <> 0 then
    raise exception 'FAIL 1g ids={c1}: SA A rates % (expected checked 1, proposed 1, accepted 0)', ra; end if;
  if rb is not null then raise exception 'FAIL 1h ids={c1}: SA B must be absent (its CIs are in scope but not readable): %', rb; end if;
  -- a CI that is in the ids but outside the scope arrays is still excluded (ids never widen): c5 is D2, scope is D1.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d1], array[c5]);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1i an id outside the scope arrays was counted: %', v; end if;
  -- both together: ids {c1, c5} over scope D1 -> only c1.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d1], array[c1, c5]);
  if jsonb_array_length(v) <> 1 or (v->0->>'sa_id')::uuid <> sa_a or (v->0->>'checked')::int <> 1 then
    raise exception 'FAIL 1j ids {c1,c5} over scope D1: %', v; end if;
  -- null and empty ids fail closed, even for the null/null (admin) scope.
  if public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null) <> '[]'::jsonb then raise exception 'FAIL 1k null p_report_ids must be []'; end if;
  if public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, array[]::uuid[]) <> '[]'::jsonb then raise exception 'FAIL 1l empty p_report_ids must be []'; end if;
  -- an id for the soft-deleted CI is still excluded.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, array['e3d00000-0000-0000-0003-000000000004']::uuid[]);
  if jsonb_array_length(v) <> 0 then raise exception 'FAIL 1m a soft-deleted CI id was counted: %', v; end if;
  raise notice '1 CI per-SA rates PASS';

  ------------------------------------------------------------------ 2  SA coaching
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, v_all_ci);
  if v->'categories' <> '{"grammar": 3, "spelling": 2}'::jsonb then
    raise exception 'FAIL 2a categories % (soft-deleted CI must not count)', v->'categories';
  end if;
  if v->'monthlyTrend' <> '[{"month": "2026-03", "checked": 3, "proposed": 2}]'::jsonb then
    raise exception 'FAIL 2b monthlyTrend % (per-CI boolean: c1 has two changed checks but counts once)', v->'monthlyTrend';
  end if;
  if jsonb_array_length(v->'pairs') <> 3 then raise exception 'FAIL 2c pairs % (3 changed checks on live CIs)', v->'pairs'; end if;
  if v->'pairs'->0 <> '{"original": "late", "suggested": "The guard was late."}'::jsonb then
    raise exception 'FAIL 2c2 pairs not newest-first: %', v->'pairs';
  end if;
  v := public.ai_grammar_sa_coaching(sa_b, w_from, w_to, null, null, v_all_ci);
  if v->'monthlyTrend' <> '[{"month": "2026-03", "checked": 1, "proposed": 1}]'::jsonb then raise exception 'FAIL 2d SA B trend %', v; end if;
  v := public.ai_grammar_sa_coaching(gen_random_uuid(), w_from, w_to, null, null, v_all_ci);
  if v <> '{"pairs": [], "categories": {}, "monthlyTrend": []}'::jsonb then raise exception 'FAIL 2e wrong SA id: %', v; end if;
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, array[]::uuid[], array[d2], v_all_ci);
  if v <> '{"pairs": [], "categories": {}, "monthlyTrend": []}'::jsonb then raise exception 'FAIL 2f scope D2 for SA A: %', v; end if;
  v := public.ai_grammar_sa_coaching(sa_a, '2026-05-01+08', '2026-06-01+08', null, null, v_all_ci);
  if v <> '{"pairs": [], "categories": {}, "monthlyTrend": []}'::jsonb then raise exception 'FAIL 2g empty window: %', v; end if;
  -- p_report_ids restricts inside the scope: ids {c1} -> c1's two checks only; c2's text ("late") must not appear.
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, array[c1]);
  if v->'categories' <> '{"grammar": 2, "spelling": 1}'::jsonb then raise exception 'FAIL 2h ids={c1} categories %', v->'categories'; end if;
  if v->'monthlyTrend' <> '[{"month": "2026-03", "checked": 1, "proposed": 1}]'::jsonb then raise exception 'FAIL 2i ids={c1} trend %', v->'monthlyTrend'; end if;
  if jsonb_array_length(v->'pairs') <> 2 or v::text like '%late%' then raise exception 'FAIL 2j ids={c1} pairs leak a CI outside the ids: %', v->'pairs'; end if;
  -- an id outside the scope arrays and an id of another SA never widen (c5 belongs to SA B, in D2).
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, array[c5]);
  if v <> v_empty_coaching then raise exception 'FAIL 2k another SA''s CI id leaked into SA A coaching: %', v; end if;
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, array[]::uuid[], array[d2], array[c1, c2]);
  if v <> v_empty_coaching then raise exception 'FAIL 2l ids inside the ids set but outside the scope arrays: %', v; end if;
  -- null and empty ids fail closed, even for the null/null (admin) scope.
  if public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, null) <> v_empty_coaching then raise exception 'FAIL 2m null p_report_ids must be the empty shape'; end if;
  if public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, array[]::uuid[]) <> v_empty_coaching then raise exception 'FAIL 2n empty p_report_ids must be the empty shape'; end if;
  raise notice '2 SA coaching PASS';

  ------------------------------------------------------------------ 2b UIR guard rates + coaching (p_report_ids)
  -- D1 live fixtures: review-stage changed 90..95 (6), filing-stage changed 0002-1..3 (3), approved changed 0002-6, unchanged 0002-7
  -- => 11 checked, 10 proposed, 0 accepted. D2 0002-4 and the soft-deleted 0002-5 are out of D1 scope / dead.
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, v_all_uir);
  if jsonb_array_length(v) <> 1 or (v->0->>'guard_id')::uuid <> g0 or (v->0->>'checked')::int <> 12 or (v->0->>'proposed')::int <> 11 then
    raise exception 'FAIL 2b-a all readable ids, admin scope: % (expected guard e0 checked 12 proposed 11: D1 11/10 plus D2 0002-4)', v; end if;
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d1], v_all_uir);
  if (v->0->>'checked')::int <> 11 or (v->0->>'proposed')::int <> 10 or (v->0->>'accepted')::int <> 0 then
    raise exception 'FAIL 2b-b scope D1: % (expected 11 / 10 / 0; soft-deleted and D2 out)', v; end if;
  -- p_report_ids restricts INSIDE the scope: only the first two review-stage UIRs.
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d1], array[v_review[1], v_review[2]]);
  if jsonb_array_length(v) <> 1 or (v->0->>'checked')::int <> 2 or (v->0->>'proposed')::int <> 2 then
    raise exception 'FAIL 2b-c ids={two UIRs}: % (a UIR in scope but outside the ids must not count)', v; end if;
  -- ids never widen: a D1 id under a D2 scope, and a D2 id under a D1 scope, count nothing.
  if public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d2], v_review) <> '[]'::jsonb then
    raise exception 'FAIL 2b-d ids outside the scope arrays leaked'; end if;
  if public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d1], array[v_d2uir]) <> '[]'::jsonb then
    raise exception 'FAIL 2b-e a D2 id counted under a D1 scope'; end if;
  -- a soft-deleted UIR's id never counts, even for the null/null scope.
  if public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, array['e3d00000-0000-0000-0002-000000000005']::uuid[]) <> '[]'::jsonb then
    raise exception 'FAIL 2b-f a soft-deleted UIR id was counted'; end if;
  -- null and empty ids fail closed, even for the null/null (admin) scope.
  if public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, null) <> '[]'::jsonb then raise exception 'FAIL 2b-g null p_report_ids must be []'; end if;
  if public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, array[]::uuid[]) <> '[]'::jsonb then raise exception 'FAIL 2b-h empty p_report_ids must be []'; end if;
  -- coaching: ids={review[1]} -> that UIR's one check only; no other UIR's text appears.
  v := public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, array[v_review[1]]);
  if v->'categories' <> '{"grammar": 1}'::jsonb then raise exception 'FAIL 2b-i ids={one UIR} categories %', v->'categories'; end if;
  if v->'monthlyTrend' <> '[{"month": "2026-03", "checked": 1, "proposed": 1}]'::jsonb then raise exception 'FAIL 2b-j ids={one UIR} trend %', v->'monthlyTrend'; end if;
  if jsonb_array_length(v->'pairs') <> 1 or v::text like '%Filing%' or v::text like '%Uir text 91.%' then
    raise exception 'FAIL 2b-k ids={one UIR} pairs leak a UIR outside the ids: %', v->'pairs'; end if;
  v := public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[d1], v_all_uir);
  if v->'categories' <> '{"grammar": 11}'::jsonb or jsonb_array_length(v->'pairs') <> 10 then
    raise exception 'FAIL 2b-l all readable ids, scope D1: % (11 checks, 10 changed pairs)', v; end if;
  if public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[d2], v_review) <> v_empty_coaching then
    raise exception 'FAIL 2b-m ids outside the scope arrays leaked into coaching'; end if;
  if public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, null) <> v_empty_coaching then raise exception 'FAIL 2b-n null p_report_ids must be the empty shape'; end if;
  if public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, array[]::uuid[]) <> v_empty_coaching then raise exception 'FAIL 2b-o empty p_report_ids must be the empty shape'; end if;
  -- Schema-first deploy order: the production app (old code) still calls the UIR pair with ONLY the old named args.
  -- p_report_ids DEFAULT NULL lets that call resolve (no PostgREST/PG error) and fail closed: nothing is counted even
  -- though in-scope UIRs exist (w_from..w_to holds 130+ D1 UIRs with checks).
  v := public.ai_grammar_uir_guard_rates(p_from => w_from, p_to => w_to, p_store_ids => null, p_detachment_ids => null);
  if v <> '[]'::jsonb then raise exception 'FAIL 2b-p old-shape rates call must resolve and return [], got %', v; end if;
  v := public.ai_grammar_guard_coaching(p_guard_id => g0, p_from => w_from, p_to => w_to, p_store_ids => null, p_detachment_ids => null);
  if v <> v_empty_coaching then raise exception 'FAIL 2b-q old-shape coaching call must resolve and return the empty shape, got %', v; end if;
  raise notice '2b UIR guard rates + coaching PASS';

  ------------------------------------------------------------------ 3  UIR pending candidates
  -- (false, [], [D1]): the 6 review-stage ids PLUS the 3 filing-stage-only ids (superset by design).
  v_cand := (select coalesce(array_agg(e::uuid order by e::uuid), '{}') from jsonb_array_elements_text(
              public.ai_grammar_uir_pending_candidates(false, array[]::uuid[], array[d1])) e);
  v_ids := (select array_agg(x order by x) from unnest(v_review || v_filing) x);
  if v_cand is distinct from v_ids then raise exception 'FAIL 3a D1 candidates % (expected 6 review + 3 filing-only)', v_cand; end if;
  -- p_all = true: every detachment, arrays ignored (even a D1-only array still sees the D2 candidate).
  v_cand := (select coalesce(array_agg(e::uuid order by e::uuid), '{}') from jsonb_array_elements_text(
              public.ai_grammar_uir_pending_candidates(true, null, null)) e where e like 'e3d00000-0000-0000-%');
  v_ids := (select array_agg(x order by x) from unnest(v_review || v_filing || v_d2uir) x);
  if v_cand is distinct from v_ids then raise exception 'FAIL 3b p_all=true candidates % ', v_cand; end if;
  v_cand := (select coalesce(array_agg(e::uuid order by e::uuid), '{}') from jsonb_array_elements_text(
              public.ai_grammar_uir_pending_candidates(true, array[]::uuid[], array[d1])) e where e like 'e3d00000-0000-0000-%');
  if v_cand is distinct from v_ids then raise exception 'FAIL 3c p_all=true must ignore the arrays: %', v_cand; end if;
  -- p_all = false with no scope fails closed.
  if public.ai_grammar_uir_pending_candidates(false, null, null) <> '[]'::jsonb then
    raise exception 'FAIL 3d (false, null, null) must be []'; end if;
  if public.ai_grammar_uir_pending_candidates(false, array[]::uuid[], array[]::uuid[]) <> '[]'::jsonb then
    raise exception 'FAIL 3e (false, {}, {}) must be []'; end if;
  if public.ai_grammar_uir_pending_candidates(null, null, null) <> '[]'::jsonb then
    raise exception 'FAIL 3f a null p_all must fail closed'; end if;
  if public.ai_grammar_uir_pending_candidates(false, array[]::uuid[], array[gen_random_uuid()]) <> '[]'::jsonb then
    raise exception 'FAIL 3g foreign scope must be []'; end if;
  -- Excluded by construction: soft-deleted, approved, unchanged-check UIRs never appear (3a is an exact match, so this
  -- is already implied; assert the explicit ids so a future fixture edit cannot silently drop the controls).
  v_cand := (select array_agg(e::uuid) from jsonb_array_elements_text(
              public.ai_grammar_uir_pending_candidates(true, null, null)) e);
  if v_cand && array['e3d00000-0000-0000-0002-000000000005', 'e3d00000-0000-0000-0002-000000000006',
                     'e3d00000-0000-0000-0002-000000000007']::uuid[] then
    raise exception 'FAIL 3h a soft-deleted, approved or unchanged-check UIR is a candidate';
  end if;
  raise notice '3 UIR pending candidates PASS';

  ------------------------------------------------------------------ 4  uir_queue_section (as a real supervisor)
  v_ref := (select array_agg(id order by created_at desc nulls last, id) from public.guard_uirs
             where review_status = 'pending' and deleted_at is null and detachment_id = d1);
  if cardinality(v_ref) <> 134 then raise exception 'FAIL 4 fixture: expected 134 pending live D1 UIRs, got %', cardinality(v_ref); end if;
  v_cand := (select array_agg(e::uuid order by e::uuid) from jsonb_array_elements_text(
              public.ai_grammar_uir_pending_candidates(false, array[]::uuid[], array[d1])) e);

  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', supv, 'role', 'authenticated')::text, true);
  set local role authenticated;

  -- (a) p_only_ids = null: same order / paging / total_count as the reference query (old behaviour).
  for pg in 1..3 loop
    v_page := (select array_agg(q.id) from (select f.id from public.uir_queue_section(
                 array[]::uuid[], array[d1], 'pending', p_page => pg, p_page_size => 50) f) q);
    if v_page is distinct from v_ref[((pg - 1) * 50 + 1) : least(pg * 50, 134)] then
      raise exception 'FAIL 4a page % differs from the reference order', pg; end if;
    select max(f.total_count) into v_tc from public.uir_queue_section(
      array[]::uuid[], array[d1], 'pending', p_page => pg, p_page_size => 50) f;
    if v_tc <> 134 then raise exception 'FAIL 4a total_count % on page %', v_tc, pg; end if;
  end loop;
  -- (b) the 9 candidate ids: 9 rows, total_count 9, page 2 empty, same relative order as the reference.
  v_page := (select array_agg(q.id) from (select f.id from public.uir_queue_section(
               array[]::uuid[], array[d1], 'pending', p_page => 1, p_page_size => 50, p_only_ids => v_cand) f) q);
  if v_page is distinct from (select array_agg(x order by o) from unnest(v_ref) with ordinality t(x, o) where x = any (v_cand)) then
    raise exception 'FAIL 4b id-set rows / order: %', v_page; end if;
  select max(f.total_count), count(*) into v_tc, v_n from public.uir_queue_section(
    array[]::uuid[], array[d1], 'pending', p_page => 1, p_page_size => 50, p_only_ids => v_cand) f;
  if v_tc <> 9 or v_n <> 9 then raise exception 'FAIL 4b total_count % / rows %', v_tc, v_n; end if;
  select count(*) into v_n from public.uir_queue_section(
    array[]::uuid[], array[d1], 'pending', p_page => 2, p_page_size => 50, p_only_ids => v_cand);
  if v_n <> 0 then raise exception 'FAIL 4b page 2 of 9 ids returned % rows', v_n; end if;
  -- stable paging inside the filtered set: pages of 4 cover the 9 exactly once, in order.
  v_page := (select array_agg(q.id) from (
               select f.id from public.uir_queue_section(array[]::uuid[], array[d1], 'pending', p_page => 1, p_page_size => 4, p_only_ids => v_cand) f
               union all
               select f.id from public.uir_queue_section(array[]::uuid[], array[d1], 'pending', p_page => 2, p_page_size => 4, p_only_ids => v_cand) f
               union all
               select f.id from public.uir_queue_section(array[]::uuid[], array[d1], 'pending', p_page => 3, p_page_size => 4, p_only_ids => v_cand) f) q);
  if cardinality(v_page) <> 9 or (select count(distinct x) from unnest(v_page) x) <> 9 then
    raise exception 'FAIL 4b2 paged id-set coverage: %', v_page; end if;
  -- (c) empty id set: nothing.
  select count(*) into v_n from public.uir_queue_section(
    array[]::uuid[], array[d1], 'pending', p_only_ids => array[]::uuid[]);
  if v_n <> 0 then raise exception 'FAIL 4c empty id set returned % rows', v_n; end if;
  -- (d) an id from outside the scope is NOT returned: scope still wins.
  v_page := (select array_agg(q.id) from (select f.id from public.uir_queue_section(
               array[]::uuid[], array[d1], 'pending', p_only_ids => array[v_d2uir, v_review[1]]) f) q);
  if v_page is distinct from array[v_review[1]] then raise exception 'FAIL 4d out-of-scope id leaked: %', v_page; end if;
  -- (e) old-caller shapes: positional 11 args, and named args without p_only_ids.
  select count(*) into v_n from public.uir_queue_section(
    array[]::uuid[], array[d1], 'pending', null, null, null, null, null, false, 1, 50);
  if v_n <> 50 then raise exception 'FAIL 4e positional 11-arg call returned % rows', v_n; end if;
  select count(*) into v_n from public.uir_queue_section(p_store_ids => array[]::uuid[], p_detachment_ids => array[d1], p_status => 'pending');
  if v_n <> 10 then raise exception 'FAIL 4e defaults-only call returned % rows', v_n; end if;
  raise notice '4 uir_queue_section PASS';

  ------------------------------------------------------------------ 5  privileges / pins
  reset role;
  foreach v_fn in array array[
    'public.ai_grammar_ci_sa_rates(timestamptz,timestamptz,uuid[],uuid[],uuid[],boolean)',
    'public.ai_grammar_sa_coaching(uuid,timestamptz,timestamptz,uuid[],uuid[],uuid[],boolean)',
    'public.ai_grammar_uir_guard_rates(timestamptz,timestamptz,uuid[],uuid[],uuid[],boolean)',
    'public.ai_grammar_guard_coaching(uuid,timestamptz,timestamptz,uuid[],uuid[],uuid[],boolean)',
    'public.ai_grammar_uir_pending_candidates(boolean,uuid[],uuid[])'] loop
    if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute') then
      raise exception 'FAIL 5a % executable by a session role', v_fn; end if;
    if not has_function_privilege('service_role', v_fn, 'execute') then raise exception 'FAIL 5b % not executable by service_role', v_fn; end if;
    if exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = v_fn::regprocedure and a.grantee = 0) then
      raise exception 'FAIL 5c % has a PUBLIC grant', v_fn; end if;
    select proconfig into v_cfg from pg_proc where oid = v_fn::regprocedure;
    if v_cfg is null or not ('search_path=public' = any (v_cfg)) then raise exception 'FAIL 5d % lost its search_path pin: %', v_fn, v_cfg; end if;
  end loop;
  v_fn := 'public.uir_queue_section(uuid[],uuid[],text,uuid,text,timestamptz,timestamptz,text,boolean,integer,integer,uuid[])';
  if has_function_privilege('anon', v_fn, 'execute') then raise exception 'FAIL 5e anon can run uir_queue_section'; end if;
  if not has_function_privilege('authenticated', v_fn, 'execute') or not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'FAIL 5f authenticated / service_role lost uir_queue_section'; end if;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = v_fn::regprocedure and a.grantee = 0) then
    raise exception 'FAIL 5g uir_queue_section has a PUBLIC grant'; end if;
  select proconfig into v_cfg from pg_proc where oid = v_fn::regprocedure;
  if v_cfg is null or not ('search_path=public' = any (v_cfg)) then raise exception 'FAIL 5h uir_queue_section lost its search_path pin: %', v_cfg; end if;
  if (select p.prosecdef from pg_proc p where p.oid = v_fn::regprocedure) or (select p.provolatile from pg_proc p where p.oid = v_fn::regprocedure) <> 's' then
    raise exception 'FAIL 5i uir_queue_section must stay SECURITY INVOKER and STABLE'; end if;
  select count(*) into v_n from pg_proc where proname = 'uir_queue_section' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5j % uir_queue_section overloads (expected exactly 1)', v_n; end if;
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_uir_pending_candidates' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5k % pending_candidates overloads (expected exactly 1)', v_n; end if;
  -- the old 4-arg / 5-arg signatures (no p_report_ids) must be gone: one overload each.
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_ci_sa_rates' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5l % ai_grammar_ci_sa_rates overloads (expected exactly 1)', v_n; end if;
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_sa_coaching' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5m % ai_grammar_sa_coaching overloads (expected exactly 1)', v_n; end if;
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_uir_guard_rates' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5n % ai_grammar_uir_guard_rates overloads (expected exactly 1)', v_n; end if;
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_guard_coaching' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5o % ai_grammar_guard_coaching overloads (expected exactly 1)', v_n; end if;
  -- #1650: the pre-p_all_readable signatures are gone (a stale one would make every old-shape named call ambiguous).
  foreach v_fn in array array[
    'public.ai_grammar_ci_sa_rates(timestamptz,timestamptz,uuid[],uuid[],uuid[])',
    'public.ai_grammar_sa_coaching(uuid,timestamptz,timestamptz,uuid[],uuid[],uuid[])',
    'public.ai_grammar_uir_guard_rates(timestamptz,timestamptz,uuid[],uuid[],uuid[])',
    'public.ai_grammar_guard_coaching(uuid,timestamptz,timestamptz,uuid[],uuid[],uuid[])'] loop
    if to_regprocedure(v_fn) is not null then raise exception 'FAIL 5p stale signature still present: %', v_fn; end if;
  end loop;
  -- #1650 helper: authenticated + service_role yes, anon / PUBLIC no, INVOKER, STABLE, search_path '' (empty pin).
  v_fn := 'public.ai_grammar_viewer_reads_all(text)';
  if not has_function_privilege('authenticated', v_fn, 'execute') or not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'FAIL 5q helper not executable by authenticated / service_role'; end if;
  if has_function_privilege('anon', v_fn, 'execute') then raise exception 'FAIL 5r anon can execute the helper'; end if;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = v_fn::regprocedure and a.grantee = 0) then
    raise exception 'FAIL 5s helper has a PUBLIC grant'; end if;
  select proconfig into v_cfg from pg_proc where oid = v_fn::regprocedure;
  if v_cfg is null or not ('search_path=""' = any (v_cfg)) then raise exception 'FAIL 5t helper lost its empty search_path pin: %', v_cfg; end if;
  if (select p.prosecdef from pg_proc p where p.oid = v_fn::regprocedure) or (select p.provolatile from pg_proc p where p.oid = v_fn::regprocedure) <> 's' then
    raise exception 'FAIL 5u helper must be SECURITY INVOKER and STABLE'; end if;
  select count(*) into v_n from pg_proc where proname = 'ai_grammar_viewer_reads_all' and pronamespace = 'public'::regnamespace;
  if v_n <> 1 then raise exception 'FAIL 5v % helper overloads (expected exactly 1)', v_n; end if;
  raise notice '5 privileges PASS';

  ------------------------------------------------------------------ 6  #1650 read-all helper + p_all_readable
  -- 6a helper matrix. Each row: user, kind, expected. Since 20261201100200 only the admin tier reads every UIR: an assigned supervisor is row-scoped, so uir is false for them too.
  declare
    r record;
    v_got boolean;
  begin
    for r in select * from (values
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, 'uir', true,  'active admin'),
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, 'ci',  true,  'active admin'),
      ('e3d00000-0000-0000-0000-0000000000a1'::uuid, 'uir', false, 'active supervisor (row-scoped, not read-all)'),
      ('e3d00000-0000-0000-0000-0000000000a1'::uuid, 'ci',  false, 'active supervisor (not admin tier)'),
      ('e3d00000-0000-0000-0000-0000000000b2'::uuid, 'uir', false, 'SA only'),
      ('e3d00000-0000-0000-0000-0000000000b2'::uuid, 'ci',  false, 'SA only'),
      ('e3d00000-0000-0000-0000-0000000000b3'::uuid, 'uir', false, 'inactive admin'),
      ('e3d00000-0000-0000-0000-0000000000b3'::uuid, 'ci',  false, 'inactive admin'),
      ('e3d00000-0000-0000-0000-0000000000b4'::uuid, 'uir', false, 'guard'),
      ('e3d00000-0000-0000-0000-0000000000b4'::uuid, 'ci',  false, 'guard'),
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, 'cx',  false, 'active admin, bad kind'),
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, '',    false, 'active admin, empty kind'),
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, null,  false, 'active admin, NULL kind'),
      ('e3d00000-0000-0000-0000-0000000000b1'::uuid, 'UIR', false, 'active admin, kind is case-sensitive')
    ) t(uid, kind, want, label) loop
      reset role;
      perform set_config('request.jwt.claims', json_build_object('sub', r.uid, 'role', 'authenticated')::text, true);
      set local role authenticated;
      v_got := public.ai_grammar_viewer_reads_all(r.kind);
      if v_got is distinct from r.want then
        raise exception 'FAIL 6a % kind % expected % got %', r.label, r.kind, r.want, v_got; end if;
    end loop;
    -- 6b an authenticated call with NO uid in the claims: false for both kinds (never an error, never true).
    reset role;
    perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
    set local role authenticated;
    if public.ai_grammar_viewer_reads_all('uir') is distinct from false or public.ai_grammar_viewer_reads_all('ci') is distinct from false then
      raise exception 'FAIL 6b authenticated with no uid must read nothing'; end if;
    -- 6b2 service_role has no uid either: false (the TS layer calls the helper with the COOKIE client, never this one).
    reset role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    set local role service_role;
    if public.ai_grammar_viewer_reads_all('uir') is distinct from false or public.ai_grammar_viewer_reads_all('ci') is distinct from false then
      raise exception 'FAIL 6b2 service_role with no uid must be false'; end if;
    -- 6c a REAL anon session: permission denied (no EXECUTE), never evaluated under a privileged role.
    reset role;
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    set local role anon;
    begin
      perform public.ai_grammar_viewer_reads_all('uir');
      raise exception 'FAIL 6c anon executed the helper';
    exception when insufficient_privilege then
      null;
    end;
    reset role;
  end;
  raise notice '6a-c read-all helper PASS';

  set local role service_role;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 6d equivalence on NON-empty fixtures: p_all_readable true + null ids == the full readable id array (order-insensitive).
  -- The non-empty guards stop a vacuous pass (two empty results are always equal).
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, v_all_ci);
  if jsonb_array_length(v) < 2 then raise exception 'FAIL 6d fixture: CI rates must have >= 2 SA rows, got %', v; end if;
  if pg_temp.zz_norm(public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d CI rates, all scope: true+null % vs ids %', public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null, true), v; end if;
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d1], v_all_ci);
  if jsonb_array_length(v) < 1 or pg_temp.zz_norm(public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d1], null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d CI rates, D1 scope'; end if;
  v := public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, v_all_ci);
  if jsonb_array_length(v->'pairs') < 1 or pg_temp.zz_norm(public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d SA coaching, all scope'; end if;
  v := public.ai_grammar_sa_coaching(sa_b, w_from, w_to, array[]::uuid[], array[d2], v_all_ci);
  if jsonb_array_length(v->'pairs') < 1 or pg_temp.zz_norm(public.ai_grammar_sa_coaching(sa_b, w_from, w_to, array[]::uuid[], array[d2], null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d SA coaching, D2 scope'; end if;
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, v_all_uir);
  if jsonb_array_length(v) < 1 or (v->0->>'checked')::int < 12 or pg_temp.zz_norm(public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d UIR rates, all scope'; end if;
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d1], v_all_uir);
  if (v->0->>'checked')::int <> 11 or pg_temp.zz_norm(public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d1], null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d UIR rates, D1 scope'; end if;
  v := public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, v_all_uir);
  if jsonb_array_length(v->'pairs') < 10 or pg_temp.zz_norm(public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d guard coaching, all scope'; end if;
  v := public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[d1], v_all_uir);
  if jsonb_array_length(v->'pairs') <> 10 or pg_temp.zz_norm(public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[d1], null, true)) is distinct from pg_temp.zz_norm(v) then
    raise exception 'FAIL 6d guard coaching, D1 scope'; end if;
  -- soft-deleted rows stay out with true (c4 is a live-looking id with a changed check): SA A still checked 3, not 4.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null, true);
  select e into ra from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_a;
  if (ra->>'checked')::int <> 3 then raise exception 'FAIL 6d2 soft-deleted CI counted with p_all_readable: %', ra; end if;
  -- true skips ONLY the id filter: ids passed alongside true are not applied (the TS layer sends null).
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, array[c1], true);
  select e into rb from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_b;
  if rb is null then raise exception 'FAIL 6d3 p_all_readable true must ignore p_report_ids: %', v; end if;

  -- 6e fail closed: false / NULL / omitted p_all_readable + null ids is EMPTY on all four, even for the null/null scope.
  if public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null, false) <> '[]'::jsonb
     or public.ai_grammar_ci_sa_rates(w_from, w_to, null, null, null, null) <> '[]'::jsonb
     or public.ai_grammar_ci_sa_rates(p_from => w_from, p_to => w_to, p_store_ids => null, p_detachment_ids => null, p_report_ids => null) <> '[]'::jsonb then
    raise exception 'FAIL 6e CI rates with p_all_readable false/null/omitted and null ids must be []'; end if;
  if public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, null, false) <> v_empty_coaching
     or public.ai_grammar_sa_coaching(sa_a, w_from, w_to, null, null, null, null) <> v_empty_coaching
     or public.ai_grammar_sa_coaching(p_sa_id => sa_a, p_from => w_from, p_to => w_to, p_store_ids => null, p_detachment_ids => null, p_report_ids => null) <> v_empty_coaching then
    raise exception 'FAIL 6e SA coaching with p_all_readable false/null/omitted and null ids must be the empty shape'; end if;
  if public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, null, false) <> '[]'::jsonb
     or public.ai_grammar_uir_guard_rates(w_from, w_to, null, null, null, null) <> '[]'::jsonb
     or public.ai_grammar_uir_guard_rates(w_from, w_to, null, null) <> '[]'::jsonb then
    raise exception 'FAIL 6e UIR rates with p_all_readable false/null/omitted and null ids must be []'; end if;
  if public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, null, false) <> v_empty_coaching
     or public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null, null, null) <> v_empty_coaching
     or public.ai_grammar_guard_coaching(g0, w_from, w_to, null, null) <> v_empty_coaching then
    raise exception 'FAIL 6e guard coaching with p_all_readable false/null/omitted and null ids must be the empty shape'; end if;
  -- the deployed (pre-#1650) app calls CI with five named args: it must resolve to the new signature and behave as before.
  v := public.ai_grammar_ci_sa_rates(p_from => w_from, p_to => w_to, p_store_ids => null, p_detachment_ids => null, p_report_ids => v_all_ci);
  select e into ra from jsonb_array_elements(v) e where (e->>'sa_id')::uuid = sa_a;
  if (ra->>'checked')::int <> 3 then raise exception 'FAIL 6e2 old-shape CI call changed behaviour: %', v; end if;

  -- 6f scope arrays, window and empty arrays still narrow with p_all_readable true.
  v := public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[d2], null, true);
  if jsonb_array_length(v) <> 1 or (v->0->>'sa_id')::uuid <> sa_b then raise exception 'FAIL 6f1 CI rates D2 scope with true: %', v; end if;
  if public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[gen_random_uuid()], null, true) <> '[]'::jsonb then
    raise exception 'FAIL 6f2 foreign detachment with true'; end if;
  if public.ai_grammar_ci_sa_rates(w_from, w_to, array[]::uuid[], array[]::uuid[], null, true) <> '[]'::jsonb
     or public.ai_grammar_ci_sa_rates(w_from, w_to, null, array[]::uuid[], null, true) <> '[]'::jsonb then
    raise exception 'FAIL 6f3 empty scope arrays with true must be []'; end if;
  if public.ai_grammar_ci_sa_rates('2026-05-01+08', '2026-06-01+08', null, null, null, true) <> '[]'::jsonb then
    raise exception 'FAIL 6f4 the window still applies with true'; end if;
  if public.ai_grammar_sa_coaching(sa_a, w_from, w_to, array[]::uuid[], array[d2], null, true) <> v_empty_coaching
     or public.ai_grammar_sa_coaching(sa_a, w_from, w_to, array[]::uuid[], array[]::uuid[], null, true) <> v_empty_coaching
     or public.ai_grammar_sa_coaching(gen_random_uuid(), w_from, w_to, null, null, null, true) <> v_empty_coaching then
    raise exception 'FAIL 6f5 SA coaching scope / SA id with true'; end if;
  -- UIR: D2 holds exactly one fixture UIR with a changed check (0002-4): checked 1 / proposed 1; a D1-only id set is not applied.
  v := public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[d2], null, true);
  if jsonb_array_length(v) <> 1 or (v->0->>'checked')::int <> 1 or (v->0->>'proposed')::int <> 1 then
    raise exception 'FAIL 6f6 UIR rates D2 scope with true: %', v; end if;
  if public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[gen_random_uuid()], null, true) <> '[]'::jsonb
     or public.ai_grammar_uir_guard_rates(w_from, w_to, array[]::uuid[], array[]::uuid[], null, true) <> '[]'::jsonb then
    raise exception 'FAIL 6f7 UIR rates foreign / empty scope with true'; end if;
  v := public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[d2], null, true);
  if v->'categories' <> '{"grammar": 1}'::jsonb or jsonb_array_length(v->'pairs') <> 1 then
    raise exception 'FAIL 6f8 guard coaching D2 scope with true: %', v; end if;
  if public.ai_grammar_guard_coaching(g0, w_from, w_to, array[]::uuid[], array[gen_random_uuid()], null, true) <> v_empty_coaching
     or public.ai_grammar_guard_coaching(gen_random_uuid(), w_from, w_to, null, null, null, true) <> v_empty_coaching then
    raise exception 'FAIL 6f9 guard coaching foreign scope / guard with true'; end if;
  raise notice '6 p_all_readable PASS';

  raise notice 'ai grammar 3d proof: ALL PASS';
end $p$;
rollback;
