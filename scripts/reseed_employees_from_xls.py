#!/usr/bin/env python3
"""
Re-seed public.employees from a guards-profiling snapshot (the export day is read from the sheet's file name).

This is the v2 reseed (the May-28 run was v1). Two things changed in the source
and one in policy:

  * COLUMN LAYOUT changed (37 -> 53 cols, new columns inserted mid-sheet), so we
    map every field BY HEADER NAME, never by fixed index. If a required header is
    missing/renamed the script fails loudly instead of importing garbage.
  * The xls "Guard Name" column is formula-only with no cached value, so xlrd /
    pandas read it blank. Workaround (same as v1): LibreOffice --headless --convert-to xlsx recomputes it (no Excel needed); or open in Excel and Save As
    .xlsx (forces recalc + caches values), then openpyxl data_only=True reads them.
    The recomputed file is NOT archived in the repo: keep it outside (pass it with --sheet PATH) and delete it after the round.
  * POLICY = "sheet is the master" (confirmed with the owner 2026-07-20 ahead of
    the real beta). For matched guards the xls now WINS on every imported field
    when it carries a value (server-side COALESCE(incoming, existing)); a blank
    xls cell never nulls existing data. Carve-out: home address is never touched
    on existing rows. DETACHMENT placement is synced from "Current Detachment"
    (resolved here to detachment_id by a confident name match; unresolved rows
    leave placement untouched and are listed in the report).

Matching cascade (server-side, in _reseed_employees_run):
    1) DB.guard_code == xls.current_code      -> 'direct'
    2) DB.guard_code IN xls.prev_codes        -> 'prev_code' (promote new, archive old)
    3) lower(DB.full_name) == lower(xls.name) -> 'name'
    4) otherwise                              -> INSERT new

Within-xls dedup (here, before staging), identical to v1:
    - same guard_code -> 2+ distinct names  : skip entirely (data-quality issue)
    - same name -> 2+ distinct codes        : keep highest code, absorb rest into prev_codes (a reapplication) --
                                              UNLESS the DB shows those codes held by 2+ DIFFERENT employees (namesakes):
                                              then no merge, every row stands and the group is reported (kept_namesakes); a row of such a group the RPC
                                              could not match by CURRENT code (it would land on a namesake by name) is held back
    - guard_code 'Unknown'                   : code=NULL, rely on name match

Run:
    /usr/bin/python3 scripts/reseed_run_chunked.py --sheet PATH  # DRY RUN (default; no writes; same protections as the apply)

    # LIVE APPLY — via the chunked runner ONLY:
    /usr/bin/python3 scripts/reseed_run_chunked.py --sheet PATH --apply

THIS MODULE CANNOT APPLY. `--apply` here hard-fails (see main()). The runner is
not just a batching wrapper: it carries three steps this module's main() does
NOT have — the net_worth-zero protection (~33 real positive declarations would
be zeroed per round), the codeless-unmatched drop (inserts duplicates of
existing people), and the stale-leave sweep. It also avoids the single 7.6 MB
POST that hangs the REST gateway. When editing this script in place for the next round, keep
the refusal: this file is the parser + reporter, the runner is the only apply
path.

Idempotent. The dry run reports per-field "would change" counts + sample diffs.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

from openpyxl import load_workbook

# Sheet + report locations come from --sheet / --report-dir (see reseed_sheet_args.py):
# the HR export is never kept in the repo.
_HERE_DIR = str(Path(__file__).resolve().parent)
if _HERE_DIR not in sys.path:
    sys.path.insert(0, _HERE_DIR)
from reseed_sheet_args import add_sheet_args, require_sheet, resolve_paths, sheet_from_env  # noqa: E402

# Make sibling scripts importable whether this file is run directly
# (`python scripts/reseed_*.py`) or loaded via importlib.spec_from_file_location
# by the chunked runner (which does not put the script's dir on sys.path).
_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))
from detachment_aliases import (  # noqa: E402  (curated variant spellings + retired duplicates)
    UNCONFIRMED_ALIAS_KEYS, alias_key, alias_target, match_employee, redirect_target, unconfirmed_alias_moves,
)
from reseed_junk_codes import is_junk_row  # noqa: E402  (curated junk/test row skip-list)
from reseed_name_code_guard import (  # noqa: E402  (adjacent-code trap)
    drop_chunked_name_code_conflicts,
    drop_name_code_conflicts,
    _name_parts,
)
from roster_sheet_columns import resolve_exit_block  # noqa: E402  (exit-block shift)

# --------------------------------------------------------------------------
# Config
# --------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
XLSX_PATH = sheet_from_env()  # --sheet / $RESEED_SHEET (resolved in main()); NO in-repo default
ENV_FILE = ROOT / ".env.local"
# Rows per RPC call of the chunked runner (the only apply path); main()'s dry run judges the sheet in the same chunks (#503).
CHUNK = 1000
# (result key, console label) for the "protected by guard confirmation" counts line: the line prints counts only, and iterating pairs keeps it from reading as a dump of personal fields
PROTECTED_COUNTS = (("contact_number", "contact"), ("civil_status", "civil status"), ("guards", "guard-rows"))
REPORT_SUFFIX = "-guard-roster-reseed-deliverable.html"
# The report carries names, so it is written OUTSIDE the repo: --report-dir, default = the sheet's own
# folder (set in main(); gen_ship_report.py sets it the same way).
REPORT_PATH = None


def load_env() -> dict[str, str]:
    out: dict[str, str] = {}
    if not ENV_FILE.exists():
        return out
    for line in ENV_FILE.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip("'").strip('"')
    return out


# --------------------------------------------------------------------------
# Status mapping (xls -> employees_status_check)
# --------------------------------------------------------------------------

STATUS_MAP = {
    "awol_permament": "awol_permanent",      # typo in source
    "awol_in_process": "awol_notice_sent",
    "awol_verified": "awol_confirmed",
    "deployed": "on_duty",
}

ALLOWED_STATUS = {
    "new_guard", "for_interview", "for_ojt", "issued_assignment_order", "on_duty",
    "borrowed", "on_sick_leave", "on_emergency_leave", "on_vacation_leave",
    "on_maternity_leave", "on_paternity_leave", "on_201_completion_leave",
    "on_training_leave", "on_educational_leave", "under_investigation",
    "suspended", "awol_unverified", "awol_confirmed", "awol_notice_sent",
    "awol_permanent", "reserve", "floating", "quarantine", "on_lockdown",
    "no_transportation", "deceased", "dismissed", "resigned", "backout",
    "swap_day_off", "consecutive_day_off",
}

ALLOWED_CIVIL = {"single", "married", "widowed", "separated", "divorced"}


# --------------------------------------------------------------------------
# Parse helpers
# --------------------------------------------------------------------------


# Sheet values that mean "no data", not data. MUST stay in lockstep with EMPTY in
# scripts/reconcile-profiling-dryrun.mjs — the reconcile report treats all of these
# as empty, so any token the reseed WRITES but the checker calls empty is invisible
# to the cross-check by construction, and the two tools "agreeing" proves nothing
# about it. Measured on the 2026-09-18 export: 74 such cells, of which 73 were
# "Unknown" in Guard Code / Previous Guard Code (already filtered by parse_code and
# parse_prev_codes_field) and 1 was "--" in PhilHealth PIN, which the reseed wrote
# verbatim. Blanking is always the safe direction: the RPC's
# COALESCE(incoming, existing) leaves the existing DB value alone.
PLACEHOLDER_VALUES = {
    "none", "nan", "n/a", "na", "n.a.", "-", "--", "–", "—", ".", "null", "unknown",
}


def clean(v) -> str:
    if v is None:
        return ""
    if isinstance(v, dt.datetime):
        return v.date().isoformat()
    if isinstance(v, dt.date):
        return v.isoformat()
    s = str(v).strip()
    return "" if s.lower() in PLACEHOLDER_VALUES else s


def who(code, sheet_row) -> str:
    """How the console names a person: guard code + sheet row (a codeless row: the row alone). Never a name or any other personal field."""
    row = f"sheet row {sheet_row}" if sheet_row else "sheet row ?"
    return f"code {code} ({row})" if code and code not in ("-", "—") else row


def raw_cell(v) -> str:
    """The cell's stripped text as the old site holds it ("N/A" stays "N/A"); only a truly blank cell is "". clean() blanks the no-value spellings."""
    return "" if v is None else clean(v) or str(v).strip()


def raw_pick(*cells) -> str | None:
    """The raw text of the first cell that parses (clean() non-empty), else of the first non-blank cell, else None."""
    for c in cells:
        if clean(c):
            return raw_cell(c)
    for c in cells:
        if raw_cell(c):
            return raw_cell(c)
    return None


def parse_code(raw) -> str | None:
    s = clean(raw)
    if not s or s.lower() == "unknown":
        return None
    if re.fullmatch(r"\d+\.0", s):
        s = s.split(".")[0]
    return s


def parse_prev_codes_field(raw, current: str | None) -> list[str]:
    s = clean(raw)
    if not s:
        return []
    parts = [p.strip() for p in s.split(",") if p.strip() and p.strip().lower() != "unknown"]
    parts = [p.split(".")[0] if re.fullmatch(r"\d+\.0", p) else p for p in parts]
    return [p for p in parts if current is None or p != current]


def parse_status(raw) -> str | None:
    s = clean(raw).lower()
    if not s:
        return None
    mapped = STATUS_MAP.get(s, s)
    return mapped if mapped in ALLOWED_STATUS else None


def parse_height(raw) -> tuple[int | None, int | None]:
    s = clean(raw)
    if not s:
        return (None, None)
    m = re.search(r"(\d+)\s*'\s*(\d+(?:\.\d+)?)", s)
    if not m:
        return (None, None)
    try:
        feet = int(m.group(1))
        inches = int(round(float(m.group(2))))
        if 0 <= feet <= 8 and 0 <= inches <= 11:
            return (feet, inches)
    except ValueError:
        pass
    return (None, None)


_MONTHS = {m.lower(): i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July", "August",
     "September", "October", "November", "December"], start=1)}


def parse_date(raw) -> dt.date | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, dt.datetime):
        return raw.date()
    if isinstance(raw, dt.date):
        return raw
    s = str(raw).strip()
    if not s or s.lower() in {"none", "nan", "-"}:
        return None
    try:
        return dt.date.fromisoformat(s[:10])
    except ValueError:
        pass
    m = re.match(r"([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})", s)
    if m:
        mon = _MONTHS.get(m.group(1).lower())
        if mon:
            try:
                return dt.date(int(m.group(3)), mon, int(m.group(2)))
            except ValueError:
                return None
    return None


def parse_gender(raw) -> str | None:
    s = clean(raw).lower()
    return s if s in {"male", "female"} else None


def parse_civil(raw) -> str | None:
    s = clean(raw).lower()
    return s if s in ALLOWED_CIVIL else None


def parse_numeric(raw) -> float | None:
    s = clean(raw)
    if not s:
        return None
    try:
        return float(s.replace(",", ""))
    except ValueError:
        return None


def parse_contact(latest, contact) -> str | None:
    s = clean(latest) or clean(contact)
    if not s:
        return None
    # the first segment is fully stripped (str.strip(): every Unicode space); the SQL normaliser trims the same set, so "N/A<em space>, 0900..." is no value on both sides
    first = s.split(",")[0].strip()
    # a no-value first segment ("N/A, 0900...") is no phone: the SQL side reads the cell as unreadable, so it must not receive the literal "N/A"
    return first if first and first.lower() not in PLACEHOLDER_VALUES else None


# --------------------------------------------------------------------------
# Detachment name resolution
# --------------------------------------------------------------------------


def _norm(s) -> str:
    return re.sub(r"\s+", " ", str(s).lower().strip())


def _strip_last_paren(s) -> str:
    # drop only the final " (....)" group — the client suffix in the xls naming
    # convention "<Detachment> (<Client>)". Keep internal parentheticals so
    # "Megaworld Uptown 4 (Mega Town) (Megaworld Corporation)" stays distinct.
    return _norm(re.sub(r"\s*\([^()]*\)\s*$", "", str(s)))


class DetachmentResolver:
    def __init__(self, detachments: list[dict]):
        self.by_norm: dict[str, list[dict]] = {}
        for d in detachments:
            self.by_norm.setdefault(_norm(d["name"]), []).append(d)
        self.unmatched: Counter = Counter()
        self.matched_exact = 0
        self.matched_strip = 0
        self.matched_alias = 0
        self.matched_redirect = 0
        self.none_or_blank = 0
        # The DETACHMENT_ALIASES key the LAST resolve() matched through (None when it
        # matched any other way). load_rows tags unconfirmed ones onto the row so the
        # run can list the moves they cause — see unconfirmed_alias_moves().
        self.last_alias_key: str | None = None

    def resolve(self, raw) -> str | None:
        self.last_alias_key = None
        if raw in (None, "") or str(raw).strip().lower() == "none":
            self.none_or_blank += 1
            return None
        n = _norm(raw)
        sp = _strip_last_paren(raw)
        # Retired duplicates FIRST (see scripts/detachment_aliases.py): the sheet
        # still names a detachment the app has terminated as a duplicate of
        # another site, and terminating does not delete the row — so the exact /
        # strip match below would re-pin the guard to the dead record every
        # round. Keep this branch when editing this script for a new round.
        canon = redirect_target(sp, n)
        if canon:
            hit = self.by_norm.get(_norm(canon))
            if hit and len(hit) == 1:
                self.matched_redirect += 1
                return hit[0]["id"]
        hit = self.by_norm.get(n)
        if hit and len(hit) == 1:
            self.matched_exact += 1
            return hit[0]["id"]
        hit = self.by_norm.get(sp)
        if hit and len(hit) == 1:
            self.matched_strip += 1
            return hit[0]["id"]
        # curated variant spellings (see scripts/detachment_aliases.py) — keep
        # this branch when editing this script for a new round.
        canon = alias_target(sp, n)
        if canon:
            hit = self.by_norm.get(_norm(canon))
            if hit and len(hit) == 1:
                self.matched_alias += 1
                self.last_alias_key = alias_key(sp, n)
                return hit[0]["id"]
        # ambiguous (>1) or no match -> don't guess
        self.unmatched[str(raw)] += 1
        return None


# --------------------------------------------------------------------------
# Read xls (by header name)
# --------------------------------------------------------------------------

REQUIRED_HEADERS = [
    "Guard Name", "Guard Code", "Previous Guard Code", "Status", "Height",
    "Birthdate", "Gender", "Civil Status", "Religion", "Contact Number",
    "Latest Contact", "Email Address", "Current Address (complete)",
    "Current Address (city only)", "Current Detachment", "Date Hired", "Networth",
    "Educational Attainment", "SSS no.", "BIR TIN", "PhilHealth PIN",
    "Date Resigned", "Date Dismissed", "Date Backed Out", "AWOL Date", "ATM Number",
]


def load_rows(resolver: DetachmentResolver):
    wb = load_workbook(str(require_sheet(XLSX_PATH)), read_only=True, data_only=True)
    s = wb.active
    it = s.iter_rows(min_row=1, values_only=True)
    header = next(it)
    idx = {str(h).strip(): i for i, h in enumerate(header) if h is not None}

    missing = [h for h in REQUIRED_HEADERS if h not in idx]
    if missing:
        raise SystemExit(f"FATAL: required header(s) missing from xls: {missing}\n"
                         f"Headers seen: {sorted(idx)}")

    def g(row, name):
        return row[idx[name]]

    # The export writes the trailing 5-value block (Date Resigned .. ATM Number)
    # one column LEFT of its headers from 2026-06-03 on, so reading those by
    # header name returns the neighbour's value — `resigned` guards look like
    # they have no exit date and ATM Number reads empty. Detect and correct;
    # see scripts/roster_sheet_columns.py.
    data_rows = list(it)
    exit_block = resolve_exit_block(list(header), data_rows)
    print(f"  exit-date block: {exit_block.evidence}")

    def gx(row, field):
        return exit_block.get(row, field)

    rows = []
    skipped_junk = []
    for sheet_row, r in enumerate(data_rows, start=2):   # the header is sheet row 1: console output names a person by guard code + this row, never by name
        name = clean(g(r, "Guard Name")) or None
        cur = parse_code(g(r, "Guard Code"))
        # Drop known junk/test artifacts (see scripts/reseed_junk_codes.py) so they
        # can never re-seed even while they persist in the Glide source. Keep this
        # branch when editing this script for a new round.
        if is_junk_row(cur, name):
            skipped_junk.append((cur, sheet_row))
            continue
        prev = parse_prev_codes_field(g(r, "Previous Guard Code"), cur)
        hf, hi = parse_height(g(r, "Height"))
        det_id = resolver.resolve(g(r, "Current Detachment"))
        # Only an UNCONFIRMED alias is tagged (a "_" key never reaches the RPC payload,
        # see _row_to_json): it is what unconfirmed_alias_moves() looks for.
        alias_via = resolver.last_alias_key if resolver.last_alias_key in UNCONFIRMED_ALIAS_KEYS else None
        rows.append({
            "name": name,
            "guard_code": cur,
            "prev_codes": prev,
            "status": parse_status(g(r, "Status")),
            "birth_date": parse_date(g(r, "Birthdate")),
            "height_feet": hf, "height_inches": hi,
            "gender": parse_gender(g(r, "Gender")),
            "civil_status": parse_civil(g(r, "Civil Status")),
            "religion": clean(g(r, "Religion")) or None,
            "educational_attainment": clean(g(r, "Educational Attainment")) or None,
            "contact_number": parse_contact(g(r, "Latest Contact"), g(r, "Contact Number")),
            "email": clean(g(r, "Email Address")).lower() or None,
            "street": clean(g(r, "Current Address (complete)")) or None,
            "city": clean(g(r, "Current Address (city only)")) or None,
            # The old site's raw cells (stripped text only: no comma-split, no lower-casing, no allow-list), saved per run by the RPC.
            # The contact is the SAME cell parse_contact picks ("Latest Contact", else "Contact Number"); a no-value spelling ("N/A", "Unknown") is kept
            # as written, so the saved copy tells it from a blank cell (the SQL normalisers treat both as empty). KEEP when editing this script for a new round.
            "old_site_contact": raw_pick(g(r, "Latest Contact"), g(r, "Contact Number")),
            "old_site_civil_status": raw_pick(g(r, "Civil Status")),
            "old_site_street": raw_pick(g(r, "Current Address (complete)")),
            "old_site_city": raw_pick(g(r, "Current Address (city only)")),
            "date_hired": parse_date(g(r, "Date Hired")),
            "sss_number": clean(g(r, "SSS no.")) or None,
            "bir_tin": clean(g(r, "BIR TIN")) or None,
            "philhealth_prn": clean(g(r, "PhilHealth PIN")) or None,
            "atm_number": clean(gx(r, "atm_number")) or None,
            "net_worth": parse_numeric(g(r, "Networth")),
            "detachment_id": det_id,
            "_alias_key": alias_via,
            "_sheet_row": sheet_row,                    # importer-side (never sent to the RPC): the console names a row by it
            "date_resigned": parse_date(gx(r, "date_resigned")),
            "date_dismissed": parse_date(gx(r, "date_dismissed")),
            "date_backed_out": parse_date(gx(r, "date_backed_out")),
            "awol_date": parse_date(gx(r, "awol_date")),
        })
    # An export whose Guard Name formulas were never recalculated has the header but no cached
    # values, so names read blank; the wrong-person guard then sees "no name to compare" and lets
    # that coded row through. Refuse before any database step if ANY coded row has no name
    # (a codeless row with a blank name is not this check's business). Counts only: never print
    # names or codes. Keep when editing this script for a new round.
    # "Nameless" = the SAME rule the wrong-person guard uses: a name like "," or ", " survives clean()
    # but has no tokens, and the guard calls such a row a "match".
    unnamed_coded = sum(1 for r in rows if r["guard_code"] and not any(_name_parts(r["name"])[:2]))
    if unnamed_coded:
        raise SystemExit(
            f"FATAL: {unnamed_coded} coded row(s) in the sheet have no Guard Name value — the Guard Name "
            "formulas were not recalculated, or the row(s) have no name in Glide. Recalculate the export "
            "(LibreOffice --headless --convert-to xlsx, or open in Excel and Save As .xlsx) and pass the "
            "recalculated file with --sheet, or fix the row(s) in Glide and re-export."
        )
    if skipped_junk:
        print(f"SKIPPED {len(skipped_junk)} junk/test row(s) (see scripts/reseed_junk_codes.py):")
        for code, sheet_row in skipped_junk:
            print(f"   - {who(code, sheet_row)}")
    return rows


# --------------------------------------------------------------------------
# Within-xls dedup (identical policy to v1)
# --------------------------------------------------------------------------


def dedupe(rows, code_owner=None, current_codes=None):
    """Within-sheet dedup. Returns (survivors, skipped_same_code, merged_same_name, kept_namesakes).

    `code_owner` maps a guard code -> the employee id(s) (one id, or a set of ids) that hold it today (their
    current guard_code or one of their previous_guard_codes). A same-name group whose codes belong to 2+ DIFFERENT
    employees is namesakes, not a reapplicant: it is NOT merged (merging would drop one employee's update and
    union its code into the other's previous_guard_codes), every row stays so each direct-matches its own
    employee, and the group is returned in kept_namesakes. `None` (no DB read, e.g. this module's own dry run)
    keeps the plain merge. A group where at most one employee holds any code (old code held, new code unheld)
    is a reapplication and merges as before.

    `current_codes` maps every employee's CURRENT guard_code -> that employee's id. The RPC resolves a row in this
    order, against CURRENT codes only (never previous_guard_codes): its own code is an employee's current code ->
    that employee; else a prev_code is a current code -> the holder of the highest such code (ORDER BY guard_code
    DESC); else the oldest same-name employee (the name fallback, no safe target). In a kept-apart group a row is
    HELD BACK (dropped from the survivors, listed in the group's `held_back` as {code, name, reason, row}) unless (a) it has a
    code target, (b) that target is one of the employees that hold the row's own code (code_owner), and (c) no
    other row of the group has the same target (rows sharing a target are all held back). A CODELESS row of the
    group is always held back (code "—"): it can only match by name. `None` holds nothing back.
    """
    by_code = defaultdict(list)
    for r in rows:
        if r["guard_code"]:
            by_code[r["guard_code"]].append(r)
    skipped_same_code = []
    skip_codes = set()
    for code, group in by_code.items():
        distinct_names = {(r["name"] or "").lower() for r in group}
        if len(distinct_names) > 1:
            skip_codes.add(code)
            skipped_same_code.extend(group)

    survivors = [r for r in rows if r["guard_code"] not in skip_codes]

    by_name = defaultdict(list)
    for r in survivors:
        if r["name"]:
            by_name[r["name"].lower().strip()].append(r)
    merged_same_name = []
    kept_namesakes = []
    drop_ids = set()
    for name, group in by_name.items():
        codes = [r["guard_code"] for r in group if r["guard_code"]]
        if len(codes) > 1:
            if code_owner:
                owners = set()
                for c in codes:
                    o = code_owner.get(c)
                    if o is not None:
                        owners |= set(o) if isinstance(o, (set, frozenset)) else {o}
                if len(owners) > 1:
                    held = []
                    if current_codes is not None:
                        targets = {}
                        no_target = set()
                        for r in group:
                            own = r["guard_code"]
                            if not own:
                                continue
                            if own in current_codes:
                                tgt = current_codes[own]
                            else:
                                hit = [pc for pc in r["prev_codes"] if pc in current_codes]
                                tgt = current_codes[max(hit)] if hit else None
                            o = code_owner.get(own)
                            o = set(o) if isinstance(o, (set, frozenset)) else ({o} if o is not None else set())
                            targets[id(r)] = tgt if tgt is not None and tgt in o else None
                            if tgt is None:
                                no_target.add(id(r))
                        shared = Counter(t for t in targets.values() if t is not None)
                        for r in group:
                            if not r["guard_code"] or id(r) in no_target:
                                reason = "would match by name only"
                            elif targets[id(r)] is None:
                                reason = "would land on another employee"
                            elif shared[targets[id(r)]] > 1:
                                reason = "same target as another row"
                            else:
                                continue
                            held.append({"code": r["guard_code"] or "—", "name": r["name"], "reason": reason, "row": r.get("_sheet_row")})
                            drop_ids.add(id(r))
                    kept_namesakes.append({"name": group[0]["name"], "codes": list(dict.fromkeys(codes)),
                                           "employees": len(owners), "held_back": held,
                                           "rows": [r.get("_sheet_row") for r in group]})
                    continue
            def code_key(c):
                try:
                    return int(c)
                except (TypeError, ValueError):
                    return -1
            sorted_group = sorted(group, key=lambda r: code_key(r["guard_code"]), reverse=True)
            keeper = sorted_group[0]
            for dropped in sorted_group[1:]:
                if dropped["guard_code"] and dropped["guard_code"] != keeper["guard_code"]:
                    keeper["prev_codes"] = list(dict.fromkeys(
                        keeper["prev_codes"] + [dropped["guard_code"]] + dropped["prev_codes"]
                    ))
                merged_same_name.append({"kept": keeper["guard_code"], "dropped": dropped["guard_code"], "name": dropped["name"]})
                drop_ids.add(id(dropped))
    survivors = [r for r in survivors if id(r) not in drop_ids]

    return survivors, skipped_same_code, merged_same_name, kept_namesakes


# --------------------------------------------------------------------------
# DB
# --------------------------------------------------------------------------


def http_get(url: str, key: str, path: str):
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        headers={"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_get_all(url: str, key: str, path: str, *, page: int = 1000):
    """Fetch EVERY row of `path`, paging with Range and cross-checking against
    count=exact. Use this instead of http_get + an optimistic `limit=N`.

    Two traps this closes:
      * PostgREST caps a response at max_rows (1000) server-side, so
        `?limit=5000` silently returns the first 1000 and nothing says so.
      * Paging without a unique ORDER BY lets ties resolve differently per
        page, so rows duplicate and others vanish while the count still looks
        plausible. An `order=` is therefore REQUIRED in `path`.
    Raises on a short read rather than returning a partial set — a truncated
    read that feeds a reseed decision is worse than a crash.
    """
    if "order=" not in path:
        raise ValueError(f"http_get_all needs a unique order= in the path (got {path!r})")
    sep = "&" if "?" in path else "?"
    out: list = []
    expected = None
    start = 0
    while True:
        req = urllib.request.Request(
            f"{url}/rest/v1/{path}{sep}limit={page}&offset={start}",
            headers={
                "apikey": key, "Authorization": f"Bearer {key}",
                "Accept": "application/json", "Prefer": "count=exact",
                "Range-Unit": "items", "Range": f"{start}-{start + page - 1}",
            },
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            chunk = json.loads(resp.read().decode("utf-8"))
            if expected is None:
                cr = resp.headers.get("content-range") or ""
                if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                    expected = int(cr.rsplit("/", 1)[1])
        out.extend(chunk)
        if len(chunk) < page:
            break
        start += page
    if expected is not None and len(out) != expected:
        raise RuntimeError(
            f"short read on {path}: got {len(out)} rows, count=exact says {expected}"
        )
    return out


# Logical exit-date field per terminal status. Mirrors the server-side
# _reseed_exit_date() choice, so "the date this sheet row would offboard on"
# is computed here exactly as the RPC would compute it.
_EXIT_DATE_FIELD = {
    "resigned":       "date_resigned",
    "dismissed":      "date_dismissed",
    "backout":        "date_backed_out",
    "awol_permanent": "awol_date",
}
_EXIT_DATE_FIELDS = ("date_resigned", "date_dismissed", "date_backed_out", "awol_date")


def suppress_stale_exit_dates(rows: list[dict], url: str, key: str) -> list[dict]:
    """Refuse to offboard a guard on a date that PRECEDES their current stint.

    THE DEFECT
    ----------
    A guard who left and later returned has TWO employment episodes (hired D1,
    exited D2, re-hired D3, with D1 < D2 < D3). The return is filed in the app as
    a movement, which opens a fresh episode; Glide is not told, so the export
    keeps re-exporting the ORIGINAL exit (D2) long after the guard came back.

    Feeding that stale pair back in is wrong twice over:
      * `episodes_dates_sane` (end_date >= start_date) rejects closing the D3
        episode on D2, and because the reseed applies in chunks inside one
        transaction each, the exception aborts the WHOLE chunk — a single stale
        row can halt an import part-way, leaving prod partially reseeded.
      * even if it were writable, it would silently erase a recent, properly
        filed movement and mark an active guard as exited on an old date.

    THE RULE
    --------
    An exit date earlier than the start of the guard's own OPEN episode cannot
    describe that episode — it belongs to a prior stint that is already closed
    and recorded. So the row's terminal status + exit dates are dropped
    (status -> None, which the RPC's COALESCE(i.status, e.status) reads as "no
    change"), every other field on the row still imports normally, and the row
    is reported for HR to fix at source in Glide.

    This is deliberately narrow: it only fires when the sheet's own date proves
    itself stale against the DB. It is NOT a general "DB wins over sheet" — the
    sheet remains master everywhere else (see the header's POLICY note).
    """
    # employee_id -> start of the currently-open episode
    open_start: dict[str, str] = {}
    off = 0
    while True:
        page = http_get(url, key,
                        "employee_employment_episodes?select=employee_id,start_date"
                        f"&end_date=is.null&order=employee_id&limit=1000&offset={off}")
        for ep in page:
            s = ep.get("start_date")
            if s and (ep["employee_id"] not in open_start or s > open_start[ep["employee_id"]]):
                open_start[ep["employee_id"]] = s
        if len(page) < 1000:
            break
        off += 1000

    # Resolve a sheet row to its employee exactly as the RPC's cascade does (#1804): direct code, then the
    # highest held prev_code, then the OLDEST created_at employee for the name (invariant #16).
    by_code, by_name = fetch_employee_index(url, key, rpc_order=True)

    suppressed: list[dict] = []
    for row in rows:
        status = row.get("status")
        field = _EXIT_DATE_FIELD.get(status or "")
        if not field:
            continue
        exit_date = row.get(field)
        if not exit_date:
            continue
        code = str(row.get("guard_code") or "").strip()
        emp = match_employee(row, by_code, by_name)
        start = open_start.get(emp["id"]) if emp else None
        if not start or str(exit_date) >= str(start):
            continue
        suppressed.append({"guard_code": code or "—", "name": row.get("name"),
                           "status": status, "exit_date": str(exit_date),
                           "episode_start": str(start), "sheet_row": row.get("_sheet_row")})
        row["status"] = None
        for f in _EXIT_DATE_FIELDS:
            row[f] = None

    if suppressed:
        print(f"\n⚠ SUPPRESSED {len(suppressed)} stale offboarding(s): the sheet's exit date "
              f"predates the guard's current episode, so it describes an earlier stint.")
        print("  Status + exit dates left untouched for these rows; all other fields still import.")
        print("  → FIX AT SOURCE: update these guards in Glide (they have returned).")
        for s in suppressed:
            print(f"    {who(s['guard_code'], s['sheet_row'])}: sheet status={s['status']}, "
                  f"its exit date predates the current episode")
    return suppressed


def fetch_name_by_code(url: str, key: str) -> tuple[dict[str, str], set[str]]:
    """(guard_code -> full_name for every employee with a code, every employee's full_name).

    One paged read, `order=id` like the other DB-reading steps. Nameless holders are included
    (as "") because the RPC picks the highest held prev_code among ALL code holders; leaving
    them out could change the winner and drop a row wrongly (an empty name never conflicts).
    The second value is the name of EVERY employee, coded or not, except a DMC placeholder: the RPC's name step
    can match a codeless employee but never a placeholder, and the chunk simulation needs to know that.
    """
    name_by_code: dict[str, str] = {}
    all_names: set[str] = set()
    off = 0
    while True:
        page = http_get(url, key,
                        f"employees?select=guard_code,full_name,is_placeholder&order=id&limit=1000&offset={off}")
        for e in page:
            if e.get("full_name") and not (e.get("is_placeholder") and not e.get("guard_code")):  # only an OPEN placeholder is never name-matched
                all_names.add(e["full_name"])
            if e.get("guard_code") and str(e["guard_code"]).strip():
                name_by_code[str(e["guard_code"]).strip()] = e.get("full_name") or ""
        if len(page) < 1000:
            break
        off += 1000
    return name_by_code, all_names


def _held_why(d: dict) -> str:
    """Why one `prev_code_shared` row is held back (the console and the HTML report say the same)."""
    if d.get("from_held_row"):
        return f"its previous code {d['matched_code']} was given by a row that is itself held back"
    return (f"another row of the sheet names the same previous code {d['matched_code']}; "
            f"it is not clear which one is this guard")


def _held_heading(shared: list[dict]) -> str:
    follows = " (or follow from such a row)" if any(d.get("from_held_row") for d in shared) else ""
    return f"rows of the sheet name the same previous code{follows}"


def report_name_code_conflicts(dropped: list[dict], heading: str = "") -> None:
    """Print the dropped rows for HR (one place, so the pre-run pass and the between-chunk re-check read alike).
    Rows held back as `prev_code_shared` (#487) are not a different person's, so they get their own heading."""
    shared = [d for d in dropped if d.get("matched_by") == "prev_code_shared"]
    if shared:
        print(f"\n⚠ HELD BACK {len(shared)} row(s){heading}: {_held_heading(shared)}.")
        print("  → FIX AT SOURCE: correct the Previous Guard Code on the wrong row in Glide.")
        for d in shared:
            print(f"    {who(d['guard_code'], d.get('sheet_row'))}: {_held_why(d)}")
    dropped = [d for d in dropped if d.get("matched_by") != "prev_code_shared"]
    if not dropped:
        return
    print(f"\n⚠ DROPPED {len(dropped)} row(s){heading}: the sheet's guard code (or a Previous "
          f"Guard Code on the row) belongs to a DIFFERENT person than the name on that row.")
    print("  Importing them would overwrite the matched employee's record with another "
          "guard's data (the adjacent-code shape).")
    print("  → FIX AT SOURCE: correct the guard code, the Previous Guard Code or the name in Glide.")
    for d in dropped:
        if d.get("from_held_row"):
            print(f"    {who(d['guard_code'], d.get('sheet_row'))}: names differ - its previous code {d['matched_code']} "
                  f"was given by a row that is itself held back, for a different employee")
        elif d.get("matched_by") == "prev_code_sheet":
            print(f"    {who(d['guard_code'], d.get('sheet_row'))}: names differ - its previous code {d['matched_code']} "
                  f"will belong to a different employee (a row of this same sheet creates or re-codes it)")
        elif d.get("matched_by") == "prev_code":
            print(f"    {who(d['guard_code'], d.get('sheet_row'))}: names differ - its previous code {d['matched_code']} "
                  f"belongs to a different employee")
        else:
            print(f"    {who(d['guard_code'], d.get('sheet_row'))}: names differ - DB {d['guard_code']} "
                  f"is a different employee")


def tag_sheet_rows(records: list[dict], rows: list[dict], name_key: str = "sheet_name") -> None:
    """Give each record the sheet row it came from (the shared modules build the records without it). Matched on code + the sheet name under `name_key`, in sheet order."""
    pending: dict = {}
    for row in rows:
        pending.setdefault((str(row.get("guard_code") or "").strip() or "—", row.get("name")), []).append(row.get("_sheet_row"))
    for rec in records:
        hits = pending.get((rec["guard_code"], rec[name_key]))
        rec["sheet_row"] = hits.pop(0) if hits else None


def licence_entry_labels(entries: list[dict], rows: list[dict]) -> list[str]:
    """How the licence block names each entry: its guard code, else `employee <id>`, else (a sheet row that matched no one) the sheet row that carries its name (compared without case), else `unmatched, no code`.
    The RPC lists only the entries on a posting status, so when several codeless sheet rows carry the same name the entry cannot be tied to one of them: every candidate row is printed with a `?` (`sheet rows 57/61?`). Never prints the name itself."""
    pending: dict = {}
    for row in rows:
        if str(row.get("guard_code") or "").strip() in ("", "-", "—") and row.get("_sheet_row"):
            pending.setdefault(str(row.get("name") or "").strip().lower(), []).append(row["_sheet_row"])
    labels = []
    for p in entries:
        if p.get("guard_code"):
            labels.append(str(p["guard_code"]))
        elif p.get("employee_id"):
            labels.append(f"employee {p['employee_id']}")
        else:
            hits = pending.get(str(p.get("name") or "").strip().lower())
            if not hits:
                labels.append("unmatched, no code")
            elif len(hits) == 1:
                labels.append(f"sheet row {hits[0]}")
            else:
                labels.append("sheet rows " + "/".join(str(h) for h in hits) + "?")
    return labels


def drop_name_code_conflicts_from_db(rows: list[dict], url: str, key: str,
                                     chunk_size: int | None = None,
                                     trace: list | None = None) -> list[dict]:
    """Drop sheet rows whose matched employee is a completely different person.

    "Matched" follows the RPC: the row's own guard code, else the employee holding
    the HIGHEST of the row's Previous Guard Codes (#1819).

    The rule + the port of the app-side comparison live in
    `scripts/reseed_name_code_guard.py` (CARRY-FORWARD module — keep the import
    on every round's edit). This wrapper only supplies the DB side
    (`fetch_name_by_code`: one paged read).

    With `chunk_size` (the chunked runner, #1828) the rows are judged by
    `drop_chunked_name_code_conflicts`, which simulates the chunks so a code an
    EARLIER chunk of this sheet creates or re-codes counts as a holder for the later
    ones (`trace` receives the simulated index after each chunk); it also holds back
    every row of the sheet that reaches one employee by one previous code (#487, #504). Without it
    every row is judged against the one DB snapshot, as before.

    Runs BEFORE `suppress_stale_exit_dates` so a mis-coded row is gone before
    anything else reasons about the employee it wrongly resolved to.
    """
    name_by_code, all_names = fetch_name_by_code(url, key)
    rows_before = list(rows)
    if chunk_size is None:
        dropped = drop_name_code_conflicts(rows, name_by_code)
    else:
        dropped = drop_chunked_name_code_conflicts(rows, name_by_code, chunk_size, all_names, trace)
    tag_sheet_rows(dropped, rows_before)
    report_name_code_conflicts(dropped)
    return dropped


def report_name() -> str:
    """The round's report file name, dated by the sheet's export day (XLSX_PATH must be set)."""
    return _export_date() + REPORT_SUFFIX


def _export_date() -> str:
    """The date this export was taken, from the dated filename (YYYY-MM-DD-...).

    Falls back to the file's mtime if the name is ever renamed off-convention —
    the guard below must never crash the run just because a file was renamed.
    """
    m = re.match(r"(\d{4}-\d{2}-\d{2})", XLSX_PATH.name)
    if m:
        return m.group(1)
    return dt.date.fromtimestamp(XLSX_PATH.stat().st_mtime).isoformat()


# The non-login system actor (lib/system-actor.ts SYSTEM_ACTOR_ID) and the movement types a system-filed RETURN to
# duty is written as (lib/movements/system-filed.ts SYSTEM_FILED_RETURN_TYPES). KEEP IN SYNC with those two files.
SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-0000000005a5"
SYSTEM_FILED_AO_TYPES = ("assignment_order", "on_duty_borrowed")


def is_system_filed_ao(m: dict) -> bool:
    """True for an assignment_order / on_duty_borrowed row the system actor filed: the roster import's own
    "returned to duty" rows and the stale-leave sweep's AOs. Bookkeeping, not an order a person issued.
    A row with no submitter (NULL) is NOT system-filed."""
    return m.get("submitted_by") == SYSTEM_ACTOR_ID and m.get("movement_type") in SYSTEM_FILED_AO_TYPES


def fetch_employee_index(url: str, key: str, rpc_order: bool = False) -> tuple[dict[str, dict], dict[str, dict]]:
    """Every employee keyed two ways, for the RPC's match cascade (code, then full_name).

    Returns (by_code, by_name); each value carries id, guard_code, full_name,
    detachment_id and status. Read-only.

    `rpc_order` False (default) keeps order=id, so a duplicate name resolves to the lowest id.
    True orders by created_at then id, so `by_name` holds the OLDEST employee per name, the
    one the RPC's name step picks (`ORDER BY e.created_at ASC`). Every caller that mirrors the
    RPC match (the unconfirmed-alias listing, `suppress_stale_exit_dates`,
    `suppress_app_reassigned_detachments`; #1804) passes True and matches with `match_employee`.
    """
    order = "created_at,id" if rpc_order else "id"
    by_code: dict[str, dict] = {}
    by_name: dict[str, dict] = {}
    off = 0
    while True:
        page = http_get(url, key,
                        f"employees?select=id,guard_code,full_name,detachment_id,status,created_at,is_placeholder&order={order}"
                        f"&limit=1000&offset={off}")
        for e in page:
            if e.get("guard_code"):
                by_code[str(e["guard_code"]).strip()] = e
            if e.get("full_name") and not (e.get("is_placeholder") and not e.get("guard_code")):  # the RPC's name step never matches an OPEN DMC placeholder (no guard code)
                by_name.setdefault(e["full_name"].strip().lower(), e)
        if len(page) < 1000:
            break
        off += 1000
    return by_code, by_name


def list_unconfirmed_alias_moves(rows: list[dict], dets: list[dict], url: str, key: str) -> list[dict]:
    """Active guards this run would move (or newly place) through an UNCONFIRMED alias.

    WHY (PR #1800 review R1-F2): the four 2026-11-05 aliases in detachment_aliases.py were
    added without checking where each guard sits today, and the sheet is master, so a wrong
    alias silently re-pins an active guard. The RPC counts that only as +1 in
    `detach_moved` among the usual few dozen moves. This names each guard so someone can
    check the placement BEFORE --apply. Read-only. Call it AFTER BOTH
    `suppress_app_reassigned_detachments` (a suppressed row has no detachment_id left to
    move) and `suppress_stale_exit_dates` (it clears a stale terminal status, so the guard stays
    active and the RPC moves him; before it the listing would skip him as offboarded; PR #1800
    R2-B1). Both only touch the row's status / exit dates / detachment_id, so nothing after them
    changes what this lists. CARRY-FORWARD: keep this function AND its call in `main()` AND the chunked runner.
    """
    if not any(r.get("_alias_key") for r in rows):
        return []                                       # nothing resolved via an unconfirmed alias
    by_code, by_name = fetch_employee_index(url, key, rpc_order=True)
    names = {str(d["id"]): d["name"] for d in dets}
    moves = []
    for row in rows:                                    # one row at a time: the move carries the row that qualified, not the first row with the same code + name
        for m in unconfirmed_alias_moves([row], by_code, by_name, names):
            m["sheet_row"] = row.get("_sheet_row")
            moves.append(m)
    print_unconfirmed_alias_moves(moves)
    return moves


def print_unconfirmed_alias_moves(moves: list[dict]) -> None:
    title = "Moves through unconfirmed aliases — confirm placement before apply"
    if not moves:
        print(f"\n{title}: none")
        return
    print(f"\n⚠ {title}: {len(moves)} active guard(s)")
    print("  The sheet names a detachment that only an UNCONFIRMED alias (detachment_aliases.py,"
          " UNCONFIRMED_ALIAS_KEYS) maps to the target below; --apply would write it.")
    for m in moves:
        print(f"    {who(m['guard_code'], m.get('sheet_row'))}: {m['kind']:9} "
              f"{m['from_detachment']} -> {m['to_detachment']}   (alias: {m['alias_key']})")


def suppress_app_reassigned_detachments(rows: list[dict], url: str, key: str) -> list[dict]:
    """Don't let a stale sheet undo a reassignment the app made after the export.

    THE DEFECT (found 2026-08-13, 50 guards about to be reverted)
    -------------------------------------------------------------
    `employees.detachment_id` is sheet-is-master: the RPC writes
    `COALESCE(i.detachment_id, e.detachment_id)`, so whenever the export names a
    detachment it overwrites whatever the DB holds. That is correct for the
    normal case — Glide is where the office records placements.

    But the app now moves guards too. The misfiled-guards report
    (`/dashboard/admin/anomalies/misfiled-guards`) files a real Assignment Order
    to move a guard's home to the store they actually sound off at. Glide does
    not learn about it. So the next reseed reads the OLD store from the sheet and
    silently reverts the reassignment — the guard reappears on the drift report,
    and the reassignment work has to be redone every round, forever.

    THE RULE
    --------
    An Assignment Order filed AFTER the export was taken is newer information
    than the export. If a guard's CURRENT detachment was set by such an AO, and
    the sheet disagrees, the sheet is describing a placement the app has already
    superseded. So the row's `detachment_id` is dropped (set to None, which the
    RPC's COALESCE reads as "no change"), every other field on the row still
    imports, and the row is reported for HR to fix at source in Glide.

    Deliberately narrow, same posture as `suppress_stale_exit_dates`: it fires
    only where the app can PROVE it acted after the export — a dated AO that
    landed on exactly the detachment the guard currently holds. A sheet move with
    no such AO behind it still wins, because that is a real office placement.

    SYSTEM-FILED AOs DO NOT COUNT (Deployment Statistics PR 3, D7d). Since PR 3 the
    roster import files its own "returned to duty" assignment order (or
    on_duty_borrowed row) for every guard it puts back on duty, and the stale-leave
    sweep files one for every overdue leave it closes, both as the non-login system
    actor. Those rows name the detachment the import or the sweep wrote itself; no
    person reassigned anybody. Counting them would make the guard the import just
    returned look "reassigned by the app after the export" and silently refuse the
    office's NEXT genuine move in Glide. `is_system_filed_ao` skips them, so only a
    person's AO can protect a placement.

    Self-correcting: once the office fixes Glide, the next export both agrees with
    the DB (so nothing to protect) and postdates the AO (so the AO no longer
    counts as newer). If the office deliberately moves a guard in Glide AFTER an
    app AO, that later export beats the AO on date and the sheet wins again —
    which is the right answer, and needs no manual un-suppression.

    CARRY-FORWARD: like `suppress_stale_exit_dates` / `drop_codeless_shadow_rows`
    / `drop_name_code_conflicts_from_db`, every round's edit of this script MUST keep
    this function AND its call in `main()` AND in the chunked runner.
    """
    export_date = _export_date()

    # Employees, for the same match cascade the RPC uses (code, prev_codes, then oldest full_name; #1804).
    by_code, by_name = fetch_employee_index(url, key, rpc_order=True)

    # Assignment Orders filed on/after the export date, newest first. A cancelled
    # AO proves nothing — it was undone.
    ao_target: dict[str, str] = {}          # employee_id -> detachment the newest AO set
    off = 0
    while True:
        page = http_get(url, key,
                        "guard_movement_reports?select=guard_id,detachment_id,effective_date,created_at,review_status,"
                        "movement_type,submitted_by"
                        "&movement_type=eq.assignment_order"
                        # created_at is timestamptz: a bare date means midnight in the session zone (UTC = 08:00 Manila),
                        # so pin Manila midnight explicitly ('+' URL-encoded).
                        f"&created_at=gte.{export_date}T00:00:00%2B08:00"
                        "&review_status=neq.cancelled"
                        f"&order=created_at.desc,id.desc&limit=1000&offset={off}")
        for m in page:
            if is_system_filed_ao(m):
                continue                                # bookkeeping AO (import return / leave sweep), not a reassignment
            gid = m.get("guard_id")
            if gid and m.get("detachment_id") and gid not in ao_target:
                ao_target[gid] = m["detachment_id"]     # first seen = newest
        if len(page) < 1000:
            break
        off += 1000

    suppressed: list[dict] = []
    for row in rows:
        sheet_det = row.get("detachment_id")
        if not sheet_det:
            continue
        code = str(row.get("guard_code") or "").strip()
        emp = match_employee(row, by_code, by_name)
        if not emp:
            continue
        current = emp.get("detachment_id")
        if not current or str(sheet_det) == str(current):
            continue                                    # sheet agrees — nothing to protect
        if ao_target.get(emp["id"]) != current:
            continue                                    # no post-export AO put them there
        suppressed.append({"guard_code": code or "—", "name": row.get("name"),
                           "sheet_detachment": str(sheet_det), "kept_detachment": str(current), "sheet_row": row.get("_sheet_row"),
                           # the matched employee's own code / name: the RPC's kept sample is keyed by these, not by the sheet row's (a codeless row, or a prior-code match)
                           "emp_guard_code": emp.get("guard_code"), "emp_name": emp.get("full_name")})
        row["detachment_id"] = None

    if suppressed:
        print(f"\n⚠ SUPPRESSED {len(suppressed)} sheet detachment(s): the app filed an Assignment Order "
              f"for these guards AFTER the {export_date} export, so the sheet is out of date.")
        print("  Their current detachment is KEPT; all other fields on the row still import.")
        print("  → FIX AT SOURCE: update these guards' Current Detachment in Glide.")
        for s in suppressed:
            print(f"    {who(s['guard_code'], s['sheet_row'])}: the sheet's detachment differs from the app's, which is kept")
    return suppressed


def drop_codeless_shadow_rows(rows: list[dict]) -> list[dict]:
    """Drop a CODELESS sheet row when a CODED row for the same person exists.

    THE DEFECT
    ----------
    The export can carry a SECOND row for someone who already has a coded row —
    an older stint Glide never retired. The sheet then holds BOTH:

        coded     '<code>'  hired D3  exited D4   <- current stint
        codeless  (none)    hired D1  exited D2   <- older stint   (D1 < D2 < D3)

    `dedupe()` does not collapse them: its same-name merge only fires when TWO
    OR MORE rows in the group carry a guard code (`if len(codes) > 1`), and here
    only one does. So both rows survive into the payload, and the codeless one
    resolves onto the SAME employee through the RPC's full_name fallback — then
    overwrites the coded row's start_date/end_date with the older stint's.

    The result flip-flops from round to round depending on which row the RPC
    wrote last, and leaves `employees` disagreeing with the guard's own
    episode, which correctly records the current stint.

    The coded row is the identity-bearing one (the code is what biometrics, DTR
    and movements reconcile against), so the codeless shadow is dropped and
    reported. Note this is NOT the same guard as the existing codeless-unmatched
    guard in the chunked runner: that one drops codeless rows with NO name match
    (they would INSERT a duplicate); this one drops codeless rows whose name
    match is a person the sheet ALREADY describes under a code.

    Keep this call when editing this script for a new round, like
    `is_junk_row` / `suppress_stale_exit_dates` / the alias resolver.
    """
    coded_names = {r["name"].strip().lower() for r in rows
                   if r["guard_code"] and r["name"]}
    shadows = [r for r in rows
               if not r["guard_code"] and r["name"]
               and r["name"].strip().lower() in coded_names]
    if not shadows:
        return []
    shadow_ids = {id(r) for r in shadows}
    rows[:] = [r for r in rows if id(r) not in shadow_ids]
    print(f"\n⚠ SKIPPED {len(shadows)} codeless row(s) shadowing a CODED row for the same "
          f"person — an older stint duplicated in the export.")
    print("  The coded row is kept and imports normally; the shadow would have overwritten "
          "its employment dates.")
    print("  → FIX AT SOURCE: delete these duplicate rows in Glide.")
    for s in shadows:
        print(f"    {who(None, s.get('_sheet_row'))}: status={s['status'] or '—'}")
    return shadows


def _row_to_json(r: dict) -> dict:
    out: dict = {}
    for k, v in r.items():
        if k.startswith("_"):
            continue                                    # importer-side tag (e.g. _alias_key); never sent to the RPC
        if v is None:
            out[k] = ""
        elif isinstance(v, dt.date):
            out[k] = v.isoformat()
        elif isinstance(v, list):
            out[k] = v
        else:
            out[k] = v
    return out


def call_rpc(url: str, key: str, payload_rows: list[dict], apply: bool,
             export_day: str | None = None, import_run_id: int | None = None) -> dict:
    """An apply needs both `export_day` (the sheet's export day) and `import_run_id` (the open import run): the RPC refuses it otherwise (22023)."""
    args: dict = {"payload": payload_rows, "p_apply": apply}
    if export_day is not None:
        args["p_export_day"] = export_day
    if import_run_id is not None:
        args["p_import_run_id"] = import_run_id
    body = json.dumps(args).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/_reseed_employees_run",
        data=body, method="POST",
        headers={
            "Content-Type": "application/json",
            "apikey": key, "Authorization": f"Bearer {key}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"RPC HTTP {e.code}: {err}") from None


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def main() -> int:
    ap = argparse.ArgumentParser()
    add_sheet_args(ap)
    ap.add_argument("--apply", action="store_true",
                    help="REFUSED here — apply via reseed_run_chunked.py --apply")
    args = ap.parse_args()

    # SAFETY GUARD (2026-09-22): this module's main() is the DRY-RUN reporter, not
    # an apply path. It is missing three steps the chunked runner performs before
    # the RPC, each of which silently damages live data if skipped:
    #
    #   1. net_worth-zero protection — the export's 0 means "no fresh data this
    #      round", not "genuinely zero". ~33 guards per round carry a real positive
    #      declaration that a raw apply overwrites with 0 (owner decision 2026-07-03).
    #   2. codeless-unmatched drop — a codeless sheet row that misses the RPC's exact
    #      lower(trim(full_name)) match is INSERTED, duplicating an existing person
    #      (the "Valdor, Kemin  B." double-space case recurs every round). main()
    #      below only *reports* codeless rows; it does not drop the unmatched ones.
    #   3. the stale-leave sweep (close_stale_leave_returns) — without it, guards
    #      flipped back to on_duty with a lapsed leave show as AWOL (Unverified).
    #
    # It would also send the payload as one ~7.6 MB POST, which hangs the REST
    # gateway. Refuse rather than let a later round follow the old header.
    if args.apply:
        print(
            "REFUSED: this module cannot apply — it lacks the net_worth-zero "
            "protection, the codeless-unmatched drop and the stale-leave sweep.\n"
            "Apply with the chunked runner instead:\n"
            "    python3 scripts/reseed_run_chunked.py --sheet PATH --apply",
            file=sys.stderr,
        )
        return 2

    global XLSX_PATH, REPORT_PATH
    XLSX_PATH = require_sheet(args.sheet)  # the report's name carries the sheet's export day
    XLSX_PATH, REPORT_PATH = resolve_paths(args.sheet, args.report_dir, report_name())
    env = load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local", file=sys.stderr)
        return 1

    print("Fetching detachments ...")
    dets = http_get_all(url, key, "detachments?select=id,name,status&order=id")
    resolver = DetachmentResolver(dets)
    print(f"  {len(dets)} detachments")

    print(f"Loading {XLSX_PATH.name} ...")
    raw_rows = load_rows(resolver)
    print(f"  parsed {len(raw_rows)} rows")
    print(f"  detachment resolve: exact={resolver.matched_exact} "
          f"strip={resolver.matched_strip} alias={resolver.matched_alias} "
          f"redirect={resolver.matched_redirect} "
          f"none/blank={resolver.none_or_blank} "
          f"unmatched={sum(resolver.unmatched.values())} ({len(resolver.unmatched)} distinct names)")

    rows, skipped_same_code, merged_same_name, kept_namesakes = dedupe(raw_rows)
    print(f"  after dedup: {len(rows)}  (skipped same-code {len(skipped_same_code)}, "
          f"merged same-name {len(merged_same_name)}, kept namesakes {len(kept_namesakes)})")

    # A codeless duplicate of a person the sheet also lists under a code would
    # name-match onto that same employee and overwrite their employment dates
    # with an older stint's. Drop it — dedupe() can't, it only merges rows that
    # both carry codes.
    shadow_codeless = drop_codeless_shadow_rows(rows)

    # Sheet rows carrying no usable guard code — blank, or the literal string
    # "Unknown", which parse_code maps to NULL. These can never match by code.
    # This standalone dry run still counts one that misses on name as an insert
    # (guard_code NULL), but the chunked runner, the only apply path, SKIPS it;
    # the 2026-07-27 round inserted two such people without saying so. The
    # code is the identity key biometrics / DTR / movements reconcile against,
    # so a codeless row is a person nothing downstream can attribute work to.
    #
    # It is NOT auto-assignable: the sheet has no code to read (invariant #16
    # forbids inventing one from an external source), and minting the next
    # sequential code would be wrong anyway — codes track hire order, and these
    # are usually old records (the 2026-07-27 pair were hired 2015 and 2018).
    # So: report loudly, let HR supply the real code.
    codeless = [r for r in rows if not r["guard_code"]]
    if codeless:
        print(f"\n⚠ {len(codeless)} sheet row(s) have NO guard code "
              f"(blank or 'Unknown') — any that miss on name are counted as inserts here "
              f"but SKIPPED by the chunked runner (the only apply path):")
        for r in codeless[:25]:
            print(f"    {who(None, r.get('_sheet_row'))}: status={r.get('status') or '—'}")
        if len(codeless) > 25:
            print(f"    … and {len(codeless) - 25} more")

    # A guard code that resolves to a completely different person is a mistyped
    # code, not a rename — importing it would overwrite that employee's record
    # with another guard's data. Drop before the exit-date step, so the stale-exit
    # logic never reasons about a wrongly-resolved employee.
    name_code_conflicts = drop_name_code_conflicts_from_db(rows, url, key, chunk_size=CHUNK)

    # An Assignment Order filed after the export beats the sheet: the misfiled-
    # guards report moves a guard's home in-app, Glide never learns, and without
    # this the next reseed silently reverts every such reassignment.
    app_reassigns = suppress_app_reassigned_detachments(rows, url, key)

    # A sheet exit date older than the guard's current episode describes a prior
    # stint (returned guard, Glide never told). Dropping it here keeps a single
    # stale row from aborting the whole chunk on `episodes_dates_sane`.
    stale_exits = suppress_stale_exit_dates(rows, url, key)

    # Guards a still-unconfirmed alias would move: name them, so the dry run cannot hide them
    # inside the detach_moved count (detachment_aliases.UNCONFIRMED_ALIAS_KEYS). AFTER the
    # stale-exit sweep: it can turn a "resigned" row active, and the listing reads the final status.
    unconfirmed_moves = list_unconfirmed_alias_moves(rows, dets, url, key)

    payload = [_row_to_json(r) for r in rows]
    body_size = sum(len(json.dumps(r)) for r in payload)
    print(f"Payload: {len(payload)} rows, {body_size/1024:.1f} KB")

    mode = "APPLY (LIVE)" if args.apply else "DRY RUN"
    print(f"\nCalling _reseed_employees_run  [{mode}] ...")
    result = call_rpc(url, key, payload, args.apply, export_day=_export_date())

    match = result.get("match", {})
    changes = result.get("changes", {})
    post = result.get("post") or {}
    trans = result.get("status_transitions", [])
    samples = result.get("samples", {})

    code_supp = result.get("name_code_suppressed", 0)

    # expired-licence duty block (20261227100100): the complete list of people put on duty with an expired / missing licence; .get() so an older RPC still prints
    lic_blocked = result.get("licence_blocked_on_duty") or []
    print("\n=== BLOCKED LICENCE PUT ON DUTY ===")
    print(f"  {len(lic_blocked)} person(s) expired / no licence date, on a posted status (never skipped; HR must fix the date)")
    for p, label in zip(lic_blocked, licence_entry_labels(lic_blocked, rows)):
        print(f"  {label:12} {p.get('employee_type') or '-':10} {p.get('state') or '-':8} licence expired / no date")

    # confirmed-details protection (20261231300000): .get() so an older RPC still prints
    prot = result.get("protected_by_confirmation") or {}
    print("\n=== PROTECTED BY GUARD CONFIRMATION ===")
    if result.get("export_day_missing"):
        print("!!! EXPORT DAY MISSING - nothing protected")
    print("  protected by guard confirmation: " + " · ".join(f"{label} {prot.get(k, 0)}" for k, label in PROTECTED_COUNTS))
    print(f"  old-site conflicts (duplicate rows whose raw cells differ): {(result.get('old_site_conflicts') or {}).get('employees', 0)}")
    for p in (samples.get("protected") or []):
        print(f"    {p.get('guard_code') or '-':12} {', '.join(p.get('fields') or [])}")

    print("\nMatch cascade:")
    for k in ("direct", "prev_code", "name", "inserted"):
        print(f"  {k:10} {match.get(k, 0)}")
    print(f"  guard_code rewrites suppressed (name-match, invariant #16): {code_supp}")

    print("\nWould change (sheet differs from DB, matched rows):")
    order = ["status", "detachment", "detach_newly_set", "detach_moved", "gender",
             "civil_status", "religion", "birth_date", "educational_attainment",
             "contact_number", "email", "sss_number", "bir_tin", "philhealth_prn",
             "atm_number", "net_worth", "start_date", "end_date", "height"]
    for k in order:
        if k in changes:
            print(f"  {k:22} {changes[k]}")
    # Any counter the RPC grew that this script predates — never silently drop one.
    for k in sorted(set(changes) - set(order) - {"matched"}):
        print(f"  {k:22} {changes[k]}  (new)")

    ins_exit = result.get("exit_date_on_insert")
    if ins_exit:
        print(f"\nNew guards inserted WITH a resolved exit date: {ins_exit}")

    exit_samples = samples.get("exit_date") or []
    if exit_samples:
        print("\nExit-date corrections (largest drift first):")
        for s in exit_samples:
            off = s.get("days_off")
            drift = "was NULL" if off is None else f"{off:+d}d"
            print(f"  {str(s.get('guard_code')):>8} "
                  f"{str(s.get('status')):16} {str(s.get('old')):>10} -> "
                  f"{str(s.get('new')):>10}  ({drift})")

    print("\nTop status transitions (old -> new):")
    for t in trans[:15]:
        print(f"  {str(t.get('from')):24} -> {str(t.get('to')):20} {t.get('n')}")

    # Prior-code marker episodes minted by this run (prospective on a dry run).
    # Non-zero is healthy: it is the reseed keeping previous_guard_codes
    # derivable from episodes instead of letting it drift. .get() so a result
    # from an older RPC without the key still prints.
    print(f"\nPrior-code markers minted: {result.get('prior_code_markers', '-')} "
          f"(arrays resynced: {result.get('prior_code_resyncs', '-')})")

    if post:
        print("\nPost-import DB state:")
        for k in ("total_guards", "with_detachment", "with_atm", "with_prev_codes", "with_sss", "with_gender"):
            print(f"  {k:18} {post.get(k)}")
        # Both should read 0. Non-zero means some path is still writing
        # previous_guard_codes without a backing marker episode (or behind the
        # sync trigger's back) — see the unbacked-prior-codes anomaly.
        for k in ("prior_code_orphans", "prior_code_underived"):
            print(f"  {k:18} {post.get(k, '-')}")

    report_path = write_report(
        raw_count=len(raw_rows), survivor_count=len(rows),
        skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
        kept_namesakes=kept_namesakes,
        resolver=resolver, match=match, changes=changes, trans=trans,
        samples=samples, post=post, applied=bool(result.get("applied")),
        code_supp=code_supp, codeless=codeless,
        markers=result.get("prior_code_markers"), stale_exits=stale_exits,
        name_code_conflicts=name_code_conflicts, app_reassigns=app_reassigns,
        unconfirmed_moves=unconfirmed_moves,
    )
    print(f"\nWrote ship report -> {report_path}")
    if not args.apply:
        print("\nDRY RUN only — no rows were modified. To commit, run scripts/reseed_run_chunked.py with --apply (this module cannot apply).")
    return 0


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------


def _esc(s) -> str:
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def render_unconfirmed_moves(moves) -> str:
    """The "Moves through unconfirmed aliases" body.

    `moves` None means the caller did NOT compute the listing (e.g. a ship report written after
    the apply, when the guards already sit at the target and it cannot be recomputed): say so
    instead of asserting "None" (PR #1800 R2-F1, same trap as the codeless section). An empty
    list is a real result: the listing ran and found nothing.
    """
    if moves is None:
        return ('<details><summary>Not computed in this report — see the pre-apply dry run.</summary>\n'
                '<div class="sub">This report was written without the listing of guards moved through an '
                'unconfirmed alias, so it cannot say there were none. The dry run before the apply prints it '
                '("Moves through unconfirmed aliases").</div>\n</details>')
    rows = "".join(
        f"<tr><td>{_esc(m.get('guard_code'))}</td><td>{_esc(m.get('name'))}</td><td>{_esc(m.get('kind'))}</td>"
        f"<td>{_esc(m.get('from_detachment'))}</td><td>{_esc(m.get('to_detachment'))}</td></tr>"
        for m in moves
    ) or '<tr><td colspan="5" class="muted">None — no active guard was moved through an unconfirmed alias.</td></tr>'
    return f"""<details {"open" if moves else ""}><summary>{len(moves)} active guard(s) whose detachment changed (or was newly set, or a new guard was placed) because the sheet name resolved through an alias nobody has checked against the guard's current placement.</summary>
<div class="sub">The aliases in <code>UNCONFIRMED_ALIAS_KEYS</code> (<code>scripts/detachment_aliases.py</code>) were added on the owner's OK without confirming where each guard sits today. The sheet is master, so a wrong alias re-pins the guard at apply; the RPC counts that only inside <b>detachment moved</b> (a new guard only inside <b>inserts</b>). Check each placement before applying: if the target is right, remove the key from the unconfirmed set; if not, drop the alias.</div>
<table><thead><tr><th>Code</th><th>Name</th><th>Change</th><th>From</th><th>To (via alias)</th></tr></thead><tbody>{rows}</tbody></table>
</details>"""


def write_report(*, raw_count, survivor_count, skipped_same_code, merged_same_name, kept_namesakes=(),
                 resolver: DetachmentResolver, match, changes, trans, samples, post, applied,
                 code_supp=0, codeless=(), markers=None, stale_exits=(),
                 name_code_conflicts=(), app_reassigns=(), unconfirmed_moves=None):
    css = """
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
             max-width: 1000px; margin: 24px auto; padding: 0 16px; color: #1f2937; }
      h1 { font-size: 24px; margin: 0 0 4px; }
      h2 { font-size: 18px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 1px solid #e5e7eb; }
      .sub { color: #6b7280; font-size: 13px; margin-bottom: 24px; }
      .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin: 12px 0; }
      .stat { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; }
      .stat .lbl { font-size: 12px; color: #6b7280; text-transform: uppercase; letter-spacing: .04em; }
      .stat .val { font-size: 22px; font-weight: 600; margin-top: 4px; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; margin: 8px 0; }
      th, td { padding: 6px 10px; border-bottom: 1px solid #f3f4f6; text-align: left; }
      th { background: #f9fafb; font-weight: 600; }
      .pill { display: inline-block; padding: 2px 10px; border-radius: 10px; font-size: 12px; font-weight: 600; }
      .pill-live { background: #d1fae5; color: #065f46; }
      .pill-dry { background: #fef3c7; color: #92400e; }
      .muted { color: #9ca3af; }
      details { margin: 8px 0; }
      summary { cursor: pointer; font-weight: 600; color: #374151; padding: 6px 0; }
      code { background:#f3f4f6; padding:1px 5px; border-radius:4px; }
    """

    def stat(lbl, val):
        return f'<div class="stat"><div class="lbl">{lbl}</div><div class="val">{val}</div></div>'

    codeless_note = ("were SKIPPED by the chunked runner, never inserted without a code." if applied else
                     "are counted as inserts by this standalone dry run, but the chunked runner (the only apply path) "
                     "SKIPS them, so none is inserted without a code.")
    mode_pill = ('<span class="pill pill-live">APPLIED (LIVE)</span>' if applied
                 else '<span class="pill pill-dry">DRY RUN — no writes</span>')

    # change rows
    change_order = [
        ("status", "Status"), ("detachment", "Detachment (any change)"),
        ("detach_newly_set", "…newly assigned"), ("detach_moved", "…moved"),
        ("gender", "Gender"), ("civil_status", "Civil status"), ("religion", "Religion"),
        ("birth_date", "Birth date"), ("educational_attainment", "Education"),
        ("contact_number", "Contact number"), ("email", "Email"),
        ("sss_number", "SSS"), ("bir_tin", "BIR TIN"), ("philhealth_prn", "PhilHealth"),
        ("atm_number", "ATM"), ("net_worth", "Net worth"), ("start_date", "Start date"),
        ("height", "Height"),
    ]
    change_rows = "".join(
        f"<tr><td>{lbl}</td><td>{changes.get(k, 0)}</td></tr>" for k, lbl in change_order
    )

    trans_rows = "".join(
        f"<tr><td>{_esc(t.get('from'))}</td><td>{_esc(t.get('to'))}</td><td>{t.get('n')}</td></tr>"
        for t in trans
    ) or '<tr><td colspan="3" class="muted">None.</td></tr>'

    samp_stat = samples.get("status", []) if samples else []
    samp_det = samples.get("detachment", []) if samples else []
    samp_stat_rows = "".join(
        f"<tr><td>{_esc(s.get('guard_code'))}</td><td>{_esc(s.get('name'))}</td>"
        f"<td>{_esc(s.get('old'))}</td><td>{_esc(s.get('new'))}</td></tr>" for s in samp_stat
    ) or '<tr><td colspan="4" class="muted">None.</td></tr>'
    samp_det_rows = "".join(
        f"<tr><td>{_esc(s.get('guard_code'))}</td><td>{_esc(s.get('name'))}</td>"
        f"<td>{_esc(s.get('old'))}</td><td>{_esc(s.get('new'))}</td></tr>" for s in samp_det
    ) or '<tr><td colspan="4" class="muted">None.</td></tr>'

    samp_code = samples.get("code_suppressed", []) if samples else []
    code_rows = "".join(
        f"<tr><td>{_esc(s.get('db_code'))}</td><td>{_esc(s.get('sheet_code'))}</td><td>{_esc(s.get('name'))}</td></tr>"
        for s in samp_code
    ) or ('<tr><td colspan="3" class="muted">Not captured in this report — the count above is from the apply; '
          'this run records only the count; the individual guards were not captured.</td></tr>' if code_supp
          else '<tr><td colspan="3" class="muted">None.</td></tr>')

    stale_exit_rows = "".join(
        f"<tr><td>{_esc(s.get('guard_code'))}</td><td>{_esc(s.get('name'))}</td>"
        f"<td>{_esc(s.get('status'))}</td><td>{_esc(s.get('exit_date'))}</td>"
        f"<td>{_esc(s.get('episode_start'))}</td></tr>"
        for s in stale_exits
    ) or '<tr><td colspan="5" class="muted">None — no sheet exit date predated a current episode.</td></tr>'

    app_reassign_rows = "".join(
        f"<tr><td>{_esc(s.get('guard_code'))}</td><td>{_esc(s.get('name'))}</td>"
        f"<td>{_esc(s.get('sheet_detachment'))}</td><td>{_esc(s.get('kept_detachment'))}</td></tr>"
        for s in app_reassigns
    ) or '<tr><td colspan="4" class="muted">None — no in-app reassignment was newer than this export.</td></tr>'

    unconfirmed_moves_html = render_unconfirmed_moves(unconfirmed_moves)

    shared_prev = [d for d in name_code_conflicts if d.get('matched_by') == 'prev_code_shared']
    name_code_conflicts = [d for d in name_code_conflicts if d.get('matched_by') != 'prev_code_shared']
    shared_prev_html = "" if not shared_prev else (
        f"<details open><summary>{len(shared_prev)} row(s) held back: {_held_heading(shared_prev)} — NOT imported at all.</summary>"
        "<div class=\"sub\"><b>Fix at source in Glide</b> — correct the Previous Guard Code on the wrong row.</div>"
        "<table><thead><tr><th>Sheet code</th><th>Sheet name</th><th>Why</th><th>Sheet status</th></tr></thead><tbody>"
        + "".join(
            f"<tr><td>{_esc(d.get('guard_code'))}</td><td>{_esc(d.get('sheet_name'))}</td>"
            f"<td>{_esc(_held_why(d))}</td><td>{_esc(d.get('status'))}</td></tr>"
            for d in shared_prev
        )
        + "</tbody></table></details>")

    name_code_conflict_rows = "".join(
        f"<tr><td>{_esc(d.get('guard_code'))}</td><td>{_esc(d.get('sheet_name'))}</td>"
        f"<td>{_esc(d.get('db_name'))}"
        + (f" <span class=\"muted\">(via previous code {_esc(d.get('matched_code'))}, given by a held-back row of this same sheet)</span>"
           if d.get('from_held_row') else
           f" <span class=\"muted\">(via previous code {_esc(d.get('matched_code'))})</span>"
           if d.get('matched_by') == 'prev_code' else
           f" <span class=\"muted\">(via previous code {_esc(d.get('matched_code'))}, held by a row of this same sheet)</span>"
           if d.get('matched_by') == 'prev_code_sheet' else "")
        + f"</td><td>{_esc(d.get('status'))}</td></tr>"
        for d in name_code_conflicts
    ) or '<tr><td colspan="4" class="muted">None — every coded row named the guard that code belongs to.</td></tr>'

    unmatched_rows = "".join(
        f"<tr><td>{c}</td><td>{_esc(name)}</td></tr>"
        for name, c in resolver.unmatched.most_common()
    ) or '<tr><td colspan="2" class="muted">None — every detachment name resolved.</td></tr>'

    same_code_rows = "".join(
        f"<tr><td>{_esc(r['guard_code'])}</td><td>{_esc(r['name'])}</td><td>{_esc(r['status'])}</td></tr>"
        for r in skipped_same_code[:300]
    ) or '<tr><td colspan="3" class="muted">None.</td></tr>'

    merged_rows = "".join(
        f"<tr><td>{_esc(m['kept'])}</td><td>{_esc(m['dropped'])}</td><td>{_esc(m['name'])}</td></tr>"
        for m in merged_same_name[:300]
    ) or '<tr><td colspan="3" class="muted">None.</td></tr>'

    namesake_rows = "".join(
        f"<tr><td>{_esc(k['name'])}</td><td>{_esc(', '.join(k['codes']))}</td><td>{_esc(k['employees'])}</td>"
        f"<td>{_esc('; '.join(h['code'] + ' (' + h['reason'] + ')' for h in k.get('held_back', [])) or '—')}</td></tr>"
        for k in list(kept_namesakes)[:300]
    ) or '<tr><td colspan="4" class="muted">None.</td></tr>'

    codeless_rows = "".join(
        f"<tr><td>{_esc(r.get('name'))}</td><td>{_esc(r.get('status') or '—')}</td>"
        f"<td>{_esc(r.get('date_hired') or '—')}</td></tr>"
        for r in list(codeless)[:300]
    ) or '<tr><td colspan="3" class="muted">None — every sheet row carried a guard code.</td></tr>'

    det_total = (resolver.matched_exact + resolver.matched_strip
                 + resolver.matched_alias + resolver.matched_redirect)
    det_unmatched = sum(resolver.unmatched.values())

    post_block = ""
    if post:
        post_block = f"""
<h2>Post-import DB state</h2>
<div class="grid">
  {stat("Total guards", post.get("total_guards"))}
  {stat("With detachment", post.get("with_detachment"))}
  {stat("With ATM", post.get("with_atm"))}
  {stat("With prev codes", post.get("with_prev_codes"))}
  {stat("Prior-code markers minted", markers if markers is not None else "-")}
  {stat("Unbacked prior codes", post.get("prior_code_orphans", "-"))}
  {stat("Underived prior codes", post.get("prior_code_underived", "-"))}
</div>
<div class="sub">Both prior-code figures should read 0 — non-zero means a path is writing
previous_guard_codes without a backing marker episode; see the unbacked-prior-codes anomaly.</div>"""

    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Guard Roster Reseed v2 — {_export_date()}</title>
<style>{css}</style></head><body>
<h1>Guard Roster Reseed v2 — Ship Report {mode_pill}</h1>
<div class="sub">Source: {_esc(XLSX_PATH.name)} &middot; Run: {dt.datetime.now().isoformat(timespec='seconds')} &middot;
Policy: <b>sheet is the master</b> (xls wins per-field; addresses protected) &middot; detachment placement synced</div>

<h2>Run summary</h2>
<div class="grid">
  {stat("Raw rows in xls", raw_count)}
  {stat("After dedup", survivor_count)}
  {stat("Skipped (same code, diff names)", len(skipped_same_code))}
  {stat("Merged (same name, diff codes)", len(merged_same_name))}
  {stat("Kept apart (namesakes)", len(kept_namesakes))}
  {stat("Held back (same name, see reason)", sum(len(k.get('held_back', [])) for k in kept_namesakes))}
  {stat("Held back (shared previous code)", len(shared_prev))}
</div>

<h2>Match cascade</h2>
<div class="grid">
  {stat("Matched by code", match.get("direct", 0))}
  {stat("Matched by prev code", match.get("prev_code", 0))}
  {stat("Matched by name", match.get("name", 0))}
  {stat("New inserts", match.get("inserted", 0))}
</div>

<h2>Detachment sync</h2>
<div class="grid">
  {stat("Resolved (exact)", resolver.matched_exact)}
  {stat("Resolved (paren-strip)", resolver.matched_strip)}
  {stat("Resolved (curated alias)", resolver.matched_alias)}
  {stat("Redirected (retired dup)", resolver.matched_redirect)}
  {stat("None / blank in sheet", resolver.none_or_blank)}
  {stat("Unmatched (left as-is)", det_unmatched)}
</div>
<div class="sub">{det_total} of {det_total + det_unmatched} named placements resolved confidently
(detachment names are unique in the DB, so no ambiguous guesses). Unmatched names below are
detachments that don't exist in the app yet — those guards keep their current placement; add the
detachment and re-run (idempotent) to sync them.</div>
<details open><summary>Unmatched detachment names ({len(resolver.unmatched)} distinct, {det_unmatched} guards)</summary>
<table><thead><tr><th>Guards</th><th>Detachment name in sheet</th></tr></thead><tbody>{unmatched_rows}</tbody></table>
</details>

<h2>What {"changed" if applied else "would change"} (sheet ≠ DB, on matched guards)</h2>
<table><thead><tr><th>Field</th><th>Rows</th></tr></thead><tbody>{change_rows}</tbody></table>
<div class="sub">Counts are matched guards where the sheet carries a value that differs from the current DB value.
Under "sheet is master" these are overwritten. Home address is never in this list (protected).</div>

<h2>Status transitions (old → new)</h2>
<table><thead><tr><th>From</th><th>To</th><th>Guards</th></tr></thead><tbody>{trans_rows}</tbody></table>

<h2>Suppressed guard_code rewrites <span class="pill pill-dry">invariant #16</span></h2>
<details {"open" if code_supp else ""}><summary>{code_supp} name-matched guard(s) where the sheet carries a DIFFERENT, unclaimed code — NOT promoted.</summary>
<div class="sub">A pure name match has no lineage proving the sheet's code is the newer one (a prev_code lineage match would). <code>guard_code</code> is the identity key biometrics / DTR / movements reconcile against, and CLAUDE.md invariant #16 says never auto-update it from an external source. The DB code is kept; promote any of these by hand if they are genuine reapplies.</div>
<table><thead><tr><th>DB code (kept)</th><th>Sheet code (ignored)</th><th>Name</th></tr></thead><tbody>{code_rows}</tbody></table>
</details>

<h2>Protected in-app reassignments <span class="pill pill-dry">AO newer than export</span></h2>
<details {"open" if app_reassigns else ""}><summary>{len(app_reassigns)} guard(s) whose sheet detachment was IGNORED because the app moved them after this export was taken.</summary>
<div class="sub"><code>employees.detachment_id</code> is normally sheet-is-master. But the misfiled-guards report files a real
Assignment Order to move a guard's home to the store they actually sound off at, and Glide never learns — so without
this guard the next reseed reads the OLD store from the sheet and silently reverts the reassignment, every round,
forever. An AO filed AFTER the export is newer information than the export, so the app's placement is kept and the
sheet's is dropped for these rows only; every other field still imports. <b>Fix at source in Glide</b> — set their
Current Detachment to the kept one, and this list goes back to empty.</div>
<table><thead><tr><th>Code</th><th>Name</th><th>Sheet wanted (ignored)</th><th>Kept (filed by AO)</th></tr></thead><tbody>{app_reassign_rows}</tbody></table>
</details>

<h2>Moves through unconfirmed aliases <span class="pill pill-dry">confirm placement before apply</span></h2>
{unconfirmed_moves_html}

<h2>Dropped name/code conflicts <span class="pill pill-dry">adjacent-code trap</span></h2>
<details {"open" if name_code_conflicts else ""}><summary>{len(name_code_conflicts)} row(s) whose guard code (or Previous Guard Code) belongs to a DIFFERENT person than the name on that row — NOT imported at all.</summary>
<div class="sub">The match cascade trusts <code>guard_code</code> absolutely — and, when no employee holds the row's code,
the highest of its Previous Guard Codes — so one mistyped digit lands a row on a real but
wrong employee — and because the sheet is master, it would overwrite that person's status, hire date and exit dates
with another guard's data. This is the reseed-side version of the adjacent-code misfile. A differing
SURNAME alone does NOT drop a row (a married name is exactly that shape, and the sheet is master for names); only a
name with nothing at all in common does. <b>Fix at source in Glide</b> — correct the code or the name.</div>
<table><thead><tr><th>Sheet code</th><th>Sheet name</th><th>DB name for that code (or previous code)</th><th>Sheet status</th></tr></thead><tbody>{name_code_conflict_rows}</tbody></table>
</details>
{shared_prev_html}

<h2>Suppressed stale offboardings <span class="pill pill-dry">returned guards</span></h2>
<details {"open" if stale_exits else ""}><summary>{len(stale_exits)} guard(s) whose sheet exit date PREDATES their current employment episode — status and exit date NOT applied.</summary>
<div class="sub">These guards left, then came back — the return was filed in the app as a movement, which opened a fresh
episode. Glide was never told, so the export still carries the ORIGINAL exit. Re-importing that pair would both
violate <code>episodes_dates_sane</code> (an episode cannot end before it starts, which aborts the whole chunk) and
erase a recent, properly filed movement. So the terminal status + exit dates are dropped for these rows only —
every other field still imports. <b>Fix at source in Glide</b>, then the next round syncs them normally.</div>
<table><thead><tr><th>Code</th><th>Name</th><th>Sheet status</th><th>Sheet exit date</th><th>Current episode started</th></tr></thead><tbody>{stale_exit_rows}</tbody></table>
</details>

<h2>Sample changes</h2>
<details open><summary>Status — sample of {len(samp_stat)}</summary>
<table><thead><tr><th>Code</th><th>Name</th><th>Old</th><th>New</th></tr></thead><tbody>{samp_stat_rows}</tbody></table>
</details>
<details open><summary>Detachment moves — sample of {len(samp_det)}</summary>
<table><thead><tr><th>Code</th><th>Name</th><th>From</th><th>To</th></tr></thead><tbody>{samp_det_rows}</tbody></table>
</details>
{post_block}

<h2>No guard code in the sheet <span class="pill pill-dry">needs HR</span></h2>
<details{' open' if codeless else ''}><summary>{len(codeless)} row(s) — Guard Code blank or "Unknown". Any that also miss on name {codeless_note}</summary>
<div class="sub">The code is the identity key biometrics, DTR and movements reconcile against, so a codeless row is a person nothing downstream can attribute work to. It cannot be auto-filled: the sheet has no code to read (invariant #16 forbids taking one from an external source), and minting the next sequential code would misdate them — codes track hire order and these are typically old records. Get the real code from HR, then set it by hand.</div>
<table><thead><tr><th>Name</th><th>Status</th><th>Date hired</th></tr></thead><tbody>{codeless_rows}</tbody></table>
</details>

<h2>Skipped: same code, different names <span class="pill pill-dry">audit</span></h2>
<details><summary>{len(skipped_same_code)} row(s) — same guard_code used by 2+ distinct names in the sheet (data-quality issue). Not written.</summary>
<table><thead><tr><th>Guard Code</th><th>Name</th><th>Status</th></tr></thead><tbody>{same_code_rows}</tbody></table>
</details>

<h2>Merged: same name, different codes <span class="pill pill-live">reapplied</span></h2>
<details><summary>{len(merged_same_name)} row(s) — same person under different codes. Highest code kept; lower archived in previous_guard_codes.</summary>
<table><thead><tr><th>Kept (current)</th><th>Dropped (archived)</th><th>Name</th></tr></thead><tbody>{merged_rows}</tbody></table>
</details>

<h2>Kept apart: same name, codes held by different employees <span class="pill pill-dry">namesakes</span></h2>
<details {"open" if kept_namesakes else ""}><summary>{len(kept_namesakes)} name(s) — the database shows their codes held by 2+ different employees, so the rows were NOT merged: each row updates its own employee, except the rows listed under "Held back".</summary>
<div class="sub"><b>Held back</b> rows are not sent, because the import (which matches by CURRENT code, then by name) could not safely tell which employee each one belongs to. The reason is shown per row: <i>would match by name only</i> (no code of the row is anyone's current code, or it has no code: it would land on the oldest same-name employee); <i>would land on another employee</i> (its previous-code link points at an employee that does not own its sheet code); <i>same target as another row</i> (two rows of the group would update the same employee). Fix those by hand.</div>
<table><thead><tr><th>Name</th><th>Sheet codes</th><th>Employees holding them</th><th>Held back (reason)</th></tr></thead><tbody>{namesake_rows}</tbody></table>
</details>

<h2>Conventions applied</h2>
<ul>
<li><b>Policy:</b> sheet is the master — for matched guards the xls overwrites every imported field when it has a value; a blank cell never nulls existing data.</li>
<li><b>Home address:</b> never overwritten on existing rows (guards may have self-updated). Set on new inserts only.</li>
<li><b>Detachment:</b> synced from "Current Detachment" via confident name match (exact, then trailing-client-paren strip). Unmatched / ambiguous left untouched.</li>
<li><b>Columns mapped by header name</b>, not position — survives the next re-export's column shuffle.</li>
<li><b>Status mappings:</b> <code>awol_permament→awol_permanent</code>, <code>awol_in_process→awol_notice_sent</code>, <code>awol_verified→awol_confirmed</code>, <code>deployed→on_duty</code>.</li>
<li><b>previous_guard_codes:</b> additive union of (existing, sheet "Previous Guard Code", superseded DB code).</li>
</ul>
</body></html>"""

    # A dry run must NEVER land on the canonical deliverable path. The applied
    # report for a round is written once, by the round's ship-report generator (scripts/gen_ship_report.py), and is the
    # durable record of what went to prod — but write_report() targeted the same
    # file, so a later dry run (the ONLY mode this module still has, now that
    # --apply is refused) would silently replace "APPLIED (LIVE)" with
    # "DRY RUN — no writes" and the evidence would be gone with no warning.
    out = REPORT_PATH if applied else REPORT_PATH.with_name(
        REPORT_PATH.stem + "-dryrun" + REPORT_PATH.suffix
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.is_symlink():  # write_text follows it: a planted link could redirect the names into the repo
        raise SystemExit(f"Report file is a symlink ({out}): refusing to write through it - remove it.")
    out.write_text(html, encoding="utf-8")
    return out


if __name__ == "__main__":
    sys.exit(main())
