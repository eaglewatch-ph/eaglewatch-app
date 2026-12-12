#!/usr/bin/env python3
"""
Recover what the export's one-column-left shift cost us.

The Glide export writes the trailing 5-value block (Date Resigned .. ATM
Number) one column left of its headers from 2026-06-03 on. Reading by header
name therefore returned the neighbour's value, with two consequences:

  * `resigned` guards appeared to have NO exit date — their value sits under
    the header "Actual Location Category", which nothing read. ~4,340 resigned
    episodes fell back to the 2026-05-27 bulk-import placeholder end_date, the
    value every Experience surface excludes as "date unknown".
  * ATM numbers stopped updating on 2026-06-03 — the reader took the empty
    "ATM Number" column, so COALESCE always kept the stale value.

See scripts/roster_sheet_columns.py for the defect + the 100%-match evidence.

This script reads every master-sheet export through the corrected mapping and calls
public._apply_roster_shift_backfill(). Dry run unless --apply is passed. The exports are NOT
kept in the repo: pass --sheet PATH (a recomputed .xlsx, or a folder of `*-recomputed.xlsx`
files; repeatable; falls back to $RESEED_SHEET), kept outside the repo.

    /usr/bin/python3 scripts/backfill_roster_shift_2026_07_27.py --sheet PATH            # dry run
    /usr/bin/python3 scripts/backfill_roster_shift_2026_07_27.py --sheet PATH --apply    # commit
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

from openpyxl import load_workbook

_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))
from roster_sheet_columns import resolve_exit_block  # noqa: E402
from reseed_sheet_args import add_sheet_args, require_sheets  # noqa: E402  (--sheet / $RESEED_SHEET)

ROOT = _SCRIPTS_DIR.parent
ENV_FILE = ROOT / ".env.local"
SHEETS: list[Path] = []  # set by main() from --sheet / $RESEED_SHEET; no in-repo default
APPLY = "--apply" in sys.argv

TERMINAL = {"resigned", "dismissed", "backout", "awol_permanent", "deceased"}
STATUS_MAP = {
    "awol_permament": "awol_permanent",
    "awol_in_process": "awol_notice_sent",
    "awol_verified": "awol_confirmed",
    "deployed": "on_duty",
}
# the bulk-import placeholder — mirrors public.is_undated_exit()
EXIT_BACKFILL_DATE = dt.date(2026, 5, 27)
EXIT_BACKFILL_SOURCE = "xls_import"
RUN_DATES = {dt.date(2026, 6, 10), dt.date(2026, 6, 17), dt.date(2026, 7, 1),
             dt.date(2026, 7, 3), dt.date(2026, 7, 9), dt.date(2026, 7, 21)}

_MONTHS = {m.lower(): i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"], start=1)}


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


def http_get_paged(url: str, key: str, path: str, page: int = 1000):
    """PostgREST caps a response at 1000 rows; walk it with Range headers."""
    out, start = [], 0
    while True:
        req = urllib.request.Request(
            f"{url}/rest/v1/{path}",
            headers={"apikey": key, "Authorization": f"Bearer {key}",
                     "Accept": "application/json",
                     "Range-Unit": "items",
                     "Range": f"{start}-{start + page - 1}"},
        )
        with urllib.request.urlopen(req, timeout=180) as resp:
            batch = json.loads(resp.read().decode("utf-8"))
        out.extend(batch)
        if len(batch) < page:
            return out
        start += page


def parse_date(raw):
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
    if m and _MONTHS.get(m.group(1).lower()):
        try:
            return dt.date(int(m.group(3)), _MONTHS[m.group(1).lower()], int(m.group(2)))
        except ValueError:
            return None
    return None


def parse_code(v):
    if v is None:
        return None
    s = str(v).strip()
    return (s[:-2] if s.endswith(".0") else s) or None


def parse_status(v):
    if v is None:
        return None
    s = str(v).strip().lower().replace(" ", "_")
    return STATUS_MAP.get(s, s) or None


def clean(v):
    if v is None:
        return None
    if isinstance(v, dt.datetime):
        return v.date().isoformat()
    return str(v).strip() or None


def normalize_atm(v):
    """Only accept something that actually looks like an account number.

    The sheet carries free text in this column — "No ATM", "none", "-", and
    (before the shift was understood) phone numbers. Writing any of that into
    a payroll field is worse than leaving it blank.
    """
    s = clean(v)
    if not s:
        return None
    digits = re.sub(r"[^0-9]", "", s)
    if len(digits) < 10 or len(digits) != len(s.replace(" ", "").replace("-", "")):
        return None
    return digits


def resolve_exit_date(status, start_date, d_res, d_dis, d_bo, d_awol):
    """Mirror of public._reseed_exit_date() AFTER 20260727215000 (status-first)."""
    if status is None or status not in TERMINAL:
        return None
    own = {"resigned": d_res, "dismissed": d_dis,
           "backout": d_bo, "awol_permanent": d_awol}.get(status)
    rest = [d for d in (d_res, d_dis, d_bo, d_awol) if d]
    d = own or (max(rest) if rest else None)
    if d is None:
        return None
    if start_date is not None and d < start_date:
        return None
    return d


def is_undated_exit(end_date, source):
    return end_date == EXIT_BACKFILL_DATE and source == EXIT_BACKFILL_SOURCE


def scan_sheets():
    """-> by_code: guard_code -> list of (sheet_tag, exit_date|None, atm|None)"""
    by_code: dict[str, list] = {}
    for f in SHEETS:
        tag = f.name[:10]
        wb = load_workbook(str(f), read_only=True, data_only=True)
        s = wb.active
        it = s.iter_rows(min_row=1, values_only=True)
        header = list(next(it))
        data = list(it)
        wb.close()
        idx = {str(h).strip(): i for i, h in enumerate(header) if h is not None}
        if "Guard Code" not in idx:
            print(f"  {tag}: no Guard Code column, skipped")
            continue
        layout = resolve_exit_block(header, data)
        dates = atms = 0
        for r in data:
            code = parse_code(r[idx["Guard Code"]])
            if not code:
                continue
            st = parse_status(r[idx["Status"]]) if "Status" in idx else None
            d = resolve_exit_date(
                st, parse_date(r[idx["Date Hired"]]) if "Date Hired" in idx else None,
                parse_date(layout.get(r, "date_resigned")),
                parse_date(layout.get(r, "date_dismissed")),
                parse_date(layout.get(r, "date_backed_out")),
                parse_date(layout.get(r, "awol_date")))
            atm = clean(layout.get(r, "atm_number"))
            if d:
                dates += 1
            if atm:
                atms += 1
            if d or atm:
                by_code.setdefault(code, []).append((tag, d, atm))
        print(f"  {tag}: {layout.evidence}  -> {dates} exit dates, {atms} ATM numbers")
    return by_code


def latest(cands, i):
    """Value at tuple position i from the latest sheet that has one."""
    got = [(tag, c[i]) for tag, *rest in [(c[0], c) for c in cands]
           for c in [rest[0]] if c[i]]
    return max(got, key=lambda x: x[0])[1] if got else None


def main() -> int:
    ap = argparse.ArgumentParser(description="Backfill exit dates + ATM numbers from the shift-corrected exports.")
    add_sheet_args(ap, report=False, multiple=True)
    ap.add_argument("--apply", action="store_true", help="commit (default = dry run)")
    args = ap.parse_args()
    SHEETS[:] = require_sheets(args.sheet)
    env = load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env.local",
              file=sys.stderr)
        return 1

    print("Scanning master sheets (shift-corrected) ...")
    by_code = scan_sheets()
    print(f"  -> {len(by_code)} guard codes carry an exit date and/or ATM number\n")

    print("Fetching terminal episodes ...")
    eps = http_get_paged(url, key,
                         "employee_employment_episodes"
                         "?select=id,employee_id,source,exit_reason,end_date,start_date"
                         "&exit_reason=not.is.null")
    print(f"  {len(eps)} terminal episodes")
    emps = http_get_paged(url, key,
                          "employees?select=id,guard_code,full_name,status,start_date,"
                          "end_date,atm_number,with_atm&employee_type=eq.guard")
    print(f"  {len(emps)} guards\n")
    by_id = {e["id"]: e for e in emps}

    def d(v):
        return dt.date.fromisoformat(v) if v else None

    fixes, unresolved, ok, legacy_skipped = [], [], 0, 0
    for ep in eps:
        e = by_id.get(ep["employee_id"])
        if not e:
            continue
        cur, src = d(ep.get("end_date")), ep.get("source")
        # `legacy_array` episodes (exit_reason 'unknown_legacy') are a separate
        # pre-existing population, and a guard can hold one ALONGSIDE a real
        # episode — stamping the same exit date on both would double-count the
        # service clock. Out of scope here; counted and reported instead.
        if src == "legacy_array":
            legacy_skipped += 1
            continue
        # Only rows we know are wrong or missing.
        broken = (cur is None) or is_undated_exit(cur, src) or (cur in RUN_DATES)
        if not broken:
            continue
        code = e.get("guard_code")
        cands = by_code.get(code) if code else None
        if not cands:
            unresolved.append((code, e.get("full_name"), ep["exit_reason"], cur,
                               "no guard_code" if not code else "not in any sheet"))
            continue
        new = latest(cands, 1)
        ep_start = d(ep.get("start_date")) or d(e.get("start_date"))
        if new and ep_start and new < ep_start:
            new = None
        if new is None:
            unresolved.append((code, e.get("full_name"), ep["exit_reason"], cur,
                               "no exit date in any sheet"))
        elif new == cur:
            ok += 1
        else:
            fixes.append({"ep_id": ep["id"], "emp_id": e["id"], "code": code,
                          "name": e.get("full_name"), "reason": ep["exit_reason"],
                          "cur": cur, "new": new,
                          "kind": "placeholder" if is_undated_exit(cur, src)
                                  else ("null" if cur is None else "run_stamp")})

    # ---- ATM numbers -------------------------------------------------------
    atm_fix = []
    for e in emps:
        code = e.get("guard_code")
        cands = by_code.get(code) if code else None
        if not cands:
            continue
        sheet_atm = latest(cands, 2)
        if sheet_atm and sheet_atm != (e.get("atm_number") or None):
            atm_fix.append({"emp_id": e["id"], "code": code, "name": e.get("full_name"),
                            "cur": e.get("atm_number"), "new": sheet_atm})

    from collections import Counter
    print("=== EXIT DATES ===")
    print(f"  would fix   : {len(fixes)}  {dict(Counter(f['kind'] for f in fixes))}")
    print(f"  already ok  : {ok}")
    print(f"  unresolved  : {len(unresolved)}  {dict(Counter(u[4] for u in unresolved))}")
    print(f"  legacy_array skipped (separate population): {legacy_skipped}")
    print("\n  sample (largest change first):")
    for f in sorted(fixes, key=lambda x: -(abs((x["new"] - x["cur"]).days) if x["cur"] else 10**5))[:12]:
        was = x = f["cur"].isoformat() if f["cur"] else "NULL"
        print(f"    {str(f['code']):>8} {str(f['name'])[:26]:26} {f['reason']:15} "
              f"{was:>10} -> {f['new'].isoformat():>10}  ({f['kind']})")

    print("\n=== ATM NUMBERS ===")
    print(f"  would fill/update: {len(atm_fix)}")
    blank = sum(1 for a in atm_fix if not a["cur"])
    print(f"    of which currently blank: {blank}   changing an existing value: {len(atm_fix) - blank}")
    changed = [a for a in atm_fix if a["cur"]]
    if changed:
        print("\n  ATM numbers whose EXISTING value changes (payroll-sensitive — eyeball these):")
        for a in sorted(changed, key=lambda x: str(x["code"])):
            print(f"    {str(a['code']):>8} {str(a['name'])[:26]:26} {a['cur']} -> {a['new']}")

    if not fixes and not atm_fix:
        print("\nNothing to change.")
        return 0

    exits = [{"ep_id": f["ep_id"], "emp_id": f["emp_id"],
              "new_end": f["new"].isoformat()} for f in fixes]
    atms = [{"emp_id": a["emp_id"], "atm": a["new"]} for a in atm_fix]

    body = json.dumps({"p_exits": exits, "p_atms": atms,
                       "p_apply": bool(APPLY)}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/_apply_roster_shift_backfill",
        data=body, method="POST",
        headers={"Content-Type": "application/json", "apikey": key,
                 "Authorization": f"Bearer {key}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            res = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        print("RPC failed:", e.read().decode("utf-8", errors="replace"), file=sys.stderr)
        return 1

    print(f"\n=== RPC {'APPLIED' if APPLY else 'DRY RUN'} ===")
    print(json.dumps(res, indent=2))
    if not APPLY:
        print("\nNothing was written. Re-run with --apply to commit.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
