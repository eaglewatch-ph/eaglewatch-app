"""Records one roster-import run around a reseed apply, so the statistics know exactly when a
run started and ended (Deployment Statistics, Rev 3 F2).

The dated chunked runner (reseed_run_chunked_<date>.py) wraps its chunk loop AND the stale-leave
sweep in `tracked_import_run`. On --apply it calls the database function begin_roster_import_run()
before the first chunk and finish_roster_import_run(run_id, p_ok) when the block ends, even when a chunk
raises: p_ok is true when the block finished and false when it raised, so a failed run is recorded as
failed (the statistics then ignore it as a window boundary and count what it filed in the retry's
window, R1-B1). A dry run never opens a run. Movements the import files while a run is open are linked
to it by a trigger, and status changes inside its time span count as import returns to duty.

After each chunk the dated runner (reseed_run_chunked_2026_11_05.py and later) also calls
touch_roster_import_run(run_id), which stamps the run's last_activity_at. That is the evidence that the run was
still working, so a run that is closed as stale (idle for more than 6 hours) ends where its work ended, and a late
finish can reinstate it (Deployment Statistics PR 3, D5 / R3 / F3).

KEEP THIS WRAPPER when editing the runner (scripts/reseed_run_chunked.py) for a new round:
scripts/reseed_round.py refuses a runner that does not use it.

Start check (20270216100100): begin_roster_import_run refuses (SQLSTATE EWI01) while the previous run (highest run id) is unfinished or
not ok, unless the runner passes that run's id as p_accept_run_id (`--accept-run N`; accept_run_id= here). The refusal is an ImportRunError
whose plain message names the run and the flag. KEEP the flag wiring when editing the runner.

Failure rules:
  * the functions do not exist yet (HTTP 404 / PostgREST PGRST202; the migration reaches production
    only after its PR merges): print one warning and carry on without a run;
  * any other begin error is fatal BEFORE any chunk is applied (ImportRunError, nothing written);
  * finish and touch are each retried 3 times (after 1 s, 3 s and 9 s) before they give up;
  * a finish error is printed loudly but never raised, so it cannot hide the chunk results;
  * a touch error is never fatal either: one warning line, and the import carries on.

Export day (Deployment Statistics, stats-correctness plan Rev 4 D3): a runner that passes
`export_day=` to tracked_import_run makes it call set_roster_import_export_day(p_run_id, p_export_day) right
after begin, so the statistics window of the run ends on the day the sheet was exported, not on the day it was
imported. A real error (22023, no_data_found / P0002, a 5xx, a connection failure) is fatal BEFORE any chunk (the
run is closed as failed and ImportRunError surfaces); a missing function (404 / PGRST202) prints ONE loud warning
and the import carries on (the window then ends on the run day). A dry run only says which day it would record.

Stats refresh (D5): when the run closed ok, refresh_stats_after_import recomputes the whole nightly-cron horizon,
yesterday - 119 ... yesterday (PHT, yesterday of the import day), with ONE compute_deployment_stats(p_date) call
per day (30 s HTTP timeout, one retry; after 3 consecutive failed days it stops calling and counts the rest as
failed). Failures are collected and NEVER fatal (the exit code is unchanged); the
loud `STATS REFRESH INCOMPLETE` line names them and the 00:45 PHT job redoes them. A missing function (old schema)
prints one warning.

    /usr/bin/python3 scripts/reseed_import_run.py --self-test
"""
from __future__ import annotations

import contextlib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Iterator, List, Optional, Tuple

BEGIN_RPC = "begin_roster_import_run"
FINISH_RPC = "finish_roster_import_run"
TOUCH_RPC = "touch_roster_import_run"
EXPORT_DAY_RPC = "set_roster_import_export_day"
STATS_RPC = "compute_deployment_stats"

# The nightly cron recomputes the last 120 days (yesterday - 119 ... yesterday); the post-import refresh covers the same horizon.
STATS_HORIZON_DAYS = 120
STATS_HTTP_TIMEOUT = 30  # seconds, per compute_deployment_stats call
STATS_RETRY_DELAY = 1.0  # seconds before the one retry of a failed day
STATS_BREAKER = 3  # consecutive failed days (each already retried once) after which the refresh stops calling
PHT = timezone(timedelta(hours=8))

# Seconds to wait before retry 1, 2 and 3 of a finish / touch call (so up to 4 attempts in all).
RETRY_DELAYS = (1.0, 3.0, 9.0)

MISSING_WARNING = ("import-run tracking not available yet — the statistics will infer this run "
                   "from its movements")
EXPORT_DAY_MISSING_WARNING = "export day NOT recorded — the window ends on the run day"


PREVIEW_DETAIL_COUNTS_NOTE = ("NOTE: the phone / civil-status change counts in this preview may be low when the sheet is split into chunks "
                              "(a dry-run chunk cannot see an earlier dry-run chunk's rows); the apply decides per guard across all chunks")


def preview_detail_counts_note(apply: bool, chunk_count: int) -> Optional[str]:
    """One warning line for a DRY RUN whose sheet goes in more than one chunk, else None. A dry-run chunk writes nothing, so it cannot see
    what an earlier chunk would have changed; the phone and civil-status counts of the preview can therefore read low."""
    if apply or chunk_count <= 1:
        return None
    return PREVIEW_DETAIL_COUNTS_NOTE


def export_day_missing_warning(export_day: str) -> str:
    """The loud line for a setter that is not deployed. It carries the export day in a parseable tail,
    `(export day YYYY-MM-DD)`, so the round summary (reseed_round.export_day_line, R2-F1) can print the exact hand statement."""
    return f"{EXPORT_DAY_MISSING_WARNING} (export day {export_day})"
STATS_MISSING_WARNING = ("stats refresh NOT run — compute_deployment_stats is not available; "
                         "the 00:45 PHT job recomputes the days")


class RpcHttpError(Exception):
    """An RPC call that did not return 2xx. status is None for connection-level failures."""

    def __init__(self, status: Optional[int], body: str):
        super().__init__(f"HTTP {status}: {body}" if status is not None else body)
        self.status = status
        self.body = body

    def is_missing_function(self) -> bool:
        """PostgREST answers 404 / PGRST202 for a function it cannot find in its schema cache."""
        return self.status == 404 or "PGRST202" in self.body


class ImportRunError(RuntimeError):
    """begin_roster_import_run failed for a reason other than 'not deployed yet'. Fatal."""


# (url, key, rpc name, JSON body) -> decoded JSON response. Swapped for a fake in the self-test.
Post = Callable[[str, str, str, dict], object]


def post_rpc(url: str, key: str, name: str, body: dict, timeout: float = 60) -> object:
    """POST /rest/v1/rpc/<name> as the service role, in the same style as the parser's call_rpc."""
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/{name}",
        data=json.dumps(body).encode("utf-8"), method="POST",
        headers={
            "Content-Type": "application/json",
            "apikey": key, "Authorization": f"Bearer {key}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raise RpcHttpError(e.code, e.read().decode("utf-8", errors="replace")) from None
    except (urllib.error.URLError, TimeoutError) as e:
        raise RpcHttpError(None, f"{type(e).__name__}: {e}") from None
    if not raw.strip():  # a void function answers 204 with no body
        return None
    try:
        return json.loads(raw)
    except ValueError:
        raise RpcHttpError(200, f"unreadable response: {raw[:200]!r}") from None


def _why(e: Exception) -> str:
    return str(e) if isinstance(e, RpcHttpError) else f"{type(e).__name__}: {e}"


def _post_with_retry(url: str, key: str, name: str, body: dict, post: Post,
                     sleep: Callable[[float], None]) -> None:
    """Call an RPC; on any failure wait RETRY_DELAYS[n] seconds and call it again, silently. Raises the LAST
    error once every retry has failed. Only for calls that are safe to repeat (finish and touch both are)."""
    for delay in RETRY_DELAYS:
        try:
            post(url, key, name, body)
            return
        except Exception:  # noqa: BLE001 - any failure is retried; the last attempt below raises
            sleep(delay)
    post(url, key, name, body)


START_REFUSED_CODE = "EWI01"  # the SQLSTATE begin_roster_import_run raises when the previous run did not finish ok (20270216100100)
_START_REFUSED_RUN = re.compile(r"previous import run #(\d+)")


def start_refused_message(body: str) -> Optional[str]:
    """The operator's message when begin_roster_import_run refused to start on a previous run that is unfinished or not ok, else None.
    The database names the blocking run; the message says to check it and to run again accepting it by id."""
    if START_REFUSED_CODE not in body:
        return None
    m = _START_REFUSED_RUN.search(body)
    if not m:
        return ("the previous import run did not finish ok, so no new import was started. Check that run, then run again with "
                "--accept-run <its run id>")
    n = m.group(1)
    return (f"the previous import run #{n} did not finish ok (still open, went quiet, or ended not ok), so no new import was started. "
            f"Check run #{n} (what it already changed); if it is safe to carry on, run again with --accept-run {n}")


def begin_roster_import_run(url: str, key: str, apply: bool,
                            post: Post = post_rpc, say: Callable[[str], None] = print,
                            accept_run_id: Optional[int] = None) -> Optional[int]:
    """Open a run. -> run_id, or None when there is none (dry run, or the function is not deployed yet).

    accept_run_id: the previous run the operator has checked and accepts (--accept-run N); sent as p_accept_run_id only when set.
    The database refuses to open a run on a previous run that is unfinished or not ok unless it is named here.
    Raises ImportRunError on any other failure: the caller must stop before applying a chunk.
    """
    if not apply:
        return None
    try:
        out = post(url, key, BEGIN_RPC, {} if accept_run_id is None else {"p_accept_run_id": accept_run_id})
    except RpcHttpError as e:
        if e.is_missing_function():
            if accept_run_id is not None:
                # The old zero-argument function (or a stale schema cache) cannot take the acceptance: never drop it silently.
                raise ImportRunError(
                    f"--accept-run {accept_run_id} was not applied: the database does not know the start check that takes it yet "
                    "(migration not live, or its schema cache is not refreshed). Nothing was imported; try again once it is live") from None
            say(f"WARNING: {MISSING_WARNING}")
            return None
        refused = start_refused_message(e.body)
        if refused:
            raise ImportRunError(refused) from None
        raise ImportRunError(f"{BEGIN_RPC} failed ({e})") from None
    if isinstance(out, bool) or not isinstance(out, int):
        raise ImportRunError(f"{BEGIN_RPC} returned {out!r}, expected a run id")
    say(f"import run #{out} opened")
    return out


# Postgres codes a real setter refusal can carry: 22023 invalid_parameter_value, P0002 no_data_found.
_SETTER_REFUSAL_MARKERS = ("22023", "P0002", "no_data_found")


def _setter_function_missing(e: RpcHttpError) -> bool:
    """Is a failed set_roster_import_export_day call 'the function is not deployed yet'? PGRST202 always is. A bare 404
    is too, unless its body carries a Postgres refusal (a P0002 no_data_found may reach us as a 404 and is REAL)."""
    if "PGRST202" in e.body:
        return True
    return e.status == 404 and not any(m in e.body for m in _SETTER_REFUSAL_MARKERS)


def set_roster_import_export_day(url: str, key: str, run_id: int, export_day: str,
                                 post: Post = post_rpc, say: Callable[[str], None] = print) -> bool:
    """Record the day the sheet was exported against an open run. -> True when recorded, False when the function is
    not deployed yet (one loud warning; the window then ends on the run day). Raises ImportRunError on any other
    failure: the caller must stop before applying a chunk."""
    try:
        post(url, key, EXPORT_DAY_RPC, {"p_run_id": run_id, "p_export_day": export_day})
    except RpcHttpError as e:
        if _setter_function_missing(e):
            say(f"WARNING: {export_day_missing_warning(export_day)}")
            return False
        raise ImportRunError(f"{EXPORT_DAY_RPC}({run_id}, {export_day}) failed ({e})") from None
    say(f"export day {export_day} recorded for import run #{run_id}")
    return True


def finish_roster_import_run(url: str, key: str, run_id: Optional[int],
                             post: Post = post_rpc, say: Callable[[str], None] = print,
                             ok: bool = True, sleep: Callable[[float], None] = time.sleep) -> bool:
    """Close a run, recording its outcome (ok=False: the run raised). -> True when closed (or there
    was no run). A failed call is retried 3 times (1 s, 3 s, 9 s) before it is reported. Never raises: the
    import already committed, and a failure here must not hide its results."""
    if run_id is None:
        return True
    try:
        _post_with_retry(url, key, FINISH_RPC, {"p_run_id": run_id, "p_ok": ok}, post, sleep)
    except Exception as e:  # noqa: BLE001 - any failure is reported, none may escape
        why = _why(e)
        say(f"\n=== IMPORT RUN #{run_id} NOT CLOSED (non-fatal; the chunk results above stand): {why} ===")
        # the hand fix must record the same outcome, or a failed run would be closed as a success
        args = f"{run_id}" if ok else f"{run_id}, false"
        say(f"Close it by hand in the SQL editor: select public.{FINISH_RPC}({args});")
        say("Until it is closed, status changes made in the app count as import returns, and the run is not a "
            "statistics window boundary yet. Close it with the statement above. The next import closes a run left "
            "idle for more than 6 hours as FAILED (stale), and the statement still works after that: it replaces "
            "that guess with the real outcome and the run is reinstated (the nightly recompute picks it up).")
        return False
    say(f"import run #{run_id} closed" if ok else
        f"import run #{run_id} closed as FAILED (the statistics ignore it as a window boundary)")
    return True


def touch_roster_import_run(url: str, key: str, run_id: Optional[int],
                            post: Post = post_rpc, say: Callable[[str], None] = print,
                            sleep: Callable[[float], None] = time.sleep) -> bool:
    """Record that the run just committed a chunk (stamps its last_activity_at), so a run closed as stale
    ends where its work ended. -> True when recorded (or there was no run: a dry run, or tracking not deployed).
    A failed call is retried 3 times (1 s, 3 s, 9 s). NEVER fatal: a miss costs only a less exact run end, so
    it prints one warning line and the import carries on."""
    if run_id is None:
        return True
    try:
        _post_with_retry(url, key, TOUCH_RPC, {"p_run_id": run_id}, post, sleep)
    except Exception as e:  # noqa: BLE001 - a touch may never stop the import
        say(f"WARNING: could not record activity for import run #{run_id} ({_why(e)}); carrying on — "
            "the chunk results stand, but the run's end may be recorded earlier than its last chunk")
        return False
    return True


def runner_export_day(runner_file_name: str) -> Optional[str]:
    """YYYY-MM-DD from a dated runner's file name (reseed_run_chunked_2026_11_05.py -> 2026-11-05), or None."""
    m = re.search(r"(\d{4})_(\d{2})_(\d{2})\.py$", runner_file_name)
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else None


def today_pht() -> date:
    return datetime.now(PHT).date()


def stats_refresh_days(import_day: date) -> List[date]:
    """The days to recompute after an import on import_day: yesterday - 119 ... yesterday, oldest first."""
    yesterday = import_day - timedelta(days=1)
    return [yesterday - timedelta(days=STATS_HORIZON_DAYS - 1 - i) for i in range(STATS_HORIZON_DAYS)]


def refresh_stats_after_import(url: str, key: str, import_day: Optional[date] = None,
                               post: Optional[Post] = None, say: Callable[[str], None] = print,
                               sleep: Callable[[float], None] = time.sleep) -> Tuple[List[date], List[Tuple[date, str]]]:
    """Recompute the statistics over the whole nightly-cron horizon, one compute_deployment_stats(p_date) call per
    day (each its own transaction, so a cancelled day keeps its previous rows), 30 s HTTP timeout, one retry.
    -> (days refreshed, [(day, why)] failed). NEVER raises and never changes the exit code: the import already
    committed. A missing function (old schema) prints one warning and stops; failed days print the loud
    STATS REFRESH INCOMPLETE line (the 00:45 PHT job redoes them)."""
    days = stats_refresh_days(import_day or today_pht())
    if post is None:
        def post(u: str, k: str, name: str, body: dict) -> object:  # noqa: E306 - the real call, with the refresh timeout
            return post_rpc(u, k, name, body, timeout=STATS_HTTP_TIMEOUT)
    done: List[date] = []
    failed: List[Tuple[date, str]] = []
    skipped: List[date] = []  # days never tried because the breaker tripped (also counted in `failed`)
    streak = 0
    try:
        for i, d in enumerate(days):
            if streak >= STATS_BREAKER:
                skipped = days[i:]
                failed.extend((x, "not tried: the refresh stopped") for x in skipped)
                break
            why = ""
            for attempt in (1, 2):
                try:
                    post(url, key, STATS_RPC, {"p_date": d.isoformat()})
                    why = ""
                    break
                except RpcHttpError as e:
                    if e.is_missing_function():
                        say(f"WARNING: {STATS_MISSING_WARNING}")
                        return done, failed
                    why = _why(e)
                except Exception as e:  # noqa: BLE001 - one bad day may not stop the others
                    why = _why(e)
                if attempt == 1:
                    sleep(STATS_RETRY_DELAY)
            if why:
                failed.append((d, why))
                streak += 1
            else:
                done.append(d)
                streak = 0  # a success resets the counter
    except Exception as e:  # noqa: BLE001 - nothing here may escape
        say(f"WARNING: stats refresh stopped early ({_why(e)}); the 00:45 PHT job recomputes the days")
        return done, failed
    if failed:
        tried = [d for d, _ in failed[:len(failed) - len(skipped)]]
        parts = [d.isoformat() for d in tried[:10]]
        if len(tried) > 10:
            parts.append(f"+{len(tried) - 10} more")
        if skipped:  # compact: one range, not the dates
            parts.append(f"{skipped[0].isoformat()} … {skipped[-1].isoformat()} not tried")
        say(f"\n=== STATS REFRESH INCOMPLETE: {len(failed)} of {len(days)} days failed ({', '.join(parts)}); "
            f"the 00:45 PHT job redoes them ===")
        if skipped:
            say(f"stopped after {STATS_BREAKER} consecutive failures")
        say(f"first failure: {failed[0][0].isoformat()}: {failed[0][1]}")
    else:
        say(f"stats refreshed {len(done)} days ({done[0].isoformat()} … {done[-1].isoformat()})")
    return done, failed


@contextlib.contextmanager
def tracked_import_run(url: str, key: str, apply: bool,
                       post: Post = post_rpc, say: Callable[[str], None] = print,
                       sleep: Callable[[float], None] = time.sleep,
                       export_day: Optional[str] = None, refresh_stats: bool = True,
                       accept_run_id: Optional[int] = None) -> Iterator[Optional[int]]:
    """Open a run before the block, close it after, whatever happens inside. The run is closed as
    FAILED when the block raised (any BaseException: a chunk error, sys.exit, Ctrl-C), as successful
    when it ran to the end. The original exception always surfaces.

    export_day (YYYY-MM-DD, the day the sheet was exported): recorded right after begin with
    set_roster_import_export_day. A real error closes the run as FAILED and raises ImportRunError before the block
    runs (so before any chunk); a missing function warns once and carries on. A dry run only says what it would record.
    After a successful close of an ok run the statistics are refreshed (refresh_stats_after_import, never fatal);
    refresh_stats=False is for the self-tests that only look at begin / finish.
    accept_run_id: sent to begin_roster_import_run (the runner's --accept-run N)."""
    import_day = today_pht()  # the day the import ran (PHT), fixed now so a run that crosses midnight refreshes the same range
    run_id = begin_roster_import_run(url, key, apply, post, say, accept_run_id)
    if export_day is not None:
        if not apply:
            say(f"export day {export_day} would be recorded for this run (dry run: nothing is recorded)")
        elif run_id is not None:
            try:
                set_roster_import_export_day(url, key, run_id, export_day, post, say)
            except BaseException:  # not only ImportRunError: Ctrl-C and a transport error such as socket.timeout leave the run open too
                finish_roster_import_run(url, key, run_id, post, say, sleep=sleep, ok=False)
                raise
    ok = True
    try:
        yield run_id
    except BaseException:
        ok = False
        raise
    finally:
        closed = finish_roster_import_run(url, key, run_id, post, say, sleep=sleep, ok=ok)
        if refresh_stats and closed and ok and run_id is not None:
            # a stats refresh failure is reported by the refresh itself and may never hide the chunk results
            refresh_stats_after_import(url, key, import_day, None if post is post_rpc else post, say, sleep)


# --------------------------------------------------------------------------
# Self-test (no network: a fake HTTP layer)
# --------------------------------------------------------------------------


def self_test() -> int:
    fails: List[str] = []

    def check(name: str, cond: bool) -> None:
        if not cond:
            fails.append(name)

    def fake(*results: object):
        """A fake `post` answering from `results` in order (an exception instance is raised)."""
        calls: List[tuple] = []
        queue = list(results)

        def post(url: str, key: str, name: str, body: dict) -> object:
            calls.append((name, body))
            res = queue.pop(0) if queue else None
            if isinstance(res, BaseException):
                raise res
            return res
        return post, calls

    def collect():
        lines: List[str] = []
        return lines, lines.append

    def down(begin: object, err: BaseException):
        """A fake `post` whose begin call answers `begin` and whose every other call raises `err`
        (a finish / touch that stays down through all its retries)."""
        calls: List[tuple] = []

        def post(url: str, key: str, name: str, body: dict) -> object:
            calls.append((name, body))
            if name == BEGIN_RPC:
                return begin
            raise err
        return post, calls

    def flaky(fail_times: int, err: BaseException):
        """A fake `post` whose first `fail_times` non-begin calls raise `err`, then succeed."""
        calls: List[tuple] = []

        def post(url: str, key: str, name: str, body: dict) -> object:
            calls.append((name, body))
            if name == BEGIN_RPC:
                return 5
            if sum(1 for c in calls if c[0] != BEGIN_RPC) <= fail_times:
                raise err
            return None
        return post, calls

    naps: List[float] = []  # every pause the retries ask for; nothing really sleeps in the self-test

    def nap(seconds: float) -> None:
        naps.append(seconds)

    # --- dry run: no run, no HTTP
    post, calls = fake()
    lines, say = collect()
    with tracked_import_run("u", "k", False, post, say) as run_id:
        check("dry run has no run id", run_id is None)
    check("dry run never calls either function", calls == [] and lines == [])

    # --- apply: opens once, closes once, in that order, around the block
    post, calls = fake(123, None)
    lines, say = collect()
    order: List[str] = []
    with tracked_import_run("u", "k", True, post, say, refresh_stats=False) as run_id:
        order.append("block")
        check("apply yields the run id", run_id == 123)
        check("apply opened before the block", [c[0] for c in calls] == [BEGIN_RPC])
    check("apply opens and closes once, closing it as successful (p_ok true)",
          calls == [(BEGIN_RPC, {}), (FINISH_RPC, {"p_run_id": 123, "p_ok": True})])
    check("apply prints the run id once opened and once closed",
          lines == ["import run #123 opened", "import run #123 closed"])

    # --- accept id: sent only when set; the start refusal reads as an operator message
    post, calls = fake(11)
    begin_roster_import_run("u", "k", True, post, collect()[1])
    check("begin without an accept id sends an empty body", calls == [(BEGIN_RPC, {})])
    post, calls = fake(12)
    begin_roster_import_run("u", "k", True, post, collect()[1], accept_run_id=77)
    check("begin with an accept id sends p_accept_run_id", calls == [(BEGIN_RPC, {"p_accept_run_id": 77})])
    post, calls = fake(13, None)
    with tracked_import_run("u", "k", True, post, collect()[1], refresh_stats=False, accept_run_id=78):
        pass
    check("tracked_import_run passes the accept id to begin", calls[0] == (BEGIN_RPC, {"p_accept_run_id": 78}))
    post, calls = fake(13, None)
    with tracked_import_run("u", "k", False, post, collect()[1], accept_run_id=78):
        pass
    check("a dry run ignores the accept id (no HTTP)", calls == [])
    refusal = RpcHttpError(400, '{"code":"EWI01","message":"roster import not started: the previous import run #4242 finished but not ok; '
                                'it must finish ok, or be accepted by its id","hint":"Check that run first"}')
    post, calls = fake(refusal)
    ran = []
    msg = ""
    try:
        with tracked_import_run("u", "k", True, post, collect()[1]):
            ran.append("block")
    except ImportRunError as e:
        msg = str(e)
    check("a start refusal is fatal before the block and never calls finish", ran == [] and [c[0] for c in calls] == [BEGIN_RPC])
    check("a start refusal names the run and the --accept-run flag in plain words",
          "run #4242" in msg and "--accept-run 4242" in msg and "EWI01" not in msg and "HTTP" not in msg)
    check("an error that is not the start refusal keeps the generic text",
          start_refused_message('{"code":"P0001","message":"previous import run #5"}') is None)

    # --- --accept-run against a database that lacks the new start check: refuse, never drop the acceptance
    post, calls = fake(RpcHttpError(404, '{"code":"PGRST202","message":"Could not find the function"}'))
    lines, say = collect()
    ran = []
    msg = ""
    try:
        with tracked_import_run("u", "k", True, post, say, accept_run_id=77):
            ran.append("block")
    except ImportRunError as e:
        msg = str(e)
    check("--accept-run with a missing start function stops before the block, with no warning-and-carry-on",
          ran == [] and "--accept-run 77" in msg and lines == [] and [c[0] for c in calls] == [BEGIN_RPC])

    # --- preview warning: only a dry run over more than one chunk
    check("preview note: a dry run over several chunks gets the line", preview_detail_counts_note(False, 3) == PREVIEW_DETAIL_COUNTS_NOTE)
    check("preview note: a dry run over one chunk gets none", preview_detail_counts_note(False, 1) is None)
    check("preview note: an apply gets none", preview_detail_counts_note(True, 3) is None)

    # --- the function is not deployed yet: one warning, carry on, nothing to close
    for label, err in (("404", RpcHttpError(404, "")),
                       ("PGRST202", RpcHttpError(400, '{"code":"PGRST202","message":"Could not find the function"}')),
                       ("404 PGRST202", RpcHttpError(404, '{"code":"PGRST202"}'))):
        post, calls = fake(err)
        lines, say = collect()
        ran: List[str] = []
        with tracked_import_run("u", "k", True, post, say) as run_id:
            ran.append("block")
        check(f"missing function ({label}) runs the block without a run", ran == ["block"] and run_id is None)
        check(f"missing function ({label}) warns once", lines == [f"WARNING: {MISSING_WARNING}"])
        check(f"missing function ({label}) never calls finish", [c[0] for c in calls] == [BEGIN_RPC])

    # --- any other begin error aborts before the block (so before any chunk)
    for label, err in (("500", RpcHttpError(500, "boom")),
                       ("401", RpcHttpError(401, '{"message":"Invalid API key"}')),
                       ("connection", RpcHttpError(None, "URLError: refused")),
                       ("P0001 in a 400", RpcHttpError(400, '{"code":"P0001"}'))):
        post, calls = fake(err)
        ran = []
        raised = False
        try:
            with tracked_import_run("u", "k", True, post, collect()[1]):
                ran.append("block")
        except ImportRunError:
            raised = True
        check(f"begin {label} error is fatal before the block", raised and ran == [])
        check(f"begin {label} error never calls finish", [c[0] for c in calls] == [BEGIN_RPC])
    for label, odd in (("null", None), ("text", "12"), ("bool", True), ("list", [1])):
        post, _ = fake(odd)
        try:
            begin_roster_import_run("u", "k", True, post, collect()[1])
            check(f"begin returning {label} is fatal", False)
        except ImportRunError:
            pass

    # --- finish runs even when a chunk raises, and the chunk error is the one that surfaces
    post, calls = fake(7, None)
    lines, say = collect()
    surfaced: List[str] = []
    try:
        with tracked_import_run("u", "k", True, post, say):
            raise RuntimeError("chunk 3 failed")
    except RuntimeError as e:
        surfaced.append(str(e))
    check("finish still runs when a chunk raises", [c[0] for c in calls] == [BEGIN_RPC, FINISH_RPC])
    check("the chunk error surfaces", surfaced == ["chunk 3 failed"])
    check("run closed line printed after a chunk error says FAILED", lines[-1].startswith("import run #7 closed as FAILED"))

    # --- R1-B1: the outcome is recorded. A block that raised closes the run with p_ok false, one that finished with true.
    for label, boom in (("a chunk error", RuntimeError("chunk 3 failed")), ("sys.exit", SystemExit("stop")),
                        ("Ctrl-C", KeyboardInterrupt())):
        post, calls = fake(31, None)
        try:
            with tracked_import_run("u", "k", True, post, collect()[1]):
                raise boom
        except BaseException:  # noqa: BLE001 - the test only needs the run closed; the error surfaces
            pass
        check(f"{label} closes the run as failed (p_ok false)",
              calls == [(BEGIN_RPC, {}), (FINISH_RPC, {"p_run_id": 31, "p_ok": False})])
    post, calls = fake(32, None)
    with tracked_import_run("u", "k", True, post, collect()[1], refresh_stats=False):
        pass
    check("a block that ran to the end closes the run as successful (p_ok true)",
          calls[-1] == (FINISH_RPC, {"p_run_id": 32, "p_ok": True}))
    post, calls = fake(None)
    check("finish_roster_import_run(ok=False) posts p_ok false",
          finish_roster_import_run("u", "k", 33, post, collect()[1], ok=False) is True
          and calls == [(FINISH_RPC, {"p_run_id": 33, "p_ok": False})])
    post, calls = down(None, RpcHttpError(500, "gateway"))
    lines, say = collect()
    finish_roster_import_run("u", "k", 34, post, say, ok=False, sleep=nap)
    check("the hand fix of a failed run records the failure too",
          f"select public.{FINISH_RPC}(34, false);" in "\n".join(lines))
    post, calls = down(None, RpcHttpError(500, "gateway"))
    lines, say = collect()
    finish_roster_import_run("u", "k", 35, post, say, ok=True, sleep=nap)
    check("the hand fix of a successful run is the plain call",
          f"select public.{FINISH_RPC}(35);" in "\n".join(lines))

    # --- a finish error is loud, never raised, never masks a chunk error (after its retries, D5)
    del naps[:]
    post, calls = down(9, RpcHttpError(500, "gateway"))
    lines, say = collect()
    with tracked_import_run("u", "k", True, post, say, sleep=nap):
        pass
    text = "\n".join(lines)
    check("finish error is reported loudly", "IMPORT RUN #9 NOT CLOSED" in text and "HTTP 500: gateway" in text)
    check("finish error names the manual fix", f"select public.{FINISH_RPC}(9);" in text)
    check("finish error says an unclosed run is no window boundary and is closed as FAILED by the next import (R2-F3)",
          "not a statistics window boundary yet" in text and "as FAILED" in text)
    check("finish error says the hand fix also works after the next import closed the run as stale (D5)",
          "still works after that" in text and "stale" in text and "reinstated" in text)
    check("finish error is not reported as closed", "import run #9 closed" not in text)
    check("finish is attempted 4 times (1 try + 3 retries) before NOT CLOSED, never begin again",
          [c[0] for c in calls] == [BEGIN_RPC] + [FINISH_RPC] * 4)
    check("finish retries wait 1 s, 3 s, 9 s (no wait after the last try)", naps == [1.0, 3.0, 9.0])
    check("NOT CLOSED is printed once, after the retries", text.count("NOT CLOSED") == 1)
    post, calls = down(None, RpcHttpError(404, "no such run"))
    lines, say = collect()
    ok = finish_roster_import_run("u", "k", 9, post, say, sleep=nap)
    check("a 404 on finish is NOT tolerated (the run exists)", ok is False and "NOT CLOSED" in "\n".join(lines))
    post, calls = down(9, RpcHttpError(500, "gateway"))
    surfaced = []
    try:
        with tracked_import_run("u", "k", True, post, collect()[1], sleep=nap):
            raise RuntimeError("chunk 1 failed")
    except RuntimeError as e:
        surfaced.append(str(e))
    check("a finish error never masks a chunk error", surfaced == ["chunk 1 failed"])

    # --- D5: a finish that fails and then works is retried, closes the run, and prints no NOT CLOSED
    for n_fail in (1, 2, 3):
        del naps[:]
        post, calls = flaky(n_fail, RpcHttpError(502, "bad gateway"))
        lines, say = collect()
        with tracked_import_run("u", "k", True, post, say, sleep=nap, refresh_stats=False):
            pass
        check(f"finish that fails {n_fail}x then works closes the run",
              lines == ["import run #5 opened", "import run #5 closed"])
        check(f"finish that fails {n_fail}x then works made {n_fail + 1} finish calls, every one identical",
              [c for c in calls if c[0] == FINISH_RPC] == [(FINISH_RPC, {"p_run_id": 5, "p_ok": True})] * (n_fail + 1))
        check(f"finish that fails {n_fail}x then works waited {[1.0, 3.0, 9.0][:n_fail]}",
              naps == [1.0, 3.0, 9.0][:n_fail])
    del naps[:]
    post, calls = fake(None)
    finish_roster_import_run("u", "k", 5, post, collect()[1], sleep=nap)
    check("a first-try finish never waits", naps == [] and len(calls) == 1)
    post, calls = down(5, RpcHttpError(None, "URLError: refused"))
    del naps[:]
    lines, say = collect()
    try:
        with tracked_import_run("u", "k", True, post, say, sleep=nap):
            raise RuntimeError("chunk 2 failed")
    except RuntimeError:
        pass
    check("a failed run's finish is retried with p_ok false",
          [c for c in calls if c[0] == FINISH_RPC] == [(FINISH_RPC, {"p_run_id": 5, "p_ok": False})] * 4)

    # --- R3 / F4: touch stamps the run's activity after a committed chunk; it is retried and NEVER fatal
    del naps[:]
    post, calls = fake(None)
    lines, say = collect()
    check("touch posts the run id to the touch function",
          touch_roster_import_run("u", "k", 77, post, say, sleep=nap) is True
          and calls == [(TOUCH_RPC, {"p_run_id": 77})] and lines == [] and naps == [])
    post, calls = fake()
    lines, say = collect()
    check("touch with no run (a dry run, or tracking not deployed) is a silent no-op",
          touch_roster_import_run("u", "k", None, post, say, sleep=nap) is True and calls == [] and lines == [])
    for n_fail in (1, 3):
        del naps[:]
        post, calls = flaky(n_fail, RpcHttpError(502, "bad gateway"))
        lines, say = collect()
        check(f"touch that fails {n_fail}x then works is recorded, with no warning",
              touch_roster_import_run("u", "k", 77, post, say, sleep=nap) is True and lines == []
              and len(calls) == n_fail + 1 and naps == [1.0, 3.0, 9.0][:n_fail])
    del naps[:]
    post, calls = down(None, RpcHttpError(500, "gateway"))
    lines, say = collect()
    raised = False
    try:
        got = touch_roster_import_run("u", "k", 77, post, say, sleep=nap)
    except BaseException:  # noqa: BLE001
        raised = True
        got = None
    check("a touch that stays down is retried 3 times (1 s, 3 s, 9 s), then given up on", (
        calls == [(TOUCH_RPC, {"p_run_id": 77})] * 4) and naps == [1.0, 3.0, 9.0])
    check("a touch that stays down NEVER raises (non-fatal)", not raised and got is False)
    check("a touch that stays down prints exactly one warning line naming the run and the cause",
          len(lines) == 1 and lines[0].startswith("WARNING:") and "#77" in lines[0] and "HTTP 500: gateway" in lines[0]
          and "\n" not in lines[0])
    for label, err in (("a connection failure", RpcHttpError(None, "URLError: refused")),
                       ("a missing function", RpcHttpError(404, "")),
                       ("a bug in the transport", ValueError("boom"))):
        post, calls = down(None, err)
        lines, say = collect()
        try:
            got = touch_roster_import_run("u", "k", 78, post, say, sleep=nap)
        except Exception:  # noqa: BLE001
            got = "raised"
        check(f"touch is not fatal on {label}", got is False and len(lines) == 1)
    # a touch inside the tracked block never changes how the run is closed
    post, calls = down(8, RpcHttpError(500, "gateway"))
    del naps[:]
    lines, say = collect()
    with tracked_import_run("u", "k", True, post, say, sleep=nap) as run_id:
        check("the touch inside the block reports the miss and carries on",
              touch_roster_import_run("u", "k", run_id, post, say, sleep=nap) is False)
    check("a failing touch does not stop the block; the run is still closed (and its finish retried)",
          [c[0] for c in calls].count(FINISH_RPC) == 4 and [c[0] for c in calls].count(TOUCH_RPC) == 4)

    # --- D3: the export day is recorded once, right after begin, before the block (so before any chunk)
    def by_name(handlers: dict):
        """A fake `post`: each RPC name answers handlers[name] (an exception instance is raised, a callable is called)."""
        calls: List[tuple] = []

        def post(url: str, key: str, name: str, body: dict) -> object:
            calls.append((name, body))
            res = handlers.get(name)
            if callable(res):
                res = res(body)
            if isinstance(res, BaseException):
                raise res
            return res
        return post, calls

    post, calls = by_name({BEGIN_RPC: 50})
    lines, say = collect()
    with tracked_import_run("u", "k", True, post, say, export_day="2026-11-05", refresh_stats=False) as run_id:
        check("export day: the setter has already run when the block starts",
              calls == [(BEGIN_RPC, {}), (EXPORT_DAY_RPC, {"p_run_id": 50, "p_export_day": "2026-11-05"})])
    check("export day: begin, the setter ONCE with the day, then finish", calls == [
        (BEGIN_RPC, {}), (EXPORT_DAY_RPC, {"p_run_id": 50, "p_export_day": "2026-11-05"}),
        (FINISH_RPC, {"p_run_id": 50, "p_ok": True})])
    check("export day: recorded line printed", "export day 2026-11-05 recorded for import run #50" in lines)
    post, calls = by_name({BEGIN_RPC: 50})
    with tracked_import_run("u", "k", True, post, collect()[1], refresh_stats=False):
        pass
    check("no export_day: the setter is never called", EXPORT_DAY_RPC not in [c[0] for c in calls])
    post, calls = by_name({})
    lines, say = collect()
    with tracked_import_run("u", "k", False, post, say, export_day="2026-11-05"):
        pass
    check("dry run: no HTTP at all, only the day it would record is named",
          calls == [] and len(lines) == 1 and "2026-11-05" in lines[0] and "would be recorded" in lines[0])
    for label, err in (("404", RpcHttpError(404, "")),
                       ("PGRST202", RpcHttpError(404, '{"code":"PGRST202","message":"Could not find the function"}')),
                       ("PGRST202 in a 400", RpcHttpError(400, '{"code":"PGRST202"}'))):
        post, calls = by_name({BEGIN_RPC: 51, EXPORT_DAY_RPC: err})
        lines, say = collect()
        ran = []
        with tracked_import_run("u", "k", True, post, say, export_day="2026-11-05", refresh_stats=False):
            ran.append("block")
        check(f"setter missing ({label}): the run continues", ran == ["block"] and calls[-1][0] == FINISH_RPC)
        check(f"setter missing ({label}): exactly ONE warning, and it is the loud one",
              [l for l in lines if l.startswith("WARNING")] == [f"WARNING: {EXPORT_DAY_MISSING_WARNING} (export day 2026-11-05)"]
              and "export day NOT recorded — the window ends on the run day (export day 2026-11-05)" in lines[1])
        check(f"setter missing ({label}): the setter is tried once", [c[0] for c in calls].count(EXPORT_DAY_RPC) == 1)
    for label, err in (("22023", RpcHttpError(400, '{"code":"22023","message":"export day is after the run day"}')),
                       ("no_data_found", RpcHttpError(400, '{"code":"P0002","message":"no_data_found"}')),
                       ("P0002 reported as a 404", RpcHttpError(404, '{"code":"P0002","message":"import run 9 not found"}')),
                       ("500", RpcHttpError(500, "boom")),
                       ("connection", RpcHttpError(None, "URLError: refused"))):
        post, calls = by_name({BEGIN_RPC: 52, EXPORT_DAY_RPC: err})
        ran = []
        raised = False
        try:
            with tracked_import_run("u", "k", True, post, collect()[1], sleep=nap, export_day="2026-11-05"):
                ran.append("block")
        except ImportRunError:
            raised = True
        check(f"setter error {label}: FATAL before the block (no chunk can run)", raised and ran == [])
        check(f"setter error {label}: the opened run is closed as FAILED, nothing is refreshed",
              [c[0] for c in calls] == [BEGIN_RPC, EXPORT_DAY_RPC, FINISH_RPC]
              and calls[-1] == (FINISH_RPC, {"p_run_id": 52, "p_ok": False}))
    # R1-B2: Ctrl-C or a transport error that is not an RpcHttpError (socket.timeout on a read) while the setter waits
    # still closes the opened run as FAILED, then the original exception surfaces and the block never runs
    import socket as _socket
    for label, err in (("Ctrl-C", KeyboardInterrupt()), ("socket.timeout", _socket.timeout("timed out")),
                       ("sys.exit", SystemExit(2))):
        post, calls = by_name({BEGIN_RPC: 53, EXPORT_DAY_RPC: err})
        ran = []
        surfaced: object = None
        try:
            with tracked_import_run("u", "k", True, post, collect()[1], sleep=nap, export_day="2026-11-05"):
                ran.append("block")
        except BaseException as e:  # noqa: BLE001 - the point of the test
            surfaced = e
        check(f"setter {label}: the original exception surfaces and no chunk runs", surfaced is err and ran == [])
        check(f"setter {label}: the opened run is closed as FAILED",
              [c[0] for c in calls] == [BEGIN_RPC, EXPORT_DAY_RPC, FINISH_RPC]
              and calls[-1] == (FINISH_RPC, {"p_run_id": 53, "p_ok": False}))
    check("runner_export_day reads the date from the dated file name",
          runner_export_day("reseed_run_chunked_2026_11_05.py") == "2026-11-05"
          and runner_export_day("reseed_import_run.py") is None)

    # --- D5: refresh over the whole horizon, ONE compute call per day
    import datetime as _dt
    imp = _dt.date(2026, 11, 10)
    want = [(imp - _dt.timedelta(days=1) - _dt.timedelta(days=119 - i)) for i in range(120)]
    check("refresh range: 120 days, yesterday - 119 ... yesterday", len(want) == 120 and want[0] == _dt.date(2026, 7, 13)
          and want[-1] == _dt.date(2026, 11, 9) and stats_refresh_days(imp) == want)
    post, calls = by_name({STATS_RPC: None})
    lines, say = collect()
    del naps[:]
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("refresh makes exactly 120 calls, all compute_deployment_stats", len(calls) == 120 and {c[0] for c in calls} == {STATS_RPC})
    check("refresh calls one p_date each, yesterday - 119 ... yesterday in order",
          [c[1] for c in calls] == [{"p_date": d.isoformat()} for d in want])
    check("refresh with no failure prints the summary line and never waits",
          lines == ["stats refreshed 120 days (2026-07-13 … 2026-11-09)"] and len(done) == 120 and failed == [] and naps == [])
    post, calls = by_name({STATS_RPC: lambda b: RpcHttpError(500, "statement timeout") if b["p_date"] == "2026-09-01" else None})
    lines, say = collect()
    del naps[:]
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("one failed day: retried once (2 tries), the other 119 days still run (121 calls)",
          len(calls) == 121 and [c[1]["p_date"] for c in calls].count("2026-09-01") == 2 and len(done) == 119
          and [d.isoformat() for d, _ in failed] == ["2026-09-01"] and naps == [STATS_RETRY_DELAY])
    check("one failed day: the days after it were still run", calls[-1][1] == {"p_date": "2026-11-09"})
    check("one failed day: the loud INCOMPLETE line names it and the cron",
          "\n=== STATS REFRESH INCOMPLETE: 1 of 120 days failed (2026-09-01); the 00:45 PHT job redoes them ===" in lines
          and not any(l.startswith("stats refreshed") for l in lines))
    flip = {"n": 0}

    def once_then_ok(body: dict) -> object:
        flip["n"] += 1
        if flip["n"] == 1:
            raise RpcHttpError(502, "bad gateway")
        return None
    post, calls = by_name({STATS_RPC: once_then_ok})
    lines, say = collect()
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("a day that fails once and works on the retry is refreshed, not reported",
          len(done) == 120 and failed == [] and len(calls) == 121 and lines == ["stats refreshed 120 days (2026-07-13 … 2026-11-09)"])
    post, calls = by_name({STATS_RPC: ValueError("bug in the transport")})
    lines, say = collect()
    try:
        done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
        check("every day failing is reported (120 of 120), never raised", len(failed) == 120 and any(
            "STATS REFRESH INCOMPLETE: 120 of 120 days failed" in l for l in lines))
    except BaseException:  # noqa: BLE001
        check("a refresh that fails every day must not raise", False)
    # circuit breaker: 3 consecutive failed days (each retried once) stop the refresh; a success resets the count
    post, calls = by_name({STATS_RPC: RpcHttpError(500, "down")})
    lines, say = collect()
    del naps[:]
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("breaker: 3 failed days x 2 tries = 6 calls, then it stops calling (not 240)",
          len(calls) == 6 and [c[1]["p_date"] for c in calls] == [d.isoformat() for d in want[:3] for _ in (0, 1)])
    check("breaker: every remaining day counts as failed (120 of 120), none refreshed",
          len(failed) == 120 and done == [] and naps == [STATS_RETRY_DELAY] * 3)
    check("breaker: the INCOMPLETE line names the skipped days as one range, not 117 dates",
          "\n=== STATS REFRESH INCOMPLETE: 120 of 120 days failed (2026-07-13, 2026-07-14, 2026-07-15, "
          "2026-07-16 … 2026-11-09 not tried); the 00:45 PHT job redoes them ===" in lines)
    check("breaker: says it stopped after 3 consecutive failures", "stopped after 3 consecutive failures" in lines)
    bad = {"2026-09-01", "2026-09-02", "2026-09-04", "2026-09-05"}  # never 3 in a row
    post, calls = by_name({STATS_RPC: lambda b: RpcHttpError(500, "x") if b["p_date"] in bad else None})
    lines, say = collect()
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("breaker: a success resets the counter (two + two failures around a good day never trip it)",
          len(done) == 116 and len(failed) == 4 and not any("stopped after" in l for l in lines)
          and calls[-1][1] == {"p_date": "2026-11-09"})
    bad = {"2026-09-01", "2026-09-02", "2026-09-03"}
    post, calls = by_name({STATS_RPC: lambda b: RpcHttpError(500, "x") if b["p_date"] in bad else None})
    lines, say = collect()
    done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
    check("breaker: 3 in a row mid-range stops there; the earlier days stay refreshed",
          len(done) == 50 and len(failed) == 70 and calls[-1][1] == {"p_date": "2026-09-03"}
          and "stopped after 3 consecutive failures" in lines)
    for label, err in (("404", RpcHttpError(404, "")), ("PGRST202", RpcHttpError(400, '{"code":"PGRST202"}'))):
        post, calls = by_name({STATS_RPC: err})
        lines, say = collect()
        done, failed = refresh_stats_after_import("u", "k", imp, post, say, sleep=nap)
        check(f"refresh with a missing function ({label}): ONE call, ONE warning, nothing failed",
              len(calls) == 1 and lines == [f"WARNING: {STATS_MISSING_WARNING}"] and failed == [])
    # through the wrapper: after the close, only for an ok run that closed
    post, calls = by_name({BEGIN_RPC: 60})
    lines, say = collect()
    with tracked_import_run("u", "k", True, post, say, export_day="2026-11-05"):
        pass
    names = [c[0] for c in calls]
    check("wrapper: refresh runs AFTER finish, 120 per-day calls",
          names[:3] == [BEGIN_RPC, EXPORT_DAY_RPC, FINISH_RPC] and names[3:] == [STATS_RPC] * 120)
    check("wrapper: the summary line is printed", any(l.startswith("stats refreshed 120 days (") for l in lines))
    post, calls = by_name({BEGIN_RPC: 61, STATS_RPC: RpcHttpError(500, "x")})
    lines, say = collect()
    del naps[:]
    got_exc = False
    try:
        with tracked_import_run("u", "k", True, post, say, sleep=nap):
            pass
    except BaseException:  # noqa: BLE001
        got_exc = True
    check("wrapper: a failing refresh is never fatal", not got_exc and any("STATS REFRESH INCOMPLETE: 120 of 120" in l for l in lines))
    post, calls = by_name({BEGIN_RPC: 62})
    try:
        with tracked_import_run("u", "k", True, post, collect()[1]):
            raise RuntimeError("chunk 1 failed")
    except RuntimeError:
        pass
    check("wrapper: a run that raised is closed failed and NOT refreshed", STATS_RPC not in [c[0] for c in calls])
    post, calls = by_name({BEGIN_RPC: 63, FINISH_RPC: RpcHttpError(500, "gateway")})
    with tracked_import_run("u", "k", True, post, collect()[1], sleep=nap):
        pass
    check("wrapper: a run that could not be closed is NOT refreshed", STATS_RPC not in [c[0] for c in calls])
    post, calls = by_name({})
    with tracked_import_run("u", "k", False, post, collect()[1]):
        pass
    check("wrapper: a dry run never refreshes", calls == [])
    post, calls = by_name({BEGIN_RPC: RpcHttpError(404, "")})
    with tracked_import_run("u", "k", True, post, collect()[1]):
        pass
    check("wrapper: no run (tracking not deployed) means no refresh", [c[0] for c in calls] == [BEGIN_RPC])

    # --- small guards
    check("finish with no run is a no-op", finish_roster_import_run("u", "k", None, fake()[0], collect()[1]) is True)
    check("function names match the migration",
          (BEGIN_RPC, FINISH_RPC, TOUCH_RPC, EXPORT_DAY_RPC, STATS_RPC) == (
              "begin_roster_import_run", "finish_roster_import_run", "touch_roster_import_run",
              "set_roster_import_export_day", "compute_deployment_stats"))
    check("the refresh covers the cron horizon with the owner's 30 s per-call timeout",
          STATS_HORIZON_DAYS == 120 and STATS_HTTP_TIMEOUT == 30)
    check("retry back-off is 1 s, 3 s, 9 s", RETRY_DELAYS == (1.0, 3.0, 9.0))

    for f in fails:
        print(f"FAIL: {f}")
    print("self-test " + ("FAILED" if fails else "OK"))
    return 1 if fails else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv[1:]:
        sys.exit(self_test())
    sys.exit(__doc__)
