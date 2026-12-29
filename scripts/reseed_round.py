#!/usr/bin/env python3
"""
One command for the OWNER to run a guard-roster reseed round's production writes.

Agents may not run production-writing scripts (CLAUDE.md, Agent pipeline), so every
round the owner pasted three separate commands, and a plain `a && b` chain stopped
early because the name backfill exits 3 whenever it skips a row by design. This
wrapper runs the three steps in order, stops on a real failure, keeps a log of each
step next to the sheet (never in the repo), and ends with one summary.

Before it runs, the agent has already: recomputed the export to .xlsx (named
YYYY-MM-DD-guards-profiling-recomputed.xlsx), edited the fixed parser + runner in place
(scripts/reseed_employees_from_xls.py, scripts/reseed_run_chunked.py: one path every round, so approvals
tracked per file path carry over), dry-run them, and taken the backup `backups.employees_backup_YYYYMMDD`.

    /usr/bin/python3 scripts/reseed_round.py --sheet PATH --backup employees_backup_YYYYMMDD

Steps:
  1. APPLY         reseed_run_chunked.py --sheet PATH --apply   (the only apply path)
  2. CONFIRM       the same runner without --apply: a settled round reads 0 everywhere (phone / civil status read `unknown`
                   when the sheet is split into chunks)
  3. NAME BACKFILL backfill_name_parts_0923.mjs --confirm

Refuses to start when the sheet name has no export date, when --backup does not name that date's
backup (employees_backup_<sheet date YYYYMMDD>), or when the runner no longer records the import
run (see below), or when the sheet's date is not a real day within the last 14 days (today in Manila at most; the database
refuses any other export day, but only after it opened the run). The round's date is the sheet's date; the runner reads the export day from the sheet too.

The runner records the import run: on --apply it opens a run (begin_roster_import_run) before the
first chunk and closes it (finish_roster_import_run) after the stale-leave sweep, printing
`import run #N opened` / `closed`, so the statistics know exactly when the run started and ended.
When editing the runner for the next round, do NOT remove that with-block (the helper is
scripts/reseed_import_run.py); this command refuses a runner without it, and refuses one whose
tracked_import_run(...) call has no `export_day=` (the day the sheet was exported, which the statistics
window of the run ends on; the runner reads it from the sheet's file name), and one
whose chunk call `call_rpc(...)` does not carry `export_day=` and `import_run_id=` (an apply without them is refused by the
RPC: it keeps the contact number / civil status a guard confirmed in ewiapp and saves the old site's values per run). The summary
shows the runner's `protected by guard confirmation: contact N · civil status M · guard-rows G` line as a `protected` row.

After a successful close the runner refreshes the statistics (the 120-day cron horizon, one day per call, never
fatal) and prints `stats refreshed N days (a … b)` or `STATS REFRESH INCOMPLETE: N of M days failed (…)`; the
summary shows it as a `stats refresh` row (✗ when any day failed; the exit code is unchanged, the import stands).

The database refuses to start an import while the previous run is unfinished or did not end ok (the runner then
stops at once with `… so no new import was started`). Check that run (what it already changed); if it is safe to
carry on, run THIS SAME command again adding `--accept-run N` (N = the run's number, named in the summary). It goes
to step 1 (the apply) only; steps 2 and 3 run as usual, so the round still confirms and backfills. The runner first lists the
guards whose confirmed phone / civil status the retry would replace; the summary counts them in an `overwritten` row.

    /usr/bin/python3 scripts/reseed_round.py --sheet PATH --backup employees_backup_YYYYMMDD --accept-run N

    /usr/bin/python3 scripts/reseed_round.py --sheet PATH --backup employees_backup_YYYYMMDD --dry-run

--dry-run runs the pre-flight checks and prints the plan, naming the export day the run would record (and the
--accept-run, when given). It applies, confirms and backfills nothing.
Afterwards the agent writes the round report (read-only) from the logs.

    /usr/bin/python3 scripts/reseed_round.py --self-test
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))
from reseed_sheet_args import add_sheet_args, report_path, require_sheet  # noqa: E402  (--sheet / --report-dir; never in the repo)

ROOT = _HERE.parent
SCRIPTS = ROOT / "scripts"
BACKFILL = SCRIPTS / "backfill_name_parts_0923.mjs"
IMPORT_RUN_HELPER = SCRIPTS / "reseed_import_run.py"
RUNNER = SCRIPTS / "reseed_run_chunked.py"  # fixed name: each round edits it in place

# A step runner: (label, command, log path) -> (exit code, combined output).
RunStep = Callable[[str, "list[str]", Path], "tuple[int, str]"]


def sheet_date(sheet: Path) -> str | None:
    """The real calendar date (YYYY-MM-DD) the sheet's file name starts with, or None (no date, a cut-off one, or one that does not exist)."""
    m = re.match(r"(\d{4}-\d{2}-\d{2})(?!\d)", sheet.name)
    if not m:
        return None
    try:
        date.fromisoformat(m.group(1))
    except ValueError:
        return None
    return m.group(1)


_PHT = timezone(timedelta(hours=8))
LIVE_WINDOW_DAYS = 14  # the database refuses an export day older than this many days before the run day (set_roster_import_export_day)


def live_import_day_problem(export_day: str, today: date | None = None) -> str | None:
    """Why a LIVE import of a sheet exported on export_day (YYYY-MM-DD) would be refused, or None.

    Mirrors set_roster_import_export_day (supabase/migrations/20261111100100_stats_import_windows_loans.sql): it raises when the
    export day is after the run day or more than 14 days before it (the run day is the Manila date of the run's start).
    It does so only AFTER the run has been opened: the run then ends unsuccessfully and blocks the next import until an operator accepts it. Check it before the run
    opens. The database stays the authority; this only stops the wrong sheet earlier. `today` = the run day in Manila.
    """
    day = date.fromisoformat(export_day)
    run_day = today if today is not None else datetime.now(_PHT).date()
    if day > run_day:
        return f"the sheet's export day {export_day} is after today ({run_day}); use the sheet exported for this round"
    if day < run_day - timedelta(days=LIVE_WINDOW_DAYS):
        return (f"the sheet's export day {export_day} is more than {LIVE_WINDOW_DAYS} days before today ({run_day}); "
                "the database would refuse it after opening the import run; use the sheet exported for this round")
    return None


def preflight_errors(sheet: Path, backup: str, runner_exists: bool = True, today: date | None = None) -> list[str]:
    errs: list[str] = []
    if not runner_exists:
        return [f"{RUNNER.name} not found in scripts/"]
    sdate = sheet_date(sheet)
    if sdate is None:
        return [f"sheet name must start with its export date (YYYY-MM-DD-…): {sheet.name}"]
    want = "employees_backup_" + sdate.replace("-", "")
    if backup.removeprefix("backups.") != want:
        errs.append(f"--backup must name this round's backup table ({want}); got {backup!r}")
    problem = live_import_day_problem(sdate, today)  # the round always applies live, so its dry run applies the same window
    if problem:
        errs.append(problem)
    return errs


_TRACKED_RUN_RE = re.compile(r"^[ \t]*with\s+(?:\w+\.)?tracked_import_run\(.*\)\s+as\s+run_id\s*:", re.M)
_TOUCH_CALL_RE = re.compile(r"^[ \t]*(?:\w+\.)?touch_roster_import_run\(", re.M)
_EXPORT_DAY_ARG_RE = re.compile(
    r"^[ \t]*with\s+(?:\w+\.)?tracked_import_run\([^#\n]*\bexport_day\s*=\s*(?!None\b)[^\s,)].*\)\s+as\s+run_id\s*:", re.M)
# the chunk call must carry both the export day and the run id (neither None), in any order, on one line
_CALL_RPC_RE = re.compile(
    r"^[ \t]*(?:\w+\s*=\s*)?(?:\w+\.)?call_rpc\((?=[^#\n]*\bexport_day\s*=\s*(?!None\b)[^\s,)])"
    r"(?=[^#\n]*\bimport_run_id\s*=\s*(?!None\b)[^\s,)])[^#\n]*\)", re.M)
_REFRESH_OVERRIDE_RE = re.compile(r"^[ \t]*with\s+(?:\w+\.)?tracked_import_run\([^#\n]*\brefresh_stats\s*=", re.M)
_IMPORT_RUN_RPCS = ("begin_roster_import_run", "finish_roster_import_run", "touch_roster_import_run")


def runner_tracking_errors(runner_name: str, runner_src: str, helper_src: str) -> list[str]:
    """Refusals when the runner would apply without recording the import run.

    The runner must run its chunks inside `with import_run.tracked_import_run(...) as run_id:` and
    call `touch_roster_import_run(url, key, run_id)` after each committed chunk (Deployment
    Statistics PR 3: the touch is the run's completion evidence), and the helper behind it must
    still call all three database functions. An edit of the runner that drops any of them silently loses the
    exact run start/end the statistics rely on.
    """
    errs: list[str] = []
    if not _TRACKED_RUN_RE.search(runner_src):
        errs.append(f"{runner_name} does not run its chunks inside `with import_run.tracked_import_run(...) as run_id:` "
                    f"— it must record the import run ({' + '.join(_IMPORT_RUN_RPCS)}); restore it from the "
                    "previous round and keep that block")
    elif not _EXPORT_DAY_ARG_RE.search(runner_src):
        errs.append(f"{runner_name} calls tracked_import_run(...) without `export_day=` — it must record the day the "
                    "sheet was exported (the statistics window of the run ends on it); restore it from the previous round and keep "
                    "`export_day=EXPORT_DAY`")
    elif not _CALL_RPC_RE.search(runner_src):
        errs.append(f"{runner_name} has no `call_rpc(..., export_day=EXPORT_DAY, import_run_id=run_id)` call — an apply without the "
                    "export day and the run id is refused by the RPC (it dates the old-site values it saves and keeps what guards "
                    "confirmed); restore it from the previous round and keep both arguments")
    if _REFRESH_OVERRIDE_RE.search(runner_src):
        errs.append(f"{runner_name} passes `refresh_stats=` to tracked_import_run(...) — the statistics refresh after the "
                    "import may not be switched off or changed; remove the argument (the default refreshes)")
    if not _TOUCH_CALL_RE.search(runner_src):
        errs.append(f"{runner_name} never calls import_run.touch_roster_import_run(url, key, run_id) after a "
                    "committed chunk; restore it from the previous round and keep the touch")
    for rpc in _IMPORT_RUN_RPCS:
        if f'"{rpc}"' not in helper_src:
            errs.append(f"{IMPORT_RUN_HELPER.name} is missing or no longer calls {rpc}")
    return errs


_RUN_OPENED = re.compile(r"^import run #(\d+) opened\s*$", re.M)


def import_run_line(text: str, apply_ok: bool = True) -> str:
    """The summary line about the import run, read from the APPLY output. Informational: it never
    changes the exit code (the chunk results stand either way), but a run left open is loud.

    A run the runner could not close names its hand fix with the runner's OWN statement (R2-F2): a
    run that failed must be closed with `, false`, or the owner would record it as a success. Only when
    the runner's line is missing is it derived, from the apply's outcome (apply_ok)."""
    m = _RUN_OPENED.search(text)
    if m:
        n = m.group(1)
        if re.search(rf"^import run #{n} closed\s*$", text, re.M):
            return f"#{n} opened and closed"
        if re.search(rf"^import run #{n} closed as FAILED\b", text, re.M):
            # R1-B1: the runner recorded that the run raised; the statistics ignore it as a window boundary
            return (f"⚠ #{n} closed as FAILED — the statistics ignore it as a boundary; what it already filed is "
                    "counted by the next successful run")
        fix = re.search(rf"^Close it by hand in the SQL editor: (select public\.finish_roster_import_run\({n}(?:, false)?\);)\s*$",
                        text, re.M)
        stmt = fix.group(1) if fix else (f"select public.finish_roster_import_run({n});" if apply_ok else
                                         f"select public.finish_roster_import_run({n}, false);")
        return f"⚠ #{n} was NOT closed — close it by hand in the SQL editor: {stmt}"
    if "import-run tracking not available yet" in text:
        return "– not recorded (tracking is not on the database yet; the statistics infer this run from its movements)"
    return "⚠ no 'import run #N opened' line in the apply log — was the tracking removed from the runner?"


_EXPORT_DAY_RECORDED = re.compile(r"^export day (\S+) recorded for import run #(\d+)\s*$", re.M)
# the runner's loud line ends in "(export day YYYY-MM-DD)" (reseed_import_run.export_day_missing_warning); an older line has no day
_EXPORT_DAY_LOST = re.compile(r"export day NOT recorded[^\n]*\(export day (\d{4}-\d{2}-\d{2})\)")


def export_day_line(text: str) -> str:
    """The summary line about the sheet's export day, read from the APPLY output (R1-F1). Informational: it never
    changes the exit code, but a run whose export day was NOT recorded is loud (⚠): the setter refuses a run that
    finished ok, so the only repair is by hand, and a lagged sheet's window would otherwise end on the run day."""
    opened = _RUN_OPENED.search(text)
    if not opened:
        return "– n/a (no import run opened, so there is no window to record the export day against)"
    n = opened.group(1)
    for m in _EXPORT_DAY_RECORDED.finditer(text):
        if m.group(2) == n:
            return f"✓ {m.group(1)} recorded for import run #{n}"
    if "export day NOT recorded" in text:
        # R2-F1: the usual cause is that migration 20261111100100 is not on the database yet, and that migration also adds
        # roster_import_runs.covered_through, so the statement can only be run once it is applied
        lost = _EXPORT_DAY_LOST.search(text)
        day = lost.group(1) if lost else "<export day, YYYY-MM-DD>"
        return (f"⚠ NOT recorded for import run #{n} — its window ends on the run day, wrong for a sheet exported earlier; "
                f"once migration 20261111100100 is on the database, run in the SQL editor: "
                f"update public.roster_import_runs set covered_through = '{day}' where run_id = {n}; "
                "then recompute the days")
    return (f"⚠ no 'export day … recorded for import run #{n}' line in the apply log — was the export day removed from "
            "the runner? the window of this import may end on the run day")


_PROTECTED = re.compile(r"^\s*protected by guard confirmation: (contact \d+ · civil status \d+ · guard-rows \d+)", re.M)


def protected_line(text: str) -> str:
    """The summary line about what the guard-confirmation protection kept, read from the APPLY output. Informational: it
    never changes the exit code, but a run with no export day (nothing protected) or no protection line is loud (⚠)."""
    if "EXPORT DAY MISSING" in text:
        return "⚠ EXPORT DAY MISSING - nothing was protected: guards' confirmed numbers were overwritten like before"
    m = _PROTECTED.search(text)
    if m:
        return m.group(1)
    return "⚠ no 'protected by guard confirmation' line in the apply log — was the protection block removed from the runner?"


# the count line of the runner's retry list (printed for 0 too), read from the APPLY output
_WOULD_REPLACE = re.compile(r"^\s*(\d+) guard\(s\) with a confirmed phone / civil status this import would replace\s*$", re.M)
_NOT_CHECKED = re.compile(r"^\s*(\d+) guard\(s\) not checked for a replaced phone / civil status", re.M)


_STATS_REFRESHED = re.compile(r"^stats refreshed (\d+) days \((\S+) … (\S+)\)\s*$", re.M)
_STATS_INCOMPLETE = re.compile(r"STATS REFRESH INCOMPLETE: (\d+) of (\d+) days failed \(([^)]*)\)")


def stats_refresh_line(text: str) -> str:
    """The summary line about the post-import statistics refresh, read from the APPLY output. Informational: it
    never changes the exit code (the import stands; the 00:45 PHT job is the backstop), but a day that failed is
    loud (✗)."""
    m = _STATS_INCOMPLETE.search(text)
    if m:
        return (f"✗ {m.group(1)} of {m.group(2)} days failed ({m.group(3)}) — the 00:45 PHT job redoes them; "
                "the import itself stands")
    m = _STATS_REFRESHED.search(text)
    if m:
        return f"✓ refreshed {m.group(1)} days ({m.group(2)} … {m.group(3)})"
    if "stats refresh NOT run" in text:
        return "– not run (compute_deployment_stats is not on the database yet; the 00:45 PHT job recomputes the days)"
    if re.search(r"^import run #\d+ closed\s*$", text, re.M):
        return "⚠ no 'stats refreshed' line in the apply log — was the refresh removed from the runner?"
    return "– not run (no import run closed ok)"


def dry_run_plan(rname: str, rdate: str, sheet: Path, backup: str, accept_run: int | None = None) -> list[str]:
    """What a real run would do, for --dry-run: nothing is applied. Names the export day the run would record."""
    return [
        f"DRY RUN — nothing is applied, confirmed or backfilled. Pre-flight passed for {rname} (backup {backup}).",
        f"  sheet        {sheet.name}",
        f"  export day   {rdate} — set_roster_import_export_day would record it right after the run opens, "
        f"so the statistics window of this import ends on {rdate}",
        "  1/3 APPLY    " + rname + " --apply"
        + (f" --accept-run {accept_run} (carries on after the unfinished run #{accept_run} you checked)"
           if accept_run is not None else "")
        + " (one recorded import run; afterwards the statistics are refreshed over "
        "the last 120 days, one day per call, never fatal)",
        "  2/3 CONFIRM  the same runner without --apply",
        "  3/3 BACKFILL " + BACKFILL.name + " --confirm",
    ]


_ZERO_WHEN_SETTLED_CASCADE = ("prev_code", "inserted")
_IGNORED_CHANGE_ROWS = ("matched",)
# the WOULD CHANGE rows the runner prints as `unknown` in a preview split into chunks: not residue, and not a checked 0 either
_UNKNOWN_DETAIL_ROW = re.compile(r"^\s{2}(?:contact_number|civil_status)\s+unknown\s*$", re.M)
# Every marker a complete dry run prints, in order. A run missing any of them crashed or
# was cut short, and must never read as settled.
_DRY_RUN_MARKERS = ("=== MATCH CASCADE ===", "=== WOULD CHANGE", "=== MOVEMENT ROWS",
                    "=== STALE-LEAVE SWEEP — WOULD CLOSE (dry-run):", "DRY RUN only — no rows modified.")


def post_apply_residue(text: str) -> dict[str, int]:
    """Figures in a post-apply dry run that a settled round reads as 0 (non-zero ones only).

    Raises ValueError when the output is incomplete. A stale-leave sweep that failed
    (the runner reports it as non-fatal and still exits 0) is residue: the leave
    reconciliation was never checked.
    """
    missing = [mk for mk in _DRY_RUN_MARKERS if mk not in text]
    if missing:
        raise ValueError("dry-run output is incomplete, missing: " + "; ".join(missing))
    residue: dict[str, int] = {}
    if "STALE-LEAVE SWEEP FAILED" in text:
        residue["stale_leave_sweep_failed"] = 1
    section = None
    for line in text.splitlines():
        if line.startswith("==="):
            section = line
            m = re.search(r"STALE-LEAVE SWEEP — WOULD CLOSE \(dry-run\): (\d+)", line)
            if m and int(m.group(1)):
                residue["stale_leave_sweep"] = int(m.group(1))
            continue
        m = re.match(r"^\s{2}([a-z_]+)\s+(\d+)\s*$", line)
        if not m or section is None:
            continue
        key, n = m.group(1), int(m.group(2))
        if "MATCH CASCADE" in section and key in _ZERO_WHEN_SETTLED_CASCADE and n:
            residue[key] = n
        elif "WOULD CHANGE" in section and key not in _IGNORED_CHANGE_ROWS and n:
            residue[key] = n
        elif "MOVEMENT ROWS" in section and key == "would_file" and n:
            residue["movements_would_file"] = n
        # Not residue, on purpose: the runner's `returns filed N (no detachment M)` / `returns would file N (no
        # detachment M)` line (PR 3, X3), and skipped_no_detachment. A return to duty is not leftover work, and
        # the line does not match the `name  number` shape above anyway; the self-test pins both lines.
    return residue


_BACKFILL_SUMMARY = re.compile(
    r"^patched (\d+)/(\d+) \| PATCH failures (\d+) \| trigger disagreed with prediction (\d+)\s*$", re.M)


def backfill_problems(code: int, text: str) -> list[str]:
    """Why a `--confirm` name backfill did NOT fully succeed ([] = it did).

    Its exit 3 covers rows skipped by design AND failed / zero-row PATCHes AND trigger
    mismatches, so the exit code alone cannot tell success from failure: read its summary.
    """
    if code not in (0, 3):
        return [f"exit {code}"]
    m = _BACKFILL_SUMMARY.search(text)
    if not m:
        return ["no 'patched N/M | PATCH failures …' summary line (did it crash?)"]
    patched, planned, failed, mismatched = map(int, m.groups())
    probs: list[str] = []
    if failed:
        probs.append(f"{failed} PATCH failure(s)")
    if mismatched:
        probs.append(f"{mismatched} trigger mismatch(es)")
    if patched != planned:
        probs.append(f"patched {patched} of {planned}")
    return probs


def run_logged(label: str, cmd: list[str], log: Path) -> tuple[int, str]:
    """Run cmd from the repo root, streaming output to the terminal and to log."""
    print(f"\n━━━ {label} ━━━\n$ {' '.join(cmd)}\n  log → {log}", flush=True)
    out: list[str] = []
    with log.open("w", encoding="utf-8") as fh:
        proc = subprocess.Popen(cmd, cwd=str(ROOT), stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, bufsize=1)
        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            fh.write(line)
            out.append(line)
        code = proc.wait()
    return code, "".join(out)


_START_REFUSED = re.compile(r"so no new import was started")
_START_REFUSED_RUN = re.compile(r"previous import run #(\d+)")


def _accept_advice(n: str, accept_run: int | None) -> str:
    """How to run the same command again accepting run n. A command that already carries --accept-run M must swap it:
    argparse keeps the LAST value, so appending without removing M is a trap."""
    if accept_run is None:
        return f"run THIS SAME command again adding --accept-run {n}"
    return f"run THIS SAME command again with --accept-run {n} in place of --accept-run {accept_run}"


def apply_not_ok_lines(code: int, apply_text: str, accept_run: int | None = None) -> list[str]:
    """The summary lines for an apply that exited non-zero. Four cases, because the advice differs: the database
    refused to START (nothing opened or changed: carry on only with --accept-run N), a run was opened and then
    the apply stopped (that run did not close ok, so a plain re-run is refused until it is accepted), a run was
    opened and closed ok yet the runner still exited non-zero (a plain re-run is not refused), or nothing was
    opened (per-row upsert, a plain re-run is safe)."""
    if _START_REFUSED.search(apply_text):
        m = _START_REFUSED_RUN.search(apply_text)
        if m:
            n = m.group(1)
            return [f"apply        ✗ refused at the start (exit {code}) — nothing was started or changed, and nothing "
                    f"else was run. Previous import run #{n} is unfinished or did not end ok.",
                    f"             Check run #{n} (what it already changed); if it is safe to carry on, "
                    f"{_accept_advice(n, accept_run)} (it still confirms and backfills). Do NOT roll back."]
        return [f"apply        ✗ refused at the start (exit {code}) — nothing was started or changed, and nothing "
                "else was run. The previous import run is unfinished or did not end ok.",
                "             The apply log does not name it: hand the log to Claude, who reads the newest row of "
                "roster_import_runs (read-only). If that run is safe to carry on from, "
                + _accept_advice("<that run's number>", accept_run) + " (it still confirms and backfills). Do NOT roll back."]
    opened = _RUN_OPENED.search(apply_text)
    if opened:
        n = opened.group(1)
        if re.search(rf"^import run #{n} closed\s*$", apply_text, re.M):
            # the run closed ok (the runner then exited non-zero for another reason): the database does not refuse a plain re-run
            return [f"apply        ✗ exit {code} — nothing else was run. Run #{n} closed ok, so a plain re-run is not "
                    "refused; read the apply log for the real error first. Do NOT roll back. Hand the log to Claude.",
                    "import run   " + import_run_line(apply_text, apply_ok=False)]
        # a chunk raised after the run was opened: say how it ended (R2-F2), the hand fix must not close it as a success
        return [f"apply        ✗ exit {code} — nothing else was run. Do NOT roll back. Hand the log to Claude.",
                "import run   " + import_run_line(apply_text, apply_ok=False),
                f"             A plain re-run will be refused until run #{n} is accepted: check run #{n}, then "
                f"{_accept_advice(n, accept_run)}."]
    return [f"apply        ✗ exit {code} — nothing else was run. Re-running is safe "
            "(per-row upsert); do NOT roll back. Hand the log to Claude."]


def run_round(run: RunStep, runner_cmd: list[str], backfill_cmd: list[str],
              logs: dict[str, Path], accept_run: int | None = None) -> tuple[int, list[str]]:
    """Apply → confirm → backfill. -> (exit code, summary lines). Stops after an apply that did not exit 0.
    accept_run: the previous run the owner checked (--accept-run N); handed to the APPLY step only."""
    apply_cmd = runner_cmd + ["--apply"] + ([] if accept_run is None else ["--accept-run", str(accept_run)])
    code, apply_text = run("1/3 APPLY (live)", apply_cmd, logs["apply"])
    if code != 0:
        return 1, apply_not_ok_lines(code, apply_text, accept_run)
    lines = ["apply        ✓", "import run   " + import_run_line(apply_text),
             "export day   " + export_day_line(apply_text),
             "protected    " + protected_line(apply_text),
             "stats refresh " + stats_refresh_line(apply_text)]
    replaced = _WOULD_REPLACE.search(apply_text)
    if accept_run is not None and replaced:  # a retry: the runner listed these guards before it opened the run
        n = int(replaced.group(1))
        skipped = _NOT_CHECKED.search(apply_text)
        parts = [f"{n} guard(s) predicted, before the run opened, to lose a confirmed phone / civil status"] if n else []
        if skipped:
            parts.append(f"{skipped.group(1)} guard(s) not checked")
        lines.append("overwritten  " + ("; ".join(parts) + ": listed in the apply log; compare the current value with the backup before restoring" if parts
                                        else "none predicted before the run opened"))

    code, text = run("2/3 CONFIRM (dry run)", runner_cmd, logs["confirm"])
    try:
        residue = post_apply_residue(text) if code == 0 else {"dry_run_exit": code}
    except ValueError as e:
        residue = {"unreadable_output": 1}
        lines.append(f"  ! {e}")
    if residue:
        lines.append("confirm      ✗ NOT SETTLED — the re-run still finds: "
                     + ", ".join(f"{k}={v}" for k, v in residue.items()))
    elif _UNKNOWN_DETAIL_ROW.search(text):
        lines.append("confirm      ✓ settled (0 on every field it can check; phone / civil status: unknown in a split preview)")
    else:
        lines.append("confirm      ✓ settled (0 on every field)")

    code_bf, text_bf = run("3/3 NAME BACKFILL", backfill_cmd, logs["backfill"])
    probs = backfill_problems(code_bf, text_bf)
    lines.append("backfill     " + ("✗ " + "; ".join(probs) if probs else
                                    "✓" + (" (some rows skipped by design)" if code_bf == 3 else "")))
    return (0 if not residue and not probs else 1), lines


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0].strip())
    add_sheet_args(ap)
    ap.add_argument("--backup", metavar="TABLE",
                    help="the pre-apply backup taken for this round: employees_backup_YYYYMMDD")
    ap.add_argument("--dry-run", action="store_true",
                    help="run the pre-flight checks and print the plan (naming the export day it would record); "
                         "applies nothing")
    ap.add_argument("--accept-run", type=int, metavar="N",
                    help="carry on after previous import run N (unfinished or not ok) that you have checked: the "
                         "database refuses to start otherwise. Goes to the apply step only")
    ap.add_argument("--self-test", action="store_true", help="run the built-in checks and exit")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    if not args.backup:
        ap.error("--backup is required: take backups.employees_backup_YYYYMMDD before applying")
    if args.accept_run is not None and args.accept_run < 1:
        ap.error("--accept-run must be a run number (a positive integer)")

    sheet = require_sheet(args.sheet)
    errs = preflight_errors(sheet, args.backup, RUNNER.exists())
    if RUNNER.exists():
        errs += runner_tracking_errors(
            RUNNER.name, RUNNER.read_text(encoding="utf-8"),
            IMPORT_RUN_HELPER.read_text(encoding="utf-8") if IMPORT_RUN_HELPER.exists() else "")
    if errs:
        for e in errs:
            print(f"REFUSED: {e}", file=sys.stderr)
        return 2
    rname = RUNNER.name
    rdate = sheet_date(sheet)
    assert rdate is not None
    if args.dry_run:
        for line in dry_run_plan(rname, rdate, sheet, args.backup, args.accept_run):
            print(line)
        return 0
    # Every log goes through the shared check (outside the repo, never through a symlink)
    # BEFORE anything is applied.
    logs = {step: report_path(args.report_dir, sheet, f"{rdate}-{suffix}.log")
            for step, suffix in (("apply", "apply"), ("confirm", "dryrun-post"),
                                 ("backfill", "backfill"))}
    runner_cmd = [sys.executable, "-u", str(SCRIPTS / rname), "--sheet", str(sheet)]
    if args.report_dir:  # the runner saves the held-back rows where the round's report goes (#503)
        runner_cmd += ["--report-dir", str(logs["apply"].parent)]
    code, lines = run_round(run_logged, runner_cmd, ["node", str(BACKFILL), "--confirm"], logs,
                            args.accept_run)

    print(f"\n━━━ SUMMARY ({rname}, backup {args.backup}) ━━━")
    for line in lines:
        print("  " + line)
    print(f"  logs         {logs['apply'].parent}")
    if code == 0:
        print("  next         tell Claude it ran — it writes the round report from these logs")
    return code


SETTLED = """\
=== MATCH CASCADE ===
  direct     11142
  prev_code  0
  name       94
  inserted   0
  guard_code rewrites suppressed (invariant #16): 1

=== WOULD CHANGE (sheet differs from DB, matched rows) ===
  matched                  11236
  status                   0
  net_worth                0

=== MOVEMENT ROWS (WOULD FILE (dry-run)) ===
  would_file               0
  skipped_no_detachment    1
  would_awol_date          0
  returns would file 0 (no detachment 0)

=== STALE-LEAVE SWEEP — WOULD CLOSE (dry-run): 0 ===

DRY RUN only — no rows modified.
"""

BACKFILL_OK = "pre-flight: …\npatched 23/23 | PATCH failures 0 | trigger disagreed with prediction 0\nskipped 2\n"


def self_test() -> int:
    fails: list[str] = []

    def check(name: str, cond: bool) -> None:
        if not cond:
            fails.append(name)

    def raises(text: str) -> bool:
        try:
            post_apply_residue(text)
        except ValueError:
            return True
        return False

    # --- reading the confirming dry run
    check("settled run has no residue", post_apply_residue(SETTLED) == {})
    unsettled = (SETTLED.replace("  inserted   0", "  inserted   2")
                 .replace("  status                   0", "  status                   3")
                 .replace("  would_file               0", "  would_file               5")
                 .replace("WOULD CLOSE (dry-run): 0", "WOULD CLOSE (dry-run): 1"))
    check("unsettled run reports every residue", post_apply_residue(unsettled) == {
        "inserted": 2, "status": 3, "movements_would_file": 5, "stale_leave_sweep": 1})
    check("skipped_no_detachment is not residue",
          "skipped_no_detachment" not in post_apply_residue(unsettled))
    # PR 3 (X3): the runner prints the returns the import files; a return is not leftover work.
    returns_dry = SETTLED.replace("  returns would file 0 (no detachment 0)", "  returns would file 7 (no detachment 2)")
    returns_apply = SETTLED.replace("  returns would file 0 (no detachment 0)", "  returns filed 7 (no detachment 2)")
    check("the dry-run returns line is in the sample", "  returns would file 7 (no detachment 2)" in returns_dry)
    check("'returns would file N (no detachment M)' is not residue (dry run)",
          post_apply_residue(returns_dry) == {})
    check("'returns filed N (no detachment M)' is not residue (apply)",
          post_apply_residue(returns_apply) == {})
    check("'no detachment M' alone is not residue either",
          post_apply_residue(SETTLED.replace("(no detachment 0)", "(no detachment 5)")) == {})
    check("returns lines do not hide real residue next to them", post_apply_residue(
        unsettled.replace("  returns would file 0 (no detachment 0)", "  returns would file 7 (no detachment 2)")) == {
        "inserted": 2, "status": 3, "movements_would_file": 5, "stale_leave_sweep": 1})
    check("the awol-dated counter is not residue", post_apply_residue(
        SETTLED.replace("  would_awol_date          0", "  would_awol_date          4")) == {})
    check("crash output raises", raises("Traceback (most recent call last):\n  boom\n"))
    check("run cut off after WOULD CHANGE raises", raises(SETTLED.split("=== MOVEMENT ROWS")[0]))
    check("run missing its completion line raises",
          raises(SETTLED.replace("DRY RUN only — no rows modified.", "")))
    sweep_failed = SETTLED.replace(
        "=== STALE-LEAVE SWEEP — WOULD CLOSE (dry-run): 0 ===",
        "=== STALE-LEAVE SWEEP FAILED (non-fatal): TimeoutError: timed out ===\n"
        "=== STALE-LEAVE SWEEP — WOULD CLOSE (dry-run): 0 ===")
    check("failed sweep is residue", post_apply_residue(sweep_failed) == {"stale_leave_sweep_failed": 1})
    # The runner's real failure shape: the FAILED line REPLACES the WOULD CLOSE line.
    check("real failed-sweep output is never settled", raises(SETTLED.replace(
        "=== STALE-LEAVE SWEEP — WOULD CLOSE (dry-run): 0 ===",
        "=== STALE-LEAVE SWEEP FAILED (non-fatal): HTTP 504: gateway ===")))

    # --- reading the backfill
    check("clean backfill passes", backfill_problems(0, BACKFILL_OK) == [])
    check("skip-only exit 3 passes", backfill_problems(3, BACKFILL_OK) == [])
    check("PATCH failure under exit 3 fails", backfill_problems(3, BACKFILL_OK.replace(
        "23/23 | PATCH failures 0", "22/23 | PATCH failures 1")) == ["1 PATCH failure(s)", "patched 22 of 23"])
    check("trigger mismatch fails", backfill_problems(3, BACKFILL_OK.replace(
        "prediction 0", "prediction 1")) == ["1 trigger mismatch(es)"])
    check("crashed backfill fails", backfill_problems(1, BACKFILL_OK) == ["exit 1"])
    check("missing summary fails", len(backfill_problems(3, "pre-flight: …\n")) == 1)

    # --- the run order, with fake steps
    logs = {k: Path(f"/tmp/{k}.log") for k in ("apply", "confirm", "backfill")}

    def fake(results: list[tuple[int, str]]):
        calls: list[str] = []
        cmds: list[list[str]] = []

        def run(label: str, cmd: list[str], log: Path) -> tuple[int, str]:
            cmds.append(cmd)
            calls.append(label.split()[0] + (" --apply" if "--apply" in cmd else ""))
            i = len(calls) - 1
            return results[i] if i < len(results) else (0, "")  # an unexpected extra step
        run.cmds = cmds  # type: ignore[attr-defined]
        return run, calls

    run, calls = fake([(1, "boom")])
    code, _ = run_round(run, ["runner"], ["backfill"], logs)
    check("failed apply stops everything", code == 1 and calls == ["1/3 --apply"])
    run, calls = fake([(0, ""), (0, SETTLED), (3, BACKFILL_OK)])
    code, _ = run_round(run, ["runner"], ["backfill"], logs)
    check("happy path runs 3 steps, exit 0", code == 0 and calls == ["1/3 --apply", "2/3", "3/3"])
    run, _ = fake([(0, ""), (0, sweep_failed), (0, BACKFILL_OK)])
    check("failed sweep → exit 1", run_round(run, ["runner"], ["backfill"], logs)[0] == 1)
    run, _ = fake([(0, ""), (0, SETTLED), (3, BACKFILL_OK.replace("PATCH failures 0", "PATCH failures 1"))])
    check("backfill failure → exit 1", run_round(run, ["runner"], ["backfill"], logs)[0] == 1)

    # a split preview prints `unknown` for phone / civil status: not residue, and the summary may not claim a checked 0 for them
    for field in ("contact_number", "civil_status"):
        split = SETTLED.replace("  net_worth                0\n", f"  net_worth                0\n  {field:24} unknown\n")
        run, _ = fake([(0, ""), (0, split), (3, BACKFILL_OK)])
        code, summary = run_round(run, ["runner"], ["backfill"], logs)
        check(f"an unknown {field} row settles without claiming 0 on every field", code == 0
              and "confirm      ✓ settled (0 on every field it can check; phone / civil status: unknown in a split preview)" in summary
              and "confirm      ✓ settled (0 on every field)" not in summary)
    run, _ = fake([(0, ""), (0, SETTLED), (3, BACKFILL_OK)])
    check("a preview with numbers keeps the plain settled line",
          "confirm      ✓ settled (0 on every field)" in run_round(run, ["runner"], ["backfill"], logs)[1])

    # --- the overwritten row (a retry): read from the apply log's count line, only with --accept-run; the exit code is unchanged
    for n, want in ((2, "overwritten  2 guard(s) predicted, before the run opened, to lose a confirmed phone / civil status: listed in the apply log; "
                        "compare the current value with the backup before restoring"),
                    (0, "overwritten  none predicted before the run opened")):
        counted = f"  {n} guard(s) with a confirmed phone / civil status this import would replace\n"
        run, _ = fake([(0, counted), (0, SETTLED), (3, BACKFILL_OK)])
        code, summary = run_round(run, ["runner"], ["backfill"], logs, accept_run=7)
        check(f"a retry that would replace {n} confirmed value(s) says so in the summary", code == 0 and want in summary)
        run, _ = fake([(0, counted), (0, SETTLED), (3, BACKFILL_OK)])
        check(f"no overwritten row without --accept-run ({n})", not any(
            l.startswith("overwritten") for l in run_round(run, ["runner"], ["backfill"], logs)[1]))
    skipped = ("  0 guard(s) with a confirmed phone / civil status this import would replace\n"
               "  1 guard(s) not checked for a replaced phone / civil status: a later part of the sheet\n")
    run, _ = fake([(0, skipped), (0, SETTLED), (3, BACKFILL_OK)])
    row = [l for l in run_round(run, ["runner"], ["backfill"], logs, accept_run=7)[1] if l.startswith("overwritten")]
    check("a guard the retry list could not check is counted, never summarised as none",
          len(row) == 1 and "1 guard(s) not checked" in row[0] and "none" not in row[0])
    run, _ = fake([(0, ""), (0, SETTLED), (3, BACKFILL_OK)])
    check("no count line in the apply log, no overwritten row", not any(
        l.startswith("overwritten") for l in run_round(run, ["runner"], ["backfill"], logs, accept_run=7)[1]))

    # --- pre-flight refusals
    today = date(2026, 10, 21)  # the pinned run day: the live window is checked against it
    ok = Path("/tmp/x/2026-10-14-guards-profiling-recomputed.xlsx")
    check("matching sheet + backup passes", preflight_errors(ok, "employees_backup_20261014", today=today) == [])
    check("schema-qualified backup passes", preflight_errors(ok, "backups.employees_backup_20261014", today=today) == [])
    check("backup must match the sheet's date", len(preflight_errors(ok, "employees_backup_20261006", today=today)) == 1)
    check("a later sheet needs its own backup (no runner date to hide behind)",
          preflight_errors(Path("/tmp/x/2026-10-21-guards-profiling-recomputed.xlsx"), "employees_backup_20261021", today=today) == []
          and len(preflight_errors(Path("/tmp/x/2026-10-21-guards-profiling-recomputed.xlsx"), "employees_backup_20261014", today=today)) == 1)
    undated = preflight_errors(Path("/tmp/x/guards-profiling-20261014.xlsx"), "employees_backup_20261014", today=today)
    check("a sheet without a date is refused", len(undated) == 1 and "export date" in undated[0])
    check("a missing fixed runner is refused", preflight_errors(ok, "employees_backup_20261014", runner_exists=False, today=today)
          == ["reseed_run_chunked.py not found in scripts/"])
    stale = preflight_errors(Path("/tmp/x/2026-10-06-guards-profiling-recomputed.xlsx"), "employees_backup_20261006", today=today)
    check("a sheet older than 14 days is refused (the database would refuse it after opening a run)",
          len(stale) == 1 and "more than 14 days" in stale[0])
    check("a sheet exactly 14 days old passes",
          preflight_errors(Path("/tmp/x/2026-10-07-guards-profiling-recomputed.xlsx"), "employees_backup_20261007", today=today) == [])
    future = preflight_errors(Path("/tmp/x/2026-10-22-guards-profiling-recomputed.xlsx"), "employees_backup_20261022", today=today)
    check("a future-dated sheet is refused", len(future) == 1 and "after today" in future[0])
    impossible = preflight_errors(Path("/tmp/x/2026-02-31-guards-profiling-recomputed.xlsx"), "employees_backup_20260231", today=today)
    check("an impossible calendar date is refused as undated", len(impossible) == 1 and "export date" in impossible[0])
    check("a cut-off date token is not a date",
          sheet_date(Path("2026-10-1-guards.xlsx")) is None and sheet_date(Path("2026-10-155-guards.xlsx")) is None
          and sheet_date(Path("2026-10-15-guards.xlsx")) == "2026-10-15")

    # --- the import run must be recorded by the runner (editing the runner cannot drop it)
    good_runner = ("def main():\n    with import_run.tracked_import_run(url, key, args.apply, export_day=EXPORT_DAY) as run_id:\n"
                   "        res = r.call_rpc(url, key, batch, args.apply, export_day=EXPORT_DAY, import_run_id=run_id)\n"
                   "        run_chunks()\n        import_run.touch_roster_import_run(url, key, run_id)\n")
    good_helper = ('BEGIN_RPC = "begin_roster_import_run"\nFINISH_RPC = "finish_roster_import_run"\n'
                   'TOUCH_RPC = "touch_roster_import_run"\n')
    rn = "reseed_run_chunked_2026_11_11.py"
    check("tracked runner passes", runner_tracking_errors(rn, good_runner, good_helper) == [])
    check("module-qualified or bare wrapper both pass", runner_tracking_errors(
        rn, good_runner.replace("import_run.", ""), good_helper) == [])
    check("runner without the wrapper is refused", len(runner_tracking_errors(
        rn, "def main():\n    import_run.touch_roster_import_run(url, key, run_id)\n", good_helper)) == 1)
    check("a wrapper that does not bind the run id is refused", len(runner_tracking_errors(
        rn, good_runner.replace(" as run_id", ""), good_helper)) == 1)
    check("a runner that never touches the run is refused", runner_tracking_errors(
        rn, good_runner.replace("        import_run.touch_roster_import_run(url, key, run_id)\n", ""), good_helper) ==
        [f"{rn} never calls import_run.touch_roster_import_run(url, key, run_id) after a committed chunk; "
         "restore it from the previous round and keep the touch"])
    check("a commented-out touch does not count", len(runner_tracking_errors(
        rn, good_runner.replace("        import_run.touch", "        # import_run.touch"), good_helper)) == 1)
    check("helper missing touch is refused", runner_tracking_errors(
        rn, good_runner, good_helper.replace("touch_roster_import_run", "x")) ==
        ["reseed_import_run.py is missing or no longer calls touch_roster_import_run"])
    check("a runner whose tracked_import_run has no export_day= is refused", runner_tracking_errors(
        rn, good_runner.replace(", export_day=EXPORT_DAY", ""), good_helper) == [
        f"{rn} calls tracked_import_run(...) without `export_day=` — it must record the day the sheet was exported "
        "(the statistics window of the run ends on it); restore it from the previous round and keep "
        "`export_day=EXPORT_DAY`"])
    check("export_day=None is refused too", len(runner_tracking_errors(
        rn, good_runner.replace("export_day=EXPORT_DAY", "export_day=None"), good_helper)) == 1)
    check("a commented-out export_day does not count", len(runner_tracking_errors(
        rn, good_runner.replace(", export_day=EXPORT_DAY", "  # export_day=EXPORT_DAY"), good_helper)) == 1)
    check("any export_day expression passes", runner_tracking_errors(
        rn, good_runner.replace("EXPORT_DAY", "run_day_of(path)"), good_helper) == [])
    refused = runner_tracking_errors(rn, good_runner.replace("export_day=EXPORT_DAY", "export_day=EXPORT_DAY, refresh_stats=False"), good_helper)
    check("a runner that passes refresh_stats=False is refused", len(refused) == 1 and "refresh_stats" in refused[0])
    check("a runner that passes any refresh_stats= (even True) is refused", len(runner_tracking_errors(
        rn, good_runner.replace("export_day=EXPORT_DAY", "refresh_stats=True, export_day=EXPORT_DAY"), good_helper)) == 1)
    check("a commented-out refresh_stats does not count", runner_tracking_errors(
        rn, good_runner + "    # tracked_import_run(refresh_stats=False)\n", good_helper) == [])
    # the chunk call must carry the export day and the run id (the RPC refuses an apply without them)
    call_refused = runner_tracking_errors(rn, good_runner.replace(", export_day=EXPORT_DAY, import_run_id=run_id)", ")"), good_helper)
    check("a runner whose call_rpc carries neither argument is refused", len(call_refused) == 1 and "call_rpc" in call_refused[0])
    check("a runner whose call_rpc lacks import_run_id= is refused", len(runner_tracking_errors(
        rn, good_runner.replace(", import_run_id=run_id", ""), good_helper)) == 1)
    check("a runner whose call_rpc lacks export_day= is refused", len(runner_tracking_errors(
        rn, good_runner.replace("export_day=EXPORT_DAY, import_run_id", "import_run_id"), good_helper)) == 1)
    check("import_run_id=None is refused", len(runner_tracking_errors(
        rn, good_runner.replace("import_run_id=run_id", "import_run_id=None"), good_helper)) == 1)
    check("a commented-out call_rpc does not count", len(runner_tracking_errors(
        rn, good_runner.replace("        res = r.call_rpc", "        # res = r.call_rpc"), good_helper)) == 1)
    check("the arguments in the other order pass", runner_tracking_errors(
        rn, good_runner.replace("export_day=EXPORT_DAY, import_run_id=run_id", "import_run_id=run_id, export_day=EXPORT_DAY"), good_helper) == [])
    check("a real older dated runner and helper pass", runner_tracking_errors(
        "reseed_run_chunked_2026_11_13.py",
        (Path(__file__).resolve().parent / "reseed_run_chunked_2026_11_13.py").read_text(),
        IMPORT_RUN_HELPER.read_text()) == [])
    check("the real fixed runner and helper pass", runner_tracking_errors(
        RUNNER.name, RUNNER.read_text(encoding="utf-8"), IMPORT_RUN_HELPER.read_text(encoding="utf-8")) == [])
    check("a commented-out or documented wrapper does not count", len(runner_tracking_errors(
        rn, '"""uses with import_run.tracked_import_run(...) as run_id:"""\n'
            "# with import_run.tracked_import_run(url) as run_id:\n"
            "def main():\n    run_chunks()\n    import_run.touch_roster_import_run(url, key, run_id)\n", good_helper)) == 1)
    check("refusal names the runner and all three functions", all(w in runner_tracking_errors(
        rn, "x = 1\n", good_helper)[0] for w in (rn, "begin_roster_import_run", "finish_roster_import_run",
                                                  "touch_roster_import_run")))
    check("helper missing begin is refused", runner_tracking_errors(
        rn, good_runner, good_helper.replace("begin_roster_import_run", "x")) ==
        ["reseed_import_run.py is missing or no longer calls begin_roster_import_run"])
    check("helper missing finish is refused", len(runner_tracking_errors(
        rn, good_runner, good_helper.replace("finish_roster_import_run", "x"))) == 1)
    check("absent helper is refused three times", len(runner_tracking_errors(rn, good_runner, "")) == 3)
    check("every problem is listed together", len(runner_tracking_errors(rn, "x = 1\n", "")) == 5)

    # --- the import-run summary line (informational: it never changes the exit code)
    check("opened + closed reads clean",
          import_run_line("a\nimport run #12 opened\nb\nimport run #12 closed\n") == "#12 opened and closed")
    check("an unclosed run is loud and names the fix", "NOT closed" in import_run_line("import run #12 opened\n")
          and "finish_roster_import_run(12)" in import_run_line("import run #12 opened\n"))
    check("a run closed as FAILED is reported as failed, not as unclosed",
          import_run_line("import run #12 opened\nimport run #12 closed as FAILED (the statistics ignore it)\n").startswith("⚠ #12 closed as FAILED")
          and "NOT closed" not in import_run_line("import run #12 opened\nimport run #12 closed as FAILED (x)\n"))
    check("another run's close does not count", "NOT closed" in import_run_line(
        "import run #12 opened\nimport run #13 closed\n"))
    check("tracking not deployed yet is a plain note", import_run_line(
        "WARNING: import-run tracking not available yet — the statistics will infer this run from its movements\n"
    ).startswith("– not recorded"))
    check("no import-run line at all is flagged", import_run_line("").startswith("⚠ no 'import run #N opened'"))
    # R2-F2: the hand fix echoes the runner's own line, so a FAILED run is never closed as a success
    runner_fix_ok = ("import run #12 opened\n\n=== IMPORT RUN #12 NOT CLOSED (non-fatal; the chunk results above stand): HTTP 500: x ===\n"
                     "Close it by hand in the SQL editor: select public.finish_roster_import_run(12);\n")
    runner_fix_failed = runner_fix_ok.replace("(12);", "(12, false);")
    check("a failed run's hand fix keeps the runner's ', false'",
          "select public.finish_roster_import_run(12, false);" in import_run_line(runner_fix_failed)
          and "finish_roster_import_run(12);" not in import_run_line(runner_fix_failed))
    check("a successful run's hand fix stays the plain call",
          "select public.finish_roster_import_run(12);" in import_run_line(runner_fix_ok)
          and "false" not in import_run_line(runner_fix_ok))
    check("another run's hand-fix line is not borrowed", "finish_roster_import_run(12);" in import_run_line(
        "import run #12 opened\nClose it by hand in the SQL editor: select public.finish_roster_import_run(13, false);\n"))
    check("no hand-fix line after a failed apply: the fallback records the failure too",
          "finish_roster_import_run(12, false);" in import_run_line("import run #12 opened\n", apply_ok=False))
    run, _ = fake([(1, runner_fix_failed)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("a failed apply still shows the import run, with the runner's hand fix",
          code == 1 and any(l.startswith("import run   ") and "finish_roster_import_run(12, false);" in l for l in summary))
    run, _ = fake([(1, "ABORTED before any chunk was applied — nothing was written: begin failed\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("a failed apply that never opened a run adds no import-run line",
          code == 1 and not any(l.startswith("import run") for l in summary))
    run, _ = fake([(0, "import run #5 opened\nimport run #5 closed\n"), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary cites the run id and the exit code is unchanged",
          code == 0 and "import run   #5 opened and closed" in summary)
    run, _ = fake([(0, "import run #5 opened\n"), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("an unclosed run shows in the summary without failing the round",
          code == 0 and any(l.startswith("import run   ⚠ #5 was NOT closed") for l in summary))

    # --- stats refresh row in the summary (D5)
    refreshed = "stats refreshed 120 days (2026-07-13 … 2026-11-09)\n"
    incomplete = ("\n=== STATS REFRESH INCOMPLETE: 2 of 120 days failed (2026-09-01, 2026-09-02); "
                  "the 00:45 PHT job redoes them ===\nfirst failure: 2026-09-01: HTTP 500: x\n")
    opened_closed = "import run #5 opened\nimport run #5 closed\n"
    check("stats refresh line: refreshed", stats_refresh_line(opened_closed + refreshed) ==
          "✓ refreshed 120 days (2026-07-13 … 2026-11-09)")
    check("stats refresh line: failed days are ✗ and named", stats_refresh_line(opened_closed + incomplete).startswith(
        "✗ 2 of 120 days failed (2026-09-01, 2026-09-02)") and "00:45 PHT" in stats_refresh_line(opened_closed + incomplete))
    check("stats refresh line: missing function is a plain note", stats_refresh_line(
        opened_closed + "WARNING: stats refresh NOT run — compute_deployment_stats is not available; the 00:45 PHT job "
        "recomputes the days\n").startswith("– not run"))
    check("stats refresh line: a closed run with no line is flagged", stats_refresh_line(opened_closed).startswith("⚠ no 'stats refreshed'"))
    check("stats refresh line: no closed run, no refresh expected", stats_refresh_line("import run #5 opened\n").startswith("– not run"))
    run, _ = fake([(0, opened_closed + refreshed), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary has a stats refresh row (✓)", code == 0 and "stats refresh ✓ refreshed 120 days (2026-07-13 … 2026-11-09)" in summary)
    run, _ = fake([(0, opened_closed + incomplete), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary has a stats refresh row (✗ when a day failed) and the exit code is unchanged",
          code == 0 and any(l.startswith("stats refresh ✗ 2 of 120 days failed") for l in summary))
    run, _ = fake([(1, "import run #5 opened\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("a failed apply has no stats refresh row", code == 1 and not any(l.startswith("stats refresh") for l in summary))

    # --- export day row in the summary (R1-F1)
    recorded = "export day 2026-11-05 recorded for import run #5\n"
    check("export day line: recorded is ✓ and names the day and the run",
          export_day_line("import run #5 opened\n" + recorded) == "✓ 2026-11-05 recorded for import run #5")
    lost = "WARNING: export day NOT recorded — the window ends on the run day (export day 2026-11-05)\n"
    lost_row = export_day_line("import run #5 opened\n" + lost)
    check("export day line: NOT recorded is ⚠ and names the hand fix", lost_row.startswith("⚠ NOT recorded"))
    check("export day line: NOT recorded carries the day into the exact statement",
          "update public.roster_import_runs set covered_through = '2026-11-05' where run_id = 5;" in lost_row)
    check("export day line: NOT recorded names the migration precondition and the recompute step",
          "once migration 20261111100100 is on the database" in lost_row and lost_row.endswith("then recompute the days"))
    old_row = export_day_line("import run #5 opened\nWARNING: export day NOT recorded — the window ends on the run day\n")
    check("export day line: an old-format warning (no day) does not crash and prints a placeholder statement",
          old_row.startswith("⚠ NOT recorded") and "once migration 20261111100100 is on the database" in old_row
          and "set covered_through = '<export day, YYYY-MM-DD>' where run_id = 5;" in old_row)
    check("export day line: a run opened with neither line is flagged",
          export_day_line("import run #5 opened\n").startswith("⚠ no 'export day … recorded for import run #5' line"))
    check("export day line: another run's recorded line does not count",
          export_day_line("import run #5 opened\nexport day 2026-11-05 recorded for import run #4\n").startswith("⚠ no 'export day"))
    check("export day line: no run opened, nothing to record",
          export_day_line("WARNING: import-run tracking not available yet\n").startswith("– n/a"))
    run, _ = fake([(0, opened_closed + recorded + refreshed), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary has an export day row (✓)", code == 0 and "export day   ✓ 2026-11-05 recorded for import run #5" in summary)
    run, _ = fake([(0, opened_closed + lost + refreshed), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary has an export day row (⚠ when not recorded) and the exit code is unchanged",
          code == 0 and any(l.startswith("export day   ⚠ NOT recorded") for l in summary))
    run, _ = fake([(0, opened_closed + refreshed), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary flags an opened run with no export day line",
          code == 0 and any(l.startswith("export day   ⚠ no 'export day") for l in summary))

    # --- the protected row in the summary
    prot_ok = "  protected by guard confirmation: contact 3 · civil status 1 · guard-rows 4 (a guard repeated across chunks counts once per chunk)\n"
    check("protected line: read from the runner's line", protected_line(prot_ok) == "contact 3 · civil status 1 · guard-rows 4")
    check("protected line: a missing export day is loud", protected_line("!!! EXPORT DAY MISSING - nothing protected\n" + prot_ok).startswith("⚠ EXPORT DAY MISSING"))
    check("protected line: no line at all is loud", protected_line("nothing\n").startswith("⚠ no 'protected by guard confirmation' line"))
    run, _ = fake([(0, opened_closed + recorded + refreshed + prot_ok), (0, SETTLED), (3, BACKFILL_OK)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("summary has a protected row and the exit code is unchanged", code == 0 and "protected    contact 3 · civil status 1 · guard-rows 4" in summary)

    # --- --dry-run names the export day it would record
    plan = "\n".join(dry_run_plan("reseed_run_chunked_2026_11_05.py", "2026-11-05",
                                  Path("/tmp/x/2026-11-05-guards-profiling-recomputed.xlsx"), "employees_backup_20261105"))
    check("dry-run plan names the export day and applies nothing",
          "export day   2026-11-05" in plan and "set_roster_import_export_day" in plan and "nothing is applied" in plan)

    # --- --accept-run (issue 143): the database refuses a start while the previous run is unfinished or not ok
    from reseed_import_run import start_refused_message  # the runner's own text, so the matcher stays in step with it
    refused_out = "ABORTED before any chunk was applied — nothing was written: " + (start_refused_message(
        '{"code":"EWI01","message":"previous import run #7 did not finish ok"}') or "") + "\n"
    run, _ = fake([(0, "import run #5 opened\nimport run #5 closed\n"), (0, SETTLED), (3, BACKFILL_OK)])
    run_round(run, ["runner"], ["backfill"], logs, accept_run=7)
    check("--accept-run goes to the apply step only (a stray flag on the confirm dry run would be refused by the runner)",
          run.cmds[0] == ["runner", "--apply", "--accept-run", "7"] and run.cmds[1] == ["runner"]  # type: ignore[attr-defined]
          and run.cmds[2] == ["backfill"])  # type: ignore[attr-defined]
    run, _ = fake([(0, "import run #5 opened\nimport run #5 closed\n"), (0, SETTLED), (3, BACKFILL_OK)])
    run_round(run, ["runner"], ["backfill"], logs)
    check("without --accept-run the apply command is unchanged",
          run.cmds[0] == ["runner", "--apply"])  # type: ignore[attr-defined]
    run, calls = fake([(1, refused_out)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    text = "\n".join(summary)
    check("a refused start names --accept-run 7 and run #7, says nothing started, and no longer calls a re-run safe",
          code == 1 and calls == ["1/3 --apply"] and "--accept-run 7" in text and "#7" in text
          and "nothing was started" in text and "Re-running is safe" not in text and not any(l.startswith("import run") for l in summary))
    run, _ = fake([(1, "ABORTED before any chunk was applied — nothing was written: " + (start_refused_message(
        '{"code":"EWI01"}') or "") + "\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("a refused start with no run number in the database's answer still gives the way out, not a safe re-run",
          code == 1 and "--accept-run" in "\n".join(summary) and "Re-running is safe" not in "\n".join(summary))
    run, _ = fake([(1, "import run #9 opened\nchunk 3 raised\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    text = "\n".join(summary)
    check("an apply that stopped after opening run #9 says a plain re-run is refused until --accept-run 9, not that it is safe",
          code == 1 and "--accept-run 9" in text and "Re-running is safe" not in text
          and any(l.startswith("import run   ") for l in summary))
    run, _ = fake([(1, "boom")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    text = "\n".join(summary)
    check("an apply that opened nothing keeps the safe-to-re-run advice and does not send the owner to --accept-run",
          code == 1 and "Re-running is safe" in text and "--accept-run" not in text)
    run, _ = fake([(2, "import run #9 opened\nimport run #9 closed\nlicence list incomplete\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    text = "\n".join(summary)
    check("a run that opened AND closed ok gets no --accept-run advice: a plain re-run is not refused, the real error is in the log",
          code == 1 and "--accept-run" not in text and "closed ok, so a plain re-run is not refused" in text
          and "#9 opened and closed" in text)
    run, _ = fake([(1, "import run #9 opened\nchunk 3 raised\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs, accept_run=7)
    text = "\n".join(summary)
    check("with --accept-run 7 already on the command, the advice for run #9 says to replace it, not to add",
          "--accept-run 9 in place of --accept-run 7" in text and "adding" not in text)
    run, _ = fake([(1, refused_out)])
    code, summary = run_round(run, ["runner"], ["backfill"], logs, accept_run=3)
    check("a refused start with --accept-run 3 already given also says to replace it",
          "--accept-run 7 in place of --accept-run 3" in "\n".join(summary))
    run, _ = fake([(1, "ABORTED before any chunk was applied — nothing was written: " + (start_refused_message(
        '{"code":"EWI01"}') or "") + "\n")])
    code, summary = run_round(run, ["runner"], ["backfill"], logs)
    check("a refused start with no run number points at roster_import_runs, not at the apply log (it is not there)",
          "roster_import_runs" in "\n".join(summary) and "Find its run number in the apply log" not in "\n".join(summary))
    plan = "\n".join(dry_run_plan("reseed_run_chunked_2026_11_05.py", "2026-11-05",
                                  Path("/tmp/x/2026-11-05-guards-profiling-recomputed.xlsx"), "employees_backup_20261105", 7))
    check("dry-run plan shows the accept-run in the apply line, and not without it",
          "--apply --accept-run 7 (carries on after the unfinished run #7 you checked)" in plan
          and "--accept-run" not in "\n".join(dry_run_plan("r.py", "2026-11-05", Path("/tmp/x/s.xlsx"), "b")))

    for f in fails:
        print(f"FAIL: {f}")
    print("self-test " + ("FAILED" if fails else "OK"))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
