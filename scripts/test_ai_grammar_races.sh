#!/usr/bin/env bash
# scripts/test_ai_grammar_races.sh — two real sessions racing (spec §7.5, §11).
# LOCAL STACK ONLY. Seeds committed fixtures under the dxxxxxxx id prefix and
# removes them on exit. Expected last line: "races: ALL PASS".
set -euo pipefail
DB=(docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qtA)
CI=d5000000-0000-0000-0000-000000000001
U1=d1000000-0000-0000-0000-000000000001   # assignee (sa + supervisor)
U2=d1000000-0000-0000-0000-000000000002   # submitter (sa)
CHK=d7000000-0000-0000-0000-000000000001
ITEMS="[{\"check_id\":\"$CHK\",\"final_text\":\"The guard was seen sleeping.\"}]"
AS_SERVICE="set role service_role; select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false);"
TMP=$(mktemp -d)
# Race 4 temporarily lowers the shared budget cap. The original is persisted
# OUTSIDE $TMP before it is changed, so a run killed mid-race (SIGKILL, the
# container dying) cannot make the NEXT run record the lowered cap as "original".
CAP_FILE="${TMPDIR:-/tmp}/ai_grammar_races.orig_cap"
if [ -s "$CAP_FILE" ]; then ORIG_CAP=$(cat "$CAP_FILE")
else ORIG_CAP=$("${DB[@]}" -c "select cap_usd from public.ai_grammar_budget where id = true"); fi
BG_PIDS=()

# Holds the current transaction open until the race_s2 backend is blocked BY
# THIS backend (max 10 s). Runs as postgres (RESET ROLE first — the locks taken
# under service_role stay held), and clears the stats snapshot on every poll so
# a backend that appears later is seen.
WAIT_FOR_S2="reset role; do \$w\$ begin
  for i in 1..100 loop
    perform pg_stat_clear_snapshot();
    if exists (select 1 from pg_stat_activity a
                where a.application_name = 'race_s2'
                  and pg_backend_pid() = any (pg_blocking_pids(a.pid))) then return; end if;
    perform pg_sleep(0.1);
  end loop;
  raise exception 'race_s2 never blocked on this session — the race did not happen';
end \$w\$;"

cleanup() {
  local rc=0
  for p in ${BG_PIDS[@]+"${BG_PIDS[@]}"}; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done
  BG_PIDS=()
  # 1. Filing-token fixtures (Race 6/6b), in FK dependency order — bound AND
  #    unbound rows, found by token, never by report_id. Literal ids: the
  #    TOK6/TOK6B variables are assigned later, and an early fail() must not
  #    die here on an unbound variable (set -u).
  "${DB[@]}" >/dev/null <<'SQL' || { echo "cleanup: filing-token fixtures FAILED" >&2; rc=1; }
delete from public.report_text_history where check_id in (
  select id from public.ai_grammar_checks where filing_token in
    ('d6000000-0000-0000-0000-0000000000a6','d6000000-0000-0000-0000-0000000000b6'));
delete from public.ai_grammar_filing_decisions where filing_token in
  ('d6000000-0000-0000-0000-0000000000a6','d6000000-0000-0000-0000-0000000000b6');
delete from public.ai_grammar_checks where filing_token in
  ('d6000000-0000-0000-0000-0000000000a6','d6000000-0000-0000-0000-0000000000b6');
delete from public.ai_grammar_runs where filing_token in
  ('d6000000-0000-0000-0000-0000000000a6','d6000000-0000-0000-0000-0000000000b6');
delete from public.ai_grammar_filing_tokens where token in
  ('d6000000-0000-0000-0000-0000000000a6','d6000000-0000-0000-0000-0000000000b6');
SQL
  # 2. The inherited fixture deletes (Races 1-5b), in their own call.
  "${DB[@]}" >/dev/null <<SQL || { echo "cleanup: inherited fixtures FAILED" >&2; rc=1; }
delete from public.ai_grammar_rejections where check_id = '$CHK';
delete from public.ai_grammar_apply_ops where report_id = '$CI';
delete from public.report_text_history where report_id = '$CI';
delete from public.ai_grammar_checks where report_id = '$CI';
delete from public.ai_grammar_runs where report_id = '$CI';
delete from public.ai_grammar_runs where report_id = 'd5000000-0000-0000-0000-0000000000a8';
delete from public.sa_critical_incidents where id = '$CI';
delete from public.detachments where id = 'd4000000-0000-0000-0000-000000000001';
delete from public.clients where id = 'd3000000-0000-0000-0000-000000000001';
delete from public.employees where id = 'd2000000-0000-0000-0000-000000000001';
delete from public.profiles where id in ('$U1','$U2');
delete from auth.users where id in ('$U1','$U2');
SQL
  # 3. Shared-state restoration ALWAYS runs, whatever happened above.
  "${DB[@]}" >/dev/null <<SQL || { echo "cleanup: budget/lease restore FAILED" >&2; rc=1; }
update public.ai_grammar_budget set cap_usd = coalesce(nullif('$ORIG_CAP','')::numeric, 50) where id = true;
update public.ai_grammar_job_leases set owner = null, expires_at = null where job = 'test_lease';
SQL
  rm -rf "$TMP"
  rm -f "$CAP_FILE"
  [ $rc -eq 0 ] || echo "cleanup: INCOMPLETE — the shared container may hold fixtures; fix before re-running" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM
cleanup; TMP=$(mktemp -d)

"${DB[@]}" >/dev/null <<SQL
insert into auth.users (id, email) values ('$U1','zz-race-1@example.test'), ('$U2','zz-race-2@example.test');
insert into public.profiles (id, email, full_name, roles, status) values
  ('$U1','zz-race-1@example.test','ZZ Race 1', array['sa','supervisor'], 'active'),
  ('$U2','zz-race-2@example.test','ZZ Race 2', array['sa'], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name) values ('d2000000-0000-0000-0000-000000000001','guard','on_duty','ZZ Race Guard');
insert into public.clients (id, name) values ('d3000000-0000-0000-0000-000000000001','ZZ Race Client');
insert into public.detachments (id, name, area, city, client_id) values ('d4000000-0000-0000-0000-000000000001','ZZ Race Det','NCR','Test','d3000000-0000-0000-0000-000000000001');
insert into public.sa_critical_incidents (id, sa_id, submitted_by, assigned_to, detachment_id, risk_category, incident_date, status, what_text)
values ('$CI','d2000000-0000-0000-0000-000000000001','$U2','$U1','d4000000-0000-0000-0000-000000000001','red', now(), 'resolved', 'guard seen sleep');
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome) values ('d6000000-0000-0000-0000-000000000001','ci','$CI','test','ok');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, run_id)
values ('$CHK','ci','$CI','what_text', encode(sha256(convert_to('guard seen sleep','UTF8')),'hex'), 'guard seen sleep', 'The guard was seen sleeping.', 'd6000000-0000-0000-0000-000000000001');
insert into public.ai_grammar_job_leases (job, owner, expires_at) values ('test_lease', null, null) on conflict (job) do nothing;
SQL

rev() { "${DB[@]}" -c "select narrative_rev from public.sa_critical_incidents where id = '$CI'"; }
reset_text() { "${DB[@]}" >/dev/null -c "update public.sa_critical_incidents set what_text = 'guard seen sleep', assigned_to = '$U1' where id = '$CI'"; }
fail() { echo "FAIL: $*"; exit 1; }
# run_pair <s1-sql> <s2-sql> : s1 in background (must block s2, then commit), s2 in foreground.
run_pair() {
  "${DB[@]}" > "$TMP/s1.out" 2> "$TMP/s1.err" <<<"$1" &
  local p1=$!
  sleep 0.3
  "${DB[@]}" > "$TMP/s2.out" 2> "$TMP/s2.err" <<<"set application_name = 'race_s2'; $2" &
  local p2=$!
  BG_PIDS=("$p1" "$p2")
  # Reap BOTH sessions before failing, so cleanup() never races a live transaction.
  local rc1=0 rc2=0
  wait "$p1" || rc1=$?
  if [ "$rc1" != 0 ]; then kill "$p2" 2>/dev/null || true; fi
  wait "$p2" || rc2=$?
  BG_PIDS=()
  [ "$rc1" = 0 ] || fail "session 1 failed: $(cat "$TMP/s1.err")"
  [ "$rc2" = 0 ] || fail "session 2 failed: $(cat "$TMP/s2.err")"
}

# Race 1 — AI apply holds the row; a form save filtered on the OLD rev must match 0 rows.
R=$(rev)
run_pair "begin; $AS_SERVICE
select new_rev from public.ai_grammar_apply('ci','$CI','d8000000-0000-0000-0000-000000000001','$U1',$R,'$ITEMS','fp-r1');
$WAIT_FOR_S2 commit;" \
"begin; set local role authenticated;
select set_config('request.jwt.claims','{\"sub\":\"$U1\",\"role\":\"authenticated\"}',true);
update public.sa_critical_incidents set what_text = 'manual edit' where id = '$CI' and narrative_rev = $R;
select 'rows=' || count(*) from public.sa_critical_incidents where id = '$CI' and what_text = 'manual edit';
commit;"
grep -qx 'rows=0' "$TMP/s2.out" || fail "race 1: stale form save won ($(cat "$TMP/s2.out"))"
[ "$("${DB[@]}" -c "select what_text from public.sa_critical_incidents where id='$CI'")" = "The guard was seen sleeping." ] || fail "race 1: AI text overwritten"
echo "race 1 (apply vs stale form, s2 proven blocked): PASS"

# Race 2 — a reassignment commits while the apply waits for the row: the apply must match 0 rows.
reset_text; R=$(rev)
run_pair "begin; update public.sa_critical_incidents set assigned_to = '$U2' where id = '$CI'; $WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 'applied=' || count(*) from public.ai_grammar_apply('ci','$CI','d8000000-0000-0000-0000-000000000002','$U1',$R,'$ITEMS','fp-r2');
commit;"
grep -qx 'applied=0' "$TMP/s2.out" || fail "race 2: reassigned-away actor applied ($(cat "$TMP/s2.out"))"
echo "race 2 (reassignment vs apply, s2 proven blocked): PASS"

# Race 3 — the same op id twice at once: one commit, both get the same receipt.
reset_text; R=$(rev)
OP=d8000000-0000-0000-0000-000000000003
run_pair "begin; $AS_SERVICE
select 'rev=' || new_rev from public.ai_grammar_apply('ci','$CI','$OP','$U1',$R,'$ITEMS','fp-r3');
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 'rev=' || new_rev from public.ai_grammar_apply('ci','$CI','$OP','$U1',$R,'$ITEMS','fp-r3');
commit;"
A=$(grep -E '^rev=' "$TMP/s1.out"); B=$(grep -E '^rev=' "$TMP/s2.out")
[ -n "$A" ] && [ "$A" = "$B" ] || fail "race 3: receipts differ ($A vs $B)"
[ "$("${DB[@]}" -c "select count(*) from public.report_text_history where op_id = '$OP'")" = "1" ] || fail "race 3: history written twice"
echo "race 3 (same op concurrently, s2 proven blocked): PASS"
# Race 4 — two concurrent LIVE reservations for the SAME actor, each trying to
# spend $9 of exactly $10 of headroom ABOVE whatever spend already exists this
# month: ai_grammar_reserve's `for update` lock on the budget row means the
# second session's spend read happens AFTER the first's commit, so only one of
# the two can be admitted. Touches ONLY this script's own $CI fixture and a
# cap that is restored by cleanup() on every exit path — no deletes of other
# sessions' runs/checks (P1-9).
CUR_SPEND=$("${DB[@]}" -c "select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b where r.created_at >= b.month_from and r.created_at < b.month_to")
printf '%s' "$ORIG_CAP" > "$CAP_FILE"
"${DB[@]}" >/dev/null -c "update public.ai_grammar_budget set cap_usd = $CUR_SPEND + 10;"
ITEMS_9="[{\"kind\":\"ci\",\"report_id\":\"$CI\",\"model\":\"test\",\"field_count\":1,\"estimated_cost_usd\":9.00,\"sent_texts\":{}}]"
run_pair "begin; $AS_SERVICE
select 'n=' || count(*) from public.ai_grammar_reserve('review', '$U1', '$ITEMS_9', false);
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 'n=' || count(*) from public.ai_grammar_reserve('review', '$U1', '$ITEMS_9', false);
commit;"
N1=$(grep -E '^n=' "$TMP/s1.out" | sed 's/n=//'); N2=$(grep -E '^n=' "$TMP/s2.out" | sed 's/n=//')
"${DB[@]}" >/dev/null -c "update public.ai_grammar_budget set cap_usd = coalesce(nullif('$ORIG_CAP','')::numeric, 50) where id = true;"
[ "$((N1 + N2))" = "1" ] || fail "race 4: joint reservation admitted $N1 + $N2 (must be exactly 1 of the 2, both requesting 90% of the \$10 of headroom above pre-existing spend)"
echo "race 4 (concurrent reservations cannot jointly overshoot, s2 proven blocked, cap restored): PASS"

# Race 5 — two invocations racing to acquire the SAME DEDICATED test lease
# ('test_lease' — never the real 'batch_submit'/'batch_collect' rows a genuine
# cron invocation could be holding on the shared container, P1-9): only one
# UPDATE actually changes the row (Postgres row-locks the UPDATE target even
# with no explicit SELECT ... FOR UPDATE), and the loser's WHERE then
# re-evaluates against the winner's committed owner and matches 0 rows.
#
# MIRRORED CODE: the acquire predicate below — `(owner is null or expires_at < now())`
# in one UPDATE … RETURNING — is exactly what the two cron routes send through
# PostgREST as `.or('owner.is.null,expires_at.lt.<iso>')`:
#   app/api/cron/ai-grammar-batch-submit/route.ts
#   app/api/cron/ai-grammar-batch-collect/route.ts
# Races 5 and 5b are the proof of that predicate; change one side only together
# with the other (the routes' unit tests pin the `.or(...)` string).
"${DB[@]}" >/dev/null -c "update public.ai_grammar_job_leases set owner = null, expires_at = null where job = 'test_lease';"
OWNER1=d9000000-0000-0000-0000-000000000001
OWNER2=d9000000-0000-0000-0000-000000000002
run_pair "begin; $AS_SERVICE
update public.ai_grammar_job_leases set owner = '$OWNER1', expires_at = now() + interval '10 minutes'
 where job = 'test_lease' and (owner is null or expires_at < now());
select 'rows=' || (select count(*) from public.ai_grammar_job_leases where job='test_lease' and owner='$OWNER1');
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
update public.ai_grammar_job_leases set owner = '$OWNER2', expires_at = now() + interval '10 minutes'
 where job = 'test_lease' and (owner is null or expires_at < now());
select 'rows=' || (select count(*) from public.ai_grammar_job_leases where job='test_lease' and owner='$OWNER2');
commit;"
grep -qx 'rows=1' "$TMP/s1.out" || fail "race 5: session 1 (first) did not acquire the lease ($(cat "$TMP/s1.out"))"
grep -qx 'rows=0' "$TMP/s2.out" || fail "race 5: session 2 (second) wrongly acquired the already-held lease ($(cat "$TMP/s2.out"))"
FINAL_OWNER=$("${DB[@]}" -c "select owner from public.ai_grammar_job_leases where job = 'test_lease'")
[ "$FINAL_OWNER" = "$OWNER1" ] || fail "race 5: final owner is $FINAL_OWNER, expected $OWNER1"
echo "race 5 (dedicated test lease, s2 proven blocked): PASS"

# Race 5b — the FIRST holder's lease expires (simulated by backdating
# expires_at) ⇒ the next acquire attempt succeeds even with owner still set.
# Same dedicated 'test_lease' row.
"${DB[@]}" >/dev/null -c "update public.ai_grammar_job_leases set owner = '$OWNER1', expires_at = now() - interval '1 minute' where job = 'test_lease';"
"${DB[@]}" >/dev/null <<SQL
$AS_SERVICE
update public.ai_grammar_job_leases set owner = '$OWNER2', expires_at = now() + interval '10 minutes'
 where job = 'test_lease' and (owner is null or expires_at < now());
SQL
FINAL_OWNER2=$("${DB[@]}" -c "select owner from public.ai_grammar_job_leases where job = 'test_lease'")
[ "$FINAL_OWNER2" = "$OWNER2" ] || fail "race 5b: an expired holder's lease was not reacquired (owner=$FINAL_OWNER2)"
"${DB[@]}" >/dev/null -c "update public.ai_grammar_job_leases set owner = null, expires_at = null where job = 'test_lease';"
echo "race 5b (expired lease reacquired by the next run): PASS"
# Race 6 — (a) a pending model result inserted WHILE the recorder holds the
# token's lock must land unbound, proving insertChecks and
# ai_grammar_record_filing share the SAME concurrency boundary (Codex P2
# finding 1). Session 1 calls the recorder for a token with one already-
# inserted (unbound) check and a real decision; it reaches WAIT_FOR_S2 with
# the lock still held (pg_advisory_xact_lock is XACT-scoped — held until
# COMMIT, well after the function call itself returns). Session 2's
# insertChecks call for the SAME token must therefore block until session 1
# commits.
TOK6=d6000000-0000-0000-0000-0000000000a6
RUN6=$("${DB[@]}" -c "insert into public.ai_grammar_runs (kind, stage, report_id, model, outcome, requested_by, filing_token) values ('ci','filing',null,'test','ok','$U1','$TOK6') returning id")
CHK6=$("${DB[@]}" -c "insert into public.ai_grammar_checks (kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id) values ('ci',null,'what_text','$TOK6','race6h','orig race6','Orig race6.','$RUN6') returning id")
DEC6="[{\"checkId\":\"$CHK6\",\"finalText\":\"Orig race6.\"}]"
run_pair "begin; $AS_SERVICE
select public.ai_grammar_record_filing('ci','critical-incident','$U1','$TOK6', jsonb_build_object('reportId','$CI','narrativeRev',0), jsonb_build_object('what_text','Orig race6.'), '$DEC6'::jsonb);
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select * from public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object('kind','ci','report_id',null,'report_ref',null,'filing_token','$TOK6','field','how_text','row_key',null,'source_hash','race6-late','original_text','late orig','suggested_text','Late suggestion.','drift_flags','[]'::jsonb,'categories','[]'::jsonb,'run_id','$RUN6')));
commit;"
LATE_CHECK_ID=$("${DB[@]}" -c "select id from public.ai_grammar_checks where filing_token = '$TOK6' and source_hash = 'race6-late'")
[ -n "$LATE_CHECK_ID" ] || fail "race 6: the late insertChecks call for TOK6 never landed a row (was it not actually blocked, or did it error?)"
LATE_REPORT_ID=$("${DB[@]}" -c "select coalesce(report_id::text, 'NULL') from public.ai_grammar_checks where id = '$LATE_CHECK_ID'")
[ "$LATE_REPORT_ID" = "NULL" ] || fail "race 6: the late check landed BOUND (report_id=$LATE_REPORT_ID) — it must stay unbound forever, same as a model result that finishes after the writer already filed"
echo "race 6 (late insertChecks blocks on the recorder's lock, lands unbound, s2 proven blocked): PASS"

# Race 6b — the mirror direction: a filing row inserted for a token BEFORE
# the recorder ever sees that token must land unbound too (the ordinary,
# far more common case), and the recorder's subsequent binding UPDATE must
# still pick it up as normal — proving Race 6's lock did not change the
# behavior for the non-concurrent case.
TOK6B=d6000000-0000-0000-0000-0000000000b6
RUN6B=$("${DB[@]}" -c "insert into public.ai_grammar_runs (kind, stage, report_id, model, outcome, requested_by, filing_token) values ('ci','filing',null,'test','ok','$U1','$TOK6B') returning id")
"${DB[@]}" >/dev/null -c "$AS_SERVICE
select public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object('kind','ci','report_id',null,'report_ref',null,'filing_token','$TOK6B','field','how_text','row_key',null,'source_hash','race6b','original_text','orig','suggested_text','Suggested.','drift_flags','[]'::jsonb,'categories','[]'::jsonb,'run_id','$RUN6B')));"
"${DB[@]}" >/dev/null -c "$AS_SERVICE
select public.ai_grammar_record_filing('ci','critical-incident','$U1','$TOK6B', jsonb_build_object('reportId','$CI','narrativeRev',0), '{}'::jsonb, '[]'::jsonb);"
BOUND_6B=$("${DB[@]}" -c "select coalesce(report_id::text, 'NULL') from public.ai_grammar_checks where filing_token = '$TOK6B' and source_hash = 'race6b'")
[ "$BOUND_6B" = "$CI" ] || fail "race 6b: a filing row inserted BEFORE the recorder ever ran was not bound by the recorder's own UPDATE (got $BOUND_6B)"
echo "race 6b (insertChecks before the recorder still binds normally): PASS"
# Race 7 — reject holds the row; a concurrent apply of the same suggestion must write nothing (2d, Codex #1).
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_rejections where check_id = '$CHK'"
reset_text; R=$(rev)
run_pair "begin; $AS_SERVICE
select 'reject=' || public.ai_grammar_reject('ci','$CI','$CHK','$U1',$R);
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 'applied=' || count(*) from public.ai_grammar_apply('ci','$CI','d8000000-0000-0000-0000-000000000007','$U1',$R,'$ITEMS','fp-r7');
commit;"
grep -qx 'reject=ok' "$TMP/s1.out" || fail "race 7: reject did not succeed ($(cat "$TMP/s1.out"))"
grep -qx 'applied=0' "$TMP/s2.out" || fail "race 7: apply won after a committed rejection ($(cat "$TMP/s2.out"))"
[ "$("${DB[@]}" -c "select what_text from public.sa_critical_incidents where id='$CI'")" = "guard seen sleep" ] || fail "race 7: text changed"
echo "race 7 (reject vs apply, s2 proven blocked): PASS"

# Race 7b — apply holds the row; a concurrent reject must return conflict and insert nothing.
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_rejections where check_id = '$CHK'"
reset_text; R=$(rev)
run_pair "begin; $AS_SERVICE
select 'rev=' || new_rev from public.ai_grammar_apply('ci','$CI','d8000000-0000-0000-0000-000000000017','$U1',$R,'$ITEMS','fp-r7b');
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 'reject=' || public.ai_grammar_reject('ci','$CI','$CHK','$U1',$R);
commit;"
grep -qE '^rev=' "$TMP/s1.out" || fail "race 7b: apply did not succeed ($(cat "$TMP/s1.out"))"
grep -qx 'reject=conflict' "$TMP/s2.out" || fail "race 7b: reject did not see the apply ($(cat "$TMP/s2.out"))"
[ "$("${DB[@]}" -c "select count(*) from public.ai_grammar_rejections where check_id='$CHK'")" = "0" ] || fail "race 7b: rejection inserted after apply"
echo "race 7b (apply vs reject, s2 proven blocked): PASS"
# Race 8 — two LIVE review reservations for the SAME report + texts at once
# (two tabs / a reload during a check): ai_grammar_reserve_review takes the
# budget row lock BEFORE its in-flight check, so s2 waits for s1's commit and
# then sees s1's pending run => exactly one run, s2 told 'in_flight' (3a, Codex #2).
# The text is DISTINCT from the fixture check's ('guard seen sleep'), or s1 would
# get 'already_checked'; cleanup deletes ONLY this race's runs (model 'test-r8') —
# a broad delete by report_id would hit the run the fixture check references (FK).
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_runs where report_id = '$CI' and model = 'test-r8'"
ITEM_8="{\"kind\":\"ci\",\"report_id\":\"$CI\",\"model\":\"test-r8\",\"field_count\":1,\"estimated_cost_usd\":0.01,\"sent_texts\":{\"what_text\":\"race eight text\"}}"
run_pair "begin; $AS_SERVICE
select 's=' || status from public.ai_grammar_reserve_review('$U1', '$ITEM_8', 90);
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 's=' || status from public.ai_grammar_reserve_review('$U1', '$ITEM_8', 90);
commit;"
grep -qx 's=reserved' "$TMP/s1.out" || fail "race 8: s1 did not reserve ($(cat "$TMP/s1.out"))"
grep -qx 's=in_flight' "$TMP/s2.out" || fail "race 8: s2 was not told in_flight ($(cat "$TMP/s2.out"))"
[ "$("${DB[@]}" -c "select count(*) from public.ai_grammar_runs where report_id = '$CI' and model = 'test-r8'")" = "1" ] || fail "race 8: more than one run reserved"
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_runs where report_id = '$CI' and model = 'test-r8'"
echo "race 8 (concurrent live reviews of one report + text reserve ONE run, s2 proven blocked): PASS"

# Race 8u — the UIR twin of race 8 (3c): the same in-flight guard with kind 'uir'.
# The function is kind-agnostic (it keys on kind + report_id + hash, no FK to a
# report table), so a bare UIR id is enough; this just proves it for UIR.
UIR8=d5000000-0000-0000-0000-0000000000a8
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_runs where report_id = '$UIR8'"
ITEM_8U="{\"kind\":\"uir\",\"report_id\":\"$UIR8\",\"model\":\"test-r8u\",\"field_count\":1,\"estimated_cost_usd\":0.01,\"sent_texts\":{\"what_text\":\"race eight uir text\"}}"
run_pair "begin; $AS_SERVICE
select 's=' || status from public.ai_grammar_reserve_review('$U1', '$ITEM_8U', 90);
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
select 's=' || status from public.ai_grammar_reserve_review('$U1', '$ITEM_8U', 90);
commit;"
grep -qx 's=reserved' "$TMP/s1.out" || fail "race 8u: s1 did not reserve ($(cat "$TMP/s1.out"))"
grep -qx 's=in_flight' "$TMP/s2.out" || fail "race 8u: s2 was not told in_flight ($(cat "$TMP/s2.out"))"
[ "$("${DB[@]}" -c "select count(*) from public.ai_grammar_runs where report_id = '$UIR8' and kind = 'uir'")" = "1" ] || fail "race 8u: more than one UIR run reserved"
"${DB[@]}" >/dev/null -c "delete from public.ai_grammar_runs where report_id = '$UIR8'"
echo "race 8u (UIR twin: concurrent live reviews of one UIR + text reserve ONE run, s2 proven blocked): PASS"
echo "races: ALL PASS"
