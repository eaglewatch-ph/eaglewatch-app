#!/usr/bin/env bash
# scripts/test_doc201_digest_race.sh — two real sessions racing the weekly HR digest claim (migration 20261109150000, section 7).
# LOCAL / PRIVATE STACK ONLY. Seeds committed fixtures under the d0c22720 id prefix and removes them (and the 2026-W46 / W47 digest
# claims) on exit. Target container: $DB_CONTAINER (default: the private stack of the doc201-hard-soft-copy worktree).
# Expected last line: "digest race: ALL PASS".
# RUN IT THROUGH THE SANCTIONED RUNNER (the pipeline guard refuses a bare `bash scripts/test_doc201_digest_race.sh`):
#   npm run test:doc201-digest-race -- --container supabase_db_<private-stack>      (scripts/test-doc201-digest-race.mjs; manual, not in CI or verify)
#
# Why it exists: supabase/tests/doc201_digest_retention.test.sql runs in ONE session, so it cannot show that two concurrent
# doc201_overdue_digest_claim() runs of the same ISO week send exactly once. Here the claim's INSERT .. ON CONFLICT DO NOTHING is raced:
#   (a) s1 claims and holds open, s2 claims the same week -> s2 BLOCKS on the unique key, s1 commits -> s2 gets already_sent, one row.
#   (b) s1 claims, s2 blocks, s1 ROLLS BACK -> s2 takes the claim (a failed run does not eat the week).
#   (c) s1 holds the claim of W46 open; s2 claims W47 -> no blocking: s2 finishes while s1 is still open.
# The same harness then races the CURRENT claim RPC, doc201_digest_claim_take (migration 20261120100000; the overdue claim above is
# only its deploy-window legacy entry point), whose first-claim INSERT, stale-reclaim UPDATE and re-read run in a 3-pass loop:
#   (d) two first takes of one window -> exactly one 'claimed', the other 'in_progress' (it blocks on the unique key, then sees a fresh undelivered row).
#   (e) two reclaimers of one stale undelivered row, the first one's UPDATE uncommitted -> the second waits in the step-1 INSERT (unique-key check on an
#       updated row), then finds a fresh undelivered row: exactly one 'claimed' with a NEW token, the other 'in_progress'.
#   (e2) the same pair, but s1 holds ONLY a row lock when s2 arrives, so s2 passes the INSERT and blocks at the reclaim UPDATE; s1 reclaims and commits ->
#       the UPDATE re-checks its WHERE after the row lock (the row is fresh now) and s2 ends 'in_progress'.
#   (f) the owner's release (an uncommitted DELETE) vs a reclaim -> the reclaimer waits in the step-1 INSERT, which succeeds once the delete commits: 'claimed',
#       one row, the reclaimer's token. (It does not reach the loop's second pass; (f2) does.)
#   (f2) s1 holds ONLY a row lock, s2 blocks at the reclaim UPDATE, s1 releases (deletes) and commits -> the UPDATE finds no row, step 3 finds none, the
#       loop goes round and pass 2's INSERT claims the window.
#   (g) the same pair the other way round (reclaim first) -> the owner's release holds the dead token, deletes nothing, returns false; the reclaimer's claim stands.
set -euo pipefail
DB_CONTAINER="${DB_CONTAINER:-supabase_db_doc201-hsc}"
db() { docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qtA "$@"; }
USR=d0c22720-0000-4000-b000-000000000001
CLIENT=d0c22720-0000-4000-8000-0000000000d1
DET=d0c22720-0000-4000-8000-000000000001
DT=d0c22720-0000-4000-8000-00000000a001
EMP=d0c22720-0000-4000-9000-000000000001
MON1=2026-11-09   # Monday, ISO week 2026-W46
MON2=2026-11-16   # Monday, ISO week 2026-W47
AS_SERVICE="set role service_role; select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false);"

# Holds the current transaction open until the race_s2 backend is blocked BY THIS backend (max 10 s). Runs as postgres (RESET ROLE
# first — the locks taken under service_role stay held), and clears the stats snapshot on every poll so a later backend is seen.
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

# Cases (e2)/(f2): like WAIT_FOR_S2, but the race_s2 backend must also hold the heavyweight tuple lock of a row, which a waiter acquires only
# in a row-level UPDATE/DELETE/FOR UPDATE queue (heap_lock_tuple/heap_update). An INSERT .. ON CONFLICT waiting on an in-progress updater waits on the
# other transaction's xid with no tuple lock, so this proves s2 passed the claim's INSERT and is blocked AT THE RECLAIM UPDATE.
WAIT_FOR_S2_AT_UPDATE="reset role; do \$w\$ begin
  for i in 1..100 loop
    perform pg_stat_clear_snapshot();
    if exists (select 1 from pg_stat_activity a
                where a.application_name = 'race_s2'
                  and pg_backend_pid() = any (pg_blocking_pids(a.pid))
                  and exists (select 1 from pg_locks l where l.pid = a.pid and l.locktype = 'tuple' and l.granted)) then return; end if;
    perform pg_sleep(0.1);
  end loop;
  raise exception 'race_s2 never blocked at the reclaim UPDATE (holding a tuple lock) on this session';
end \$w\$;"
# s1's row-lock-only hold of the W46 claim (no UPDATE/DELETE yet, so a concurrent INSERT .. ON CONFLICT DO NOTHING does not wait on it)
LOCK_W46="select 1 from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46' for update;"

# Case (c): hold the transaction open until s2's claim of the OTHER week is committed and visible (max 10 s) — s2 was never blocked.
WAIT_FOR_S2_DONE="reset role; do \$w\$ begin
  for i in 1..100 loop
    if exists (select 1 from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W47') then return; end if;
    perform pg_sleep(0.1);
  end loop;
  raise exception 'race_s2 never finished its claim of the other week while this session held its own open — it was blocked';
end \$w\$;"

cleanup_db() {
  local rc=0
  kill $(jobs -p) 2>/dev/null || true
  wait 2>/dev/null || true
  db >/dev/null <<SQL || { echo "cleanup: fixtures FAILED" >&2; rc=1; }
delete from public.doc201_digest_claims where kind = 'overdue_digest' and window_key in ('2026-W46', '2026-W47');
-- the ledger is append-only (20261111150000): disable its guard explicitly for the fixture cleanup, in ONE transaction so a failed
-- delete rolls the disable back and the trigger is never left off
begin;
alter table public.doc201_hard_copy_receipts disable trigger trg_hcr_append_only_row;
delete from public.doc201_hard_copy_receipts where employee_id = '$EMP';
alter table public.doc201_hard_copy_receipts enable trigger trg_hcr_append_only_row;
commit;
delete from public.employee_document_records where employee_id = '$EMP';
delete from public.employees where id = '$EMP';
delete from public.document_types where id = '$DT';
delete from public.detachments where id = '$DET';
delete from public.clients where id = '$CLIENT';
delete from public.profiles where id = '$USR';
delete from auth.users where id = '$USR';
SQL
  [ $rc -eq 0 ] || echo "cleanup: INCOMPLETE — the container may hold fixtures; fix before re-running" >&2
}
cleanup() { cleanup_db; rm -f /tmp/doc201_digest_race.s1.out /tmp/doc201_digest_race.s1.err /tmp/doc201_digest_race.s2.out /tmp/doc201_digest_race.s2.err; }
trap cleanup EXIT
trap 'exit 130' INT TERM
cleanup_db

# One guard with a promise made 5 days before it fell due on 2026-11-04: overdue on both Mondays, so each claim has something to say.
db >/dev/null <<SQL
insert into auth.users (id, email, aud, role) values ('$USR', 'zz-digest-race@example.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('$CLIENT', 'ZZ Digest Race Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('$DET', 'ZZ Digest Race Det', 'NCR', 'Test', '$CLIENT', '2025-01-01');
insert into public.document_types (id, key, label, requires_expiry) values ('$DT', 'zz_digest_race', 'ZZ Digest Race', true);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values ('$EMP', 'guard', 'on_duty', '$DET', 'zz', 'digest-race');
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date) values ('$EMP', '$DT', '2025-01-01', '2030-01-01');
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind, promised_by,
    made_at, promiser_role, promiser_employee_id, recorded_by)
select '$EMP', '$DT', dt.key, r.generation, 'promised', gen_random_uuid(), 'will_submit', date '2026-11-04',
       (date '2026-10-30' + time '12:00') at time zone 'Asia/Manila', 'guard', '$EMP', '$USR'
  from public.document_types dt join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = '$EMP'
 where dt.id = '$DT';
SQL

fail() { echo "FAIL: $*"; exit 1; }
claims() { db -c "select count(*) from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '$1'"; }
# run_pair <s1-sql> <s2-sql> : s1 claims first, s2 half a second later; both run in the background and a bare `wait` reaps both
# before any failure is reported. Each session's exit code goes to its own file (no `wait <pid>`: the pipeline guard cannot
# resolve a variable argument to `wait`). A failed s1 aborts its transaction, which releases s2.
run_pair() {
  rm -f "/tmp/doc201_digest_race.s1.rc" "/tmp/doc201_digest_race.s2.rc"
  ( db > "/tmp/doc201_digest_race.s1.out" 2> "/tmp/doc201_digest_race.s1.err" <<<"$1"; echo $? > "/tmp/doc201_digest_race.s1.rc" ) &
  sleep 0.5
  ( db > "/tmp/doc201_digest_race.s2.out" 2> "/tmp/doc201_digest_race.s2.err" <<<"set application_name = 'race_s2'; $2"; echo $? > "/tmp/doc201_digest_race.s2.rc" ) &
  wait
  [ "$(cat "/tmp/doc201_digest_race.s1.rc")" = 0 ] || fail "session 1 failed: $(cat "/tmp/doc201_digest_race.s1.err")"
  [ "$(cat "/tmp/doc201_digest_race.s2.rc")" = 0 ] || fail "session 2 failed: $(cat "/tmp/doc201_digest_race.s2.err")"
}
CLAIM() { echo "select '$1=' || (public.doc201_overdue_digest_claim(date '$2') ->> 'status');"; }
# doc201_digest_claim_take (stale window 3600 s): prints "<label>=<status> <claim_token or ->".
TAKE() { echo "select '$1=' || (t.r ->> 'status') || ' ' || coalesce(t.r ->> 'claim_token', '-') from (select public.doc201_digest_claim_take('overdue_digest', '$2', 3600) as r) t;"; }
# doc201_digest_claim_release: prints "<label>=<true|false>".
RELEASE() { echo "select '$1=' || public.doc201_digest_claim_release('overdue_digest', '$2', '$3'::uuid);"; }
OLDTOK=d0c22720-0000-4000-a000-0000000000f1
# an undelivered claim whose run died two hours ago (older than the 3600 s stale window), holding OLDTOK
seed_stale() { db >/dev/null -c "insert into public.doc201_digest_claims (kind, window_key, claim_token, claimed_at, delivered_at) values ('overdue_digest', '2026-W46', '$OLDTOK', now() - interval '2 hours', null)"; }
clear_w46() { db >/dev/null -c "delete from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'"; }
row_token() { db -c "select claim_token from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'"; }
tok_of() { sed -n 's/^[a-z0-9]*=[a-z_]* //p' "$1"; }

# (a) s1 claims and holds; s2 blocks on the unique key; s1 commits -> s2 already_sent, still one row.
run_pair "begin; $AS_SERVICE $(CLAIM s1 $MON1) $WAIT_FOR_S2 commit;" \
         "begin; $AS_SERVICE $(CLAIM s2 $MON1) commit;"
grep -qx 's1=claimed' "/tmp/doc201_digest_race.s1.out" || fail "case a: s1 did not claim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -qx 's2=already_sent' "/tmp/doc201_digest_race.s2.out" || fail "case a: s2 was not told already_sent ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case a: expected exactly one claim row"
echo "case a (same week, s1 commits, s2 proven blocked -> already_sent, one row): PASS"
db >/dev/null -c "delete from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'"

# (b) s1 claims then rolls back; s2 (blocked meanwhile) takes the claim.
run_pair "begin; $AS_SERVICE $(CLAIM s1 $MON1) $WAIT_FOR_S2 rollback;" \
         "begin; $AS_SERVICE $(CLAIM s2 $MON1) commit;"
grep -qx 's1=claimed' "/tmp/doc201_digest_race.s1.out" || fail "case b: s1 did not claim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -qx 's2=claimed' "/tmp/doc201_digest_race.s2.out" || fail "case b: s2 did not take the claim after the rollback ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case b: expected exactly one claim row"
echo "case b (same week, s1 rolls back, s2 proven blocked -> s2 claims): PASS"
db >/dev/null -c "delete from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'"

# (c) different ISO weeks: s1 holds W46 open and s2 claims W47 without waiting; s1 only commits after s2's claim is visible.
run_pair "begin; $AS_SERVICE $(CLAIM s1 $MON1) $WAIT_FOR_S2_DONE commit;" \
         "begin; $AS_SERVICE $(CLAIM s2 $MON2) commit;"
grep -qx 's1=claimed' "/tmp/doc201_digest_race.s1.out" || fail "case c: s1 did not claim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -qx 's2=claimed' "/tmp/doc201_digest_race.s2.out" || fail "case c: s2 did not claim the other week ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] && [ "$(claims 2026-W47)" = "1" ] || fail "case c: expected one claim row per week"
echo "case c (different weeks, s2 never blocked): PASS"
clear_w46
db >/dev/null -c "delete from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W47'"

# (d) two first takes: s1 inserts and holds, s2 blocks on the unique key, s1 commits -> s2 in_progress (a fresh undelivered row), one row.
run_pair "begin; $AS_SERVICE $(TAKE s1 2026-W46) $WAIT_FOR_S2 commit;" \
         "begin; $AS_SERVICE $(TAKE s2 2026-W46) commit;"
grep -q '^s1=claimed ' "/tmp/doc201_digest_race.s1.out" || fail "case d: s1 did not claim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -q '^s2=in_progress ' "/tmp/doc201_digest_race.s2.out" || fail "case d: s2 was not told in_progress ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case d: expected exactly one claim row"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s1.out)" ] || fail "case d: the row does not hold the winner's token"
echo "case d (take x take, s2 proven blocked -> exactly one claimed, other in_progress): PASS"
clear_w46

# (e) two reclaimers of one stale undelivered row: s1 reclaims (UPDATE uncommitted), s2 waits in the step-1 INSERT .. ON CONFLICT (the unique-key check
# waits for the transaction that updated the row), s1 commits -> s2's INSERT conflicts, its UPDATE sees a fresh row, in_progress; exactly one new token,
# and it is not the dead one. (s2 does not reach the UPDATE's lock re-check here; (e2) does.)
seed_stale
run_pair "begin; $AS_SERVICE $(TAKE s1 2026-W46) $WAIT_FOR_S2 commit;" \
         "begin; $AS_SERVICE $(TAKE s2 2026-W46) commit;"
grep -q '^s1=claimed ' "/tmp/doc201_digest_race.s1.out" || fail "case e: s1 did not reclaim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -q '^s2=in_progress ' "/tmp/doc201_digest_race.s2.out" || fail "case e: s2 was not told in_progress ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case e: expected exactly one claim row"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s1.out)" ] || fail "case e: the row does not hold the winner's token"
[ "$(row_token)" != "$OLDTOK" ] || fail "case e: the reclaim kept the dead token"
echo "case e (two reclaimers of a stale row, s2 proven blocked -> one claimed with a new token): PASS"
clear_w46

# (e2) s1 holds ONLY a row lock on the stale row; s2 passes the INSERT (no conflict wait) and blocks at the reclaim UPDATE (proven: it holds the row's
# tuple lock). s1 then reclaims and commits -> s2's UPDATE re-checks its WHERE against the fresh row, matches nothing, and ends in_progress.
seed_stale
run_pair "begin; $LOCK_W46 $WAIT_FOR_S2_AT_UPDATE $AS_SERVICE $(TAKE s1 2026-W46) commit;" \
         "begin; $AS_SERVICE $(TAKE s2 2026-W46) commit;"
grep -q '^s1=claimed ' "/tmp/doc201_digest_race.s1.out" || fail "case e2: s1 did not reclaim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -q '^s2=in_progress ' "/tmp/doc201_digest_race.s2.out" || fail "case e2: s2 was not told in_progress ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case e2: expected exactly one claim row"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s1.out)" ] || fail "case e2: the row does not hold the winner's token"
[ "$(row_token)" != "$OLDTOK" ] || fail "case e2: the reclaim kept the dead token"
echo "case e2 (row lock only, s2 proven blocked at the reclaim UPDATE -> the UPDATE re-check loses, in_progress): PASS"
clear_w46

# (f) the owner's release lands first: s1 (the owner, OLDTOK) deletes the stale row and holds, s2 waits in the step-1 INSERT, s1 commits -> the INSERT
# succeeds on pass 1. No error, one row, the reclaimer's token. (The loop's second pass is not run here; (f2) does.)
seed_stale
run_pair "begin; $AS_SERVICE $(RELEASE s1 2026-W46 $OLDTOK) $WAIT_FOR_S2 commit;" \
         "begin; $AS_SERVICE $(TAKE s2 2026-W46) commit;"
grep -qx 's1=true' "/tmp/doc201_digest_race.s1.out" || fail "case f: the owner's release did not delete ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -q '^s2=claimed ' "/tmp/doc201_digest_race.s2.out" || fail "case f: the reclaimer did not end claimed ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case f: expected exactly one claim row"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s2.out)" ] && [ "$(row_token)" != "$OLDTOK" ] || fail "case f: the row does not hold the reclaimer's new token"
echo "case f (reclaim races the owner's release, release first, s2 proven blocked -> reclaimer claimed): PASS"
clear_w46

# (f2) s1 holds ONLY a row lock on the stale row; s2 blocks at the reclaim UPDATE; s1 (the owner, OLDTOK) releases and commits -> the UPDATE finds no
# row, step 3 finds none, the loop goes round and pass 2's INSERT claims the window. No error, one row, the reclaimer's token.
seed_stale
run_pair "begin; $LOCK_W46 $WAIT_FOR_S2_AT_UPDATE $AS_SERVICE $(RELEASE s1 2026-W46 $OLDTOK) commit;" \
         "begin; $AS_SERVICE $(TAKE s2 2026-W46) commit;"
grep -qx 's1=true' "/tmp/doc201_digest_race.s1.out" || fail "case f2: the owner's release did not delete ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -q '^s2=claimed ' "/tmp/doc201_digest_race.s2.out" || fail "case f2: the reclaimer did not end claimed ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case f2: expected exactly one claim row"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s2.out)" ] && [ "$(row_token)" != "$OLDTOK" ] || fail "case f2: the row does not hold the reclaimer's new token"
echo "case f2 (row lock only, s2 proven blocked at the reclaim UPDATE, row deleted -> loop pass 2 claims): PASS"
clear_w46

# (g) the reclaim lands first: s1 reclaims and holds, s2 (the owner, OLDTOK) tries to release and blocks, s1 commits -> the release's WHERE
# re-checks against the new token, deletes nothing and returns false; the reclaimer's claim stands.
seed_stale
run_pair "begin; $AS_SERVICE $(TAKE s1 2026-W46) $WAIT_FOR_S2 commit;" \
         "begin; $AS_SERVICE $(RELEASE s2 2026-W46 $OLDTOK) commit;"
grep -q '^s1=claimed ' "/tmp/doc201_digest_race.s1.out" || fail "case g: s1 did not reclaim ($(cat "/tmp/doc201_digest_race.s1.out"))"
grep -qx 's2=false' "/tmp/doc201_digest_race.s2.out" || fail "case g: the dead token's release was not a no-op ($(cat "/tmp/doc201_digest_race.s2.out"))"
[ "$(claims 2026-W46)" = "1" ] || fail "case g: the reclaimer's row was deleted by the dead token"
[ "$(row_token)" = "$(tok_of /tmp/doc201_digest_race.s1.out)" ] || fail "case g: the row does not hold the reclaimer's token"
echo "case g (reclaim races the dead owner's release, reclaim first, s2 proven blocked -> release is a no-op): PASS"

echo "digest race: ALL PASS"
