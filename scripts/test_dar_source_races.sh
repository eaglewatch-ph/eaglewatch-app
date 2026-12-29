#!/usr/bin/env bash
# scripts/test_dar_source_races.sh — two real sessions racing (DAR is the source of truth).
# LOCAL STACK ONLY (supabase_db_e2e-ci by default; DB_CONTAINER=<name> overrides). Seeds committed fixtures under the da…
# id prefix on a FUTURE work date (2030) and removes them on exit. Needs
# 20261008190000_dar_source_of_truth.sql applied. Expected last line: "races: ALL PASS".
#
# What it proves (live confirmation only — the negative proofs are the sql-arms
# RACE CONTROL arms in the isolated container; there is deliberately NO
# --mutate mode: a function replaced inside a rolled-back transaction is invisible
# to the other racing session, and a committed replacement must never touch the
# shared stack):
#
#   s1  (race_s1)  BEGIN; INSERT dar_entries (submitted, present) for guard G at the
#                  DAR-owned fixture site O; hold the transaction open until s2 is
#                  proven blocked ON s1; COMMIT.
#   s2  (race_s2)  INSERT guard_soundoffs for G at the plain fixture site P, same date.
#
#   Then: the dtr_entries cell is source='dar' with the DAR times at site O, and
#   exactly ONE kept_prior sound-off row was logged. Race 1 uses a 'start'
#   sound-off, race 2 a 'day_off' sound-off.
set -euo pipefail
DB_CONTAINER=${DB_CONTAINER:-supabase_db_e2e-ci}   # override for a private stack, e.g. DB_CONTAINER=supabase_db_dar-source
DB=(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qtA)

U=da100000-0000-0000-0000-000000000001      # auth user: submitted_by of the sound-offs
G=da200000-0000-0000-0000-000000000001      # the guard both sessions write for
O=da400000-0000-0000-0000-000000000001      # DAR-owned site
P=da400000-0000-0000-0000-000000000002      # plain site (DAR off)
POST=da500000-0000-0000-0000-000000000001   # post at O (dar_entries.post_id)
DAR1=da600000-0000-0000-0000-000000000001   # race 1 DAR entry
DAR2=da600000-0000-0000-0000-000000000002   # race 2 DAR entry
# Future dates: no real data lives there and no payroll period is open on them.
D1=2030-03-04
D2=2030-03-05
OWNED_FROM=2030-01-01
AS_SERVICE="set role service_role; select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false);"
TMP=$(mktemp -d)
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

# Children first. Each statement is its own psql call so one failure cannot hide
# the rest; the order mirrors the e2e cleanup (DARs before sound-offs before cells).
CLEANUP_SQL=(
  "delete from public.dar_entries where detachment_id in ('$O','$P')"
  "delete from public.guard_soundoffs where guard_id = '$G'"
  "delete from public.dtr_entries where guard_id = '$G'"
  "delete from public.dtr_source_conflicts where guard_id = '$G'"
  "delete from public.dtr_conflict_resolutions where guard_id = '$G'"
  # no separate posts delete: a site with DAR on keeps an active post, so they go with the site (cascade)
  "delete from public.detachment_dar_hours_history where detachment_id in ('$O','$P')"
  "delete from public.detachments where id in ('$O','$P')"
  "delete from public.employees where id = '$G'"
  "delete from auth.users where id = '$U'"
)

cleanup() {
  local rc=0 stmt err
  err=$(mktemp)
  for p in ${BG_PIDS[@]+"${BG_PIDS[@]}"}; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done
  BG_PIDS=()
  for stmt in "${CLEANUP_SQL[@]}"; do
    "${DB[@]}" -c "$stmt" >/dev/null 2>"$err" \
      || { echo "cleanup FAILED: $stmt -> $(cat "$err")" >&2; rc=1; }
  done
  rm -f "$err"
  rm -rf "$TMP"
  [ $rc -eq 0 ] || echo "cleanup: INCOMPLETE — the shared container may hold da… fixtures; fix before re-running" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() { echo "FAIL: $*"; exit 1; }

docker inspect "$DB_CONTAINER" >/dev/null 2>&1 || fail "container $DB_CONTAINER is not running"
[ "$("${DB[@]}" -c "select to_regprocedure('public.dar_owns_hours(uuid,date)') is not null and to_regclass('public.dtr_conflict_resolutions') is not null")" = "t" ] \
  || fail "20261008190000_dar_source_of_truth.sql is not applied to this stack"

cleanup; TMP=$(mktemp -d)

# Fixtures. O: DAR on and owning hours from a date before D1/D2, inserted as postgres
# (no JWT role claim) so the guard keeps the supplied date. P: DAR off.
"${DB[@]}" >/dev/null <<SQL
begin; -- a site inserted with DAR on needs its post by commit
insert into auth.users (id, email) values ('$U','zz-dar-race@example.test');
insert into public.employees (id, employee_type, status, full_name)
  values ('$G','guard','on_duty','ZZ DAR Race Guard');
insert into public.detachments (id, name, area, city, is_dar_enabled, dar_owns_hours_from) values
  ('$O','ZZ DAR Race Owned Site','NCR','Test', true, '$OWNED_FROM'),
  ('$P','ZZ DAR Race Plain Site','NCR','Test', false, null);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order)
  values ('$POST','$O','ZZ1','ZZ DAR Race Post',1);
commit;
SQL
[ "$("${DB[@]}" -c "select public.dar_owns_hours('$O','$D1') and public.dar_owns_hours('$O','$D2') and not public.dar_owns_hours('$P','$D1')")" = "t" ] \
  || fail "fixture ownership is wrong (O must own $D1/$D2, P must not)"

# run_pair <s1-sql> <s2-sql> : s1 in background (must block s2, then commit), s2 in foreground.
run_pair() {
  "${DB[@]}" > "$TMP/s1.out" 2> "$TMP/s1.err" <<<"set application_name = 'race_s1'; $1" &
  local p1=$!
  sleep 0.5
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

# cell <date> -> "source|HH:MM in|HH:MM out|site|status" (PHT), empty when there is no cell.
cell() {
  "${DB[@]}" -c "select source || '|' || coalesce(to_char(time_in at time zone 'Asia/Manila','HH24:MI'),'-') || '|' ||
                        coalesce(to_char(time_out at time zone 'Asia/Manila','HH24:MI'),'-') || '|' ||
                        detachment_id || '|' || status
                   from public.dtr_entries where guard_id = '$G' and work_date = '$1'"
}
kept_prior() {
  "${DB[@]}" -c "select count(*) from public.dtr_source_conflicts
                  where guard_id = '$G' and work_date = '$1'
                    and to_source = 'soundoff' and resolution = 'kept_prior'"
}
all_conflicts() {
  "${DB[@]}" -c "select count(*) from public.dtr_source_conflicts where guard_id = '$G' and work_date = '$1'"
}
soundoffs_at_plain_site() {
  "${DB[@]}" -c "select count(*) from public.guard_soundoffs where guard_id = '$G' and deleted_at is null and detachment_id = '$P'"
}

# Race 1 — a sound-off ('start') at the plain site P commits while the DAR for the same
# guard/date at the owned site O is still uncommitted. s2's upsert must wait on s1's
# cell insert, then see the committed DAR cell is owned and refuse to overwrite it.
run_pair "begin; $AS_SERVICE
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('$DAR1','$O','$POST','$D1','DS','$G','$D1 08:00:00+08','$D1 20:00:00+08','present','submitted');
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('$G','$U','$P','DS','start','$D1 09:00:00+08');
commit;"
GOT=$(cell "$D1")
[ "$GOT" = "dar|08:00|20:00|$O|present" ] || fail "race 1: the cell is '$GOT', expected 'dar|08:00|20:00|$O|present' (sound-off overwrote the DAR, or the cell is missing)"
[ "$(kept_prior "$D1")" = "1" ] || fail "race 1: expected exactly one kept_prior sound-off row, found $(kept_prior "$D1") (all conflicts: $(all_conflicts "$D1"))"
[ "$(soundoffs_at_plain_site)" = "1" ] || fail "race 1: the sound-off row itself was not kept as evidence"
echo "race 1 (DAR commit vs start sound-off at a plain site, s2 proven blocked): PASS"

# Race 2 — the same race with a day_off sound-off, on the next date (so race 1's rows
# stay put and nothing has to be torn down between the two).
run_pair "begin; $AS_SERVICE
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('$DAR2','$O','$POST','$D2','DS','$G','$D2 08:00:00+08','$D2 20:00:00+08','present','submitted');
$WAIT_FOR_S2 commit;" \
"begin; $AS_SERVICE
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('$G','$U','$P','DS','day_off','$D2 09:00:00+08');
commit;"
GOT=$(cell "$D2")
[ "$GOT" = "dar|08:00|20:00|$O|present" ] || fail "race 2: the cell is '$GOT', expected 'dar|08:00|20:00|$O|present' (day-off sound-off overwrote the DAR, or the cell is missing)"
[ "$(kept_prior "$D2")" = "1" ] || fail "race 2: expected exactly one kept_prior sound-off row, found $(kept_prior "$D2") (all conflicts: $(all_conflicts "$D2"))"
[ "$("${DB[@]}" -c "select count(*) from public.dtr_source_conflicts where guard_id = '$G' and work_date = '$D2' and resolution = 'kept_prior' and new_status = 'day_off'")" = "1" ] \
  || fail "race 2: the kept_prior row does not record the refused day_off"
echo "race 2 (DAR commit vs day_off sound-off at a plain site, s2 proven blocked): PASS"
echo "races: ALL PASS"
