"""Where the roster-reseed scripts get their source sheet from, and where their reports go.

The guard-profiling export is HR's data (names, IDs, contact details, financials).
It is NOT kept in or near the repo. For every reseed round the owner downloads a
FRESH export from Glide (HR's master), recomputes it to .xlsx, passes its path to the
script and deletes it afterwards. Reseed reports carry names too, so they are written
OUTSIDE the repo as well.

  --sheet PATH        the fresh export (.xlsx). Required; falls back to the
                      RESEED_SHEET environment variable. No default inside the repo,
                      and a sheet that sits inside the git worktree is refused.
  --report-dir DIR    where the HTML report goes. Default: the sheet's own folder.
                      A directory inside the git worktree is refused.

Every script that reads a sheet imports from here, so the rule lives in one place.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

SHEET_ENV = "RESEED_SHEET"

NO_SHEET_MSG = (
    "No source sheet: pass --sheet PATH (or set RESEED_SHEET) - a FRESH Glide export of the guard "
    "profiling sheet (recomputed to .xlsx), kept OUTSIDE the repo and deleted after the round."
)


def _die(msg: str, code: int = 2) -> "None":
    print(msg, file=sys.stderr)
    raise SystemExit(code)


def add_sheet_args(ap, report: bool = True, multiple: bool = False) -> None:
    """Add --sheet (and --report-dir) to an argparse parser."""
    ap.add_argument(
        "--sheet", metavar="PATH", action="append" if multiple else "store", default=None,
        help=("fresh Glide export (.xlsx), kept OUTSIDE the repo and deleted after the round; "
              f"required unless ${SHEET_ENV} is set"
              + ("; a folder of *-recomputed.xlsx exports also works; repeatable" if multiple else "")))
    if report:
        ap.add_argument(
            "--report-dir", metavar="DIR", default=None,
            help="where the report (it carries names) is written; default: the sheet's own folder; "
                 "never inside the git worktree")


def sheet_from_env() -> Path | None:
    """The sheet named by $RESEED_SHEET, unchecked, or None. Module-level default for scripts
    that other tools import: nothing in the repo is ever a fallback."""
    raw = os.environ.get(SHEET_ENV)
    return Path(raw).expanduser() if raw else None


@lru_cache(maxsize=1)
def repo_root() -> Path:
    """The git worktree this checkout lives in (falls back to the scripts' parent folder)."""
    here = Path(__file__).resolve().parent
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=str(here), check=True,
                             capture_output=True, text=True, timeout=15).stdout.strip()
        if out:
            return Path(out).resolve()
    except (OSError, subprocess.SubprocessError):
        pass
    return here.parent


def inside_repo(p: Path) -> bool:
    p = Path(p).expanduser().resolve()
    root = repo_root()
    return p == root or root in p.parents


def require_sheet(arg=None) -> Path:
    """Resolve the sheet: --sheet, else $RESEED_SHEET. Exit non-zero with one clear line when it
    is missing, absent on disk, or inside the git worktree."""
    raw = arg or os.environ.get(SHEET_ENV)
    if not raw:
        _die(NO_SHEET_MSG)
    p = Path(raw).expanduser().resolve()
    if not p.is_file():
        _die(f"Sheet not found: {p} - pass --sheet PATH to a fresh Glide export (.xlsx).", 1)
    if inside_repo(p):
        _die(f"Sheet is inside the git worktree ({p}): keep the export outside the repo and delete "
             "it after the round.")
    return p


def require_sheets(args=None) -> list[Path]:
    """Multi-sheet variant (backfill scripts): each --sheet is a file, or a folder whose
    *-recomputed.xlsx files are all used. Falls back to $RESEED_SHEET."""
    raws = list(args or [])
    if not raws and os.environ.get(SHEET_ENV):
        raws = [os.environ[SHEET_ENV]]
    if not raws:
        _die(NO_SHEET_MSG)
    out: list[Path] = []
    for raw in raws:
        p = Path(raw).expanduser().resolve()
        if inside_repo(p):
            _die(f"Sheet path is inside the git worktree ({p}): keep the exports outside the repo "
                 "and delete them after the round.")
        if p.is_dir():
            found = sorted(p.glob("*-recomputed.xlsx"))
            if not found:
                _die(f"No *-recomputed.xlsx exports in {p} - pass --sheet PATH to a fresh Glide export.", 1)
            out.extend(found)
        elif p.is_file():
            out.append(p)
        else:
            _die(f"Sheet not found: {p} - pass --sheet PATH to a fresh Glide export (.xlsx).", 1)
    return out


def report_path(report_dir_arg, sheet: Path, name: str) -> Path:
    """<report dir>/<name>; the dir defaults to the sheet's own folder. Refuses the git worktree."""
    # resolve() follows symlinks (also through a not-yet-created folder), so a symlinked
    # --report-dir that points into the repo is caught by inside_repo() below.
    d = Path(report_dir_arg).expanduser().resolve() if report_dir_arg else Path(sheet).resolve().parent
    if inside_repo(d):
        _die(f"Report folder is inside the git worktree ({d}): reports carry names and never go in "
             "the repo - pass --report-dir DIR outside it.")
    out = d / name
    if out.is_symlink():  # open(..., "w") follows it: a planted link could redirect the names into the repo
        _die(f"Report file is a symlink ({out}): refusing to write through it - remove it or pick "
             "another --report-dir.")
    return out


def held_back_path(report: Path, applied: bool) -> Path:
    """Where an import run's held-back rows and dedup result are saved: beside the round's report, named from its stem."""
    return report.with_name(f"{report.stem}-held-back{'' if applied else '-dryrun'}.json")


class SheetChanged(Exception):
    """The sheet on disk is no longer the file the rows were read from."""


def sheet_digest(sheet: Path) -> str | None:
    """sha256 of the sheet as it is on disk now; None when it cannot be read."""
    try:
        return hashlib.sha256(sheet.read_bytes()).hexdigest()
    except OSError:
        return None


def write_held_back(report: Path, sheet: Path, digest: str | None, applied: bool, rows: list,
                    survivors: int, merged: list, namesakes: list) -> Path:
    """Save the rows the import held back (#503) and the run's dedup result (#527: the survivor count, the same-name merges, and the
    namesake groups kept apart with their held-back rows), for the ship report: only the run reads the employees that decide them.
    Of the dedup result only the fields named below are saved. It carries names, so it lives beside the report.
    `digest` is the sheet's sha256 from before its rows were read: SheetChanged, and no list, when the file is no longer that one."""
    out = held_back_path(report, applied)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)  # an older run's list must not outlive a write error; a planted link goes, not its target
    if sheet_digest(sheet) != digest:
        raise SheetChanged("the sheet was replaced or removed during the run")
    dedup = {
        "survivors": survivors,
        "merged": [{"kept": m["kept"], "dropped": m["dropped"], "name": m["name"]} for m in merged],
        "namesakes": [{"name": k["name"], "codes": k["codes"], "employees": k["employees"],
                       "held_back": [{"code": h["code"], "reason": h["reason"], "row": h["row"]} for h in k["held_back"]]}
                      for k in namesakes],
    }
    out.write_text(json.dumps({"sheet": sheet.name, "sha256": digest, "applied": applied, "rows": rows, "dedup": dedup},
                              ensure_ascii=False, indent=1), encoding="utf-8")
    return out


def _is_dedup(d) -> bool:
    """The shape write_held_back saves under "dedup". A missing field raises KeyError."""
    def text(v):
        return isinstance(v, str)

    def code(v):
        return v is None or text(v)

    def count(v):
        return type(v) is int and v >= 0

    def each(v, ok):
        return isinstance(v, list) and all(isinstance(x, dict) and ok(x) for x in v)

    def held(h):
        return text(h["code"]) and text(h["reason"]) and (h["row"] is None or count(h["row"]))

    return (isinstance(d, dict) and count(d["survivors"])
            and each(d["merged"], lambda m: code(m["kept"]) and code(m["dropped"]) and text(m["name"]))
            and each(d["namesakes"], lambda k: text(k["name"]) and isinstance(k["codes"], list) and all(map(text, k["codes"]))
                     and count(k["employees"]) and each(k["held_back"], held)))


def _read_apply_list(report: Path, sheet: Path) -> dict:
    """The file the --apply run of exactly this sheet saved. ValueError (no names in it) when it cannot say what that run did."""
    src = held_back_path(report, True)
    what = "the list of rows the apply held back"
    if not src.is_file():
        raise ValueError(f"{what} is missing ({src}): reseed_run_chunked.py --apply saves it; pass the same --report-dir to both")
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
        rows, applied, digest = data["rows"], data["applied"], data["sha256"]
        if not isinstance(rows, list) or not all(isinstance(d, dict) for d in rows):
            raise TypeError("rows")
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise ValueError(f"cannot read {what} ({src}): {type(e).__name__}") from None
    if applied is not True:
        raise ValueError(f"{what} is from a dry run ({src})")
    if digest != hashlib.sha256(sheet.read_bytes()).hexdigest():
        raise ValueError(f"{what} was saved for another sheet ({src}), not {sheet.name}")
    if "dedup" not in data:
        raise ValueError(f"{what} has no dedup result in it ({src}): an earlier reseed_run_chunked.py saved it, so the report cannot "
                         "say which rows were merged or kept apart")
    try:
        if not _is_dedup(data["dedup"]):
            raise TypeError("dedup")
    except (KeyError, TypeError) as e:
        raise ValueError(f"cannot read {what} ({src}): {type(e).__name__}") from None
    return data


def read_held_back(report: Path, sheet: Path) -> list:
    """The rows the --apply run of exactly this sheet held back. Refuses as _read_apply_list does."""
    return _read_apply_list(report, sheet)["rows"]


def read_apply_dedup(report: Path, sheet: Path) -> dict:
    """That run's dedup result: {"survivors", "merged", "namesakes"}. Refuses as _read_apply_list does."""
    return _read_apply_list(report, sheet)["dedup"]


def resolve_paths(sheet_arg, report_dir_arg, report_name: str) -> tuple[Path, Path]:
    """-> (sheet, report path) for a reseed script's main()."""
    sheet = require_sheet(sheet_arg)
    return sheet, report_path(report_dir_arg, sheet, report_name)
