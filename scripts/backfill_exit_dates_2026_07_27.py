#!/usr/bin/env python3
"""
Backfill the exit dates the roster reseed dropped.

Two populations, one root cause (_reseed_employees_run never used the four
exit-date columns it parsed — see supabase/migrations/20260727190000):

  A. insert_path_null      16 `manual` episodes closed with end_date NULL.
  B. update_path_runstamp ~112 `xls_import` episodes closed on a reseed RUN
                              DATE by _episode_lifecycle_on_status_change's
                              COALESCE(NEW.end_date, today) fallback.

`employees.end_date` is NULL for every row in both populations.

Recovery source: the master-sheet exports (the 8 recomputed .xlsx files, 2026-05-27 .. 2026-07-20).
They are NOT kept in the repo any more: pass --sheet PATH (a recomputed export, or a folder of
`*-recomputed.xlsx` files; repeatable; falls back to $RESEED_SHEET), kept outside the repo. Resolution
mirrors public._reseed_exit_date() EXACTLY — shifted column first, then the
status-appropriate column, then GREATEST. See the migration for why.

Per guard we take the value from the LATEST sheet that resolves a date: later
sheets reflect later corrections, and a guard whose date only ever appeared in
the 2026-05-27 sheet still resolves because earlier sheets are searched too.

Output: a reviewable data migration at
  supabase/migrations/<ts>_backfill_reseed_exit_dates.sql
Apply it with mcp__plugin_supabase_supabase__apply_migration. This script
never writes to the database.

    /usr/bin/python3 scripts/backfill_exit_dates_2026_07_27.py --sheet PATH [--sheet PATH ...]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import urllib.request
from pathlib import Path

from openpyxl import load_workbook

# Sheet locations come from --sheet / $RESEED_SHEET (see reseed_sheet_args.py): the HR exports are
# never kept in the repo.
_HERE_DIR = str(Path(__file__).resolve().parent)
if _HERE_DIR not in sys.path:
    sys.path.insert(0, _HERE_DIR)
from reseed_sheet_args import add_sheet_args, require_sheets  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / ".env.local"
SHEETS: list[Path] = []  # set by main() from --sheet / $RESEED_SHEET; no in-repo default
OUT_SQL = ROOT / "supabase" / "migrations" / "20260727200000_backfill_reseed_exit_dates.sql"

TERMINAL = {"resigned", "dismissed", "backout", "awol_permanent", "deceased"}

# reseed script's mapping (xls label -> employees_status_check)
STATUS_MAP = {
    "awol_permament": "awol_permanent",      # typo in source
    "awol_in_process": "awol_notice_sent",
    "awol_verified": "awol_confirmed",
    "deployed": "on_duty",
}

# the reseed run dates that _episode_lifecycle_on_status_change stamped
RUN_DATES = ["2026-06-10", "2026-06-17", "2026-07-01",
             "2026-07-03", "2026-07-09", "2026-07-21"]

_MONTHS = {m.lower(): i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"], start=1)}


# --------------------------------------------------------------------------
# env + http
# --------------------------------------------------------------------------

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


def http_get(url: str, key: str, path: str):
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        headers={"apikey": key, "Authorization": f"Bearer {key}",
                 "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        return json.loads(resp.read().decode("utf-8"))


# --------------------------------------------------------------------------
# parse helpers (identical to the reseed script's)
# --------------------------------------------------------------------------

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
    if m:
        mon = _MONTHS.get(m.group(1).lower())
        if mon:
            try:
                return dt.date(int(m.group(3)), mon, int(m.group(2)))
            except ValueError:
                return None
    return None


def parse_code(v):
    if v is None:
        return None
    s = str(v).strip()
    if s.endswith(".0"):
        s = s[:-2]
    return s or None


def parse_status(v):
    if v is None:
        return None
    s = str(v).strip().lower().replace(" ", "_")
    return STATUS_MAP.get(s, s) or None


def norm_name(v):
    if not v:
        return None
    return re.sub(r"\s+", " ", str(v).strip().lower())


def resolve_exit_date(status, start_date, d_res, d_dis, d_bo, d_awol):
    """Mirror of public._reseed_exit_date(). Keep the two in lockstep."""
    if status is None or status not in TERMINAL:
        return None
    shifted = {"dismissed": d_res, "backout": d_dis, "awol_permanent": d_bo}.get(status)
    aligned = {"resigned": d_res, "dismissed": d_dis,
               "backout": d_bo, "awol_permanent": d_awol}.get(status)
    rest = [d for d in (d_res, d_dis, d_bo, d_awol) if d]
    d = shifted or aligned or (max(rest) if rest else None)
    if d is None:
        return None
    if start_date is not None and d < start_date:
        return None
    return d


# --------------------------------------------------------------------------
# sheets
# --------------------------------------------------------------------------

COLS = {"res": "Date Resigned", "dis": "Date Dismissed",
        "bo": "Date Backed Out", "awol": "AWOL Date"}


def scan_sheets():
    """-> (by_code, by_name); each maps key -> list of (sheet_tag, resolved_date)
    in ascending sheet order, for rows whose sheet status is terminal."""
    by_code: dict[str, list] = {}
    by_name: dict[str, list] = {}
    for f in SHEETS:
        tag = f.name[:10]
        wb = load_workbook(str(f), read_only=True, data_only=True)
        s = wb.active
        it = s.iter_rows(min_row=1, values_only=True)
        header = next(it)
        idx = {str(h).strip(): i for i, h in enumerate(header) if h is not None}
        need = ["Guard Code", "Guard Name", "Status", "Date Hired"] + list(COLS.values())
        if any(c not in idx for c in need):
            print(f"  {tag}: missing columns, skipped")
            wb.close()
            continue
        n = 0
        for r in it:
            st = parse_status(r[idx["Status"]])
            if st not in TERMINAL:
                continue
            d = resolve_exit_date(
                st, parse_date(r[idx["Date Hired"]]),
                parse_date(r[idx[COLS["res"]]]), parse_date(r[idx[COLS["dis"]]]),
                parse_date(r[idx[COLS["bo"]]]), parse_date(r[idx[COLS["awol"]]]))
            if not d:
                continue
            n += 1
            code = parse_code(r[idx["Guard Code"]])
            if code:
                by_code.setdefault(code, []).append((tag, d))
            nm = norm_name(r[idx["Guard Name"]])
            if nm:
                by_name.setdefault(nm, []).append((tag, d))
        wb.close()
        print(f"  {tag}: {n} terminal rows with a resolvable exit date")
    return by_code, by_name


def pick_latest(cands):
    """Value from the LATEST sheet that resolved a date."""
    return max(cands, key=lambda c: c[0])[1] if cands else None


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    add_sheet_args(ap, report=False, multiple=True)
    args = ap.parse_args()
    SHEETS[:] = require_sheets(args.sheet)
    env = load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env.local",
              file=sys.stderr)
        return 1

    print("Scanning master sheets ...")
    by_code, by_name = scan_sheets()
    print(f"  -> {len(by_code)} guard codes, {len(by_name)} names with a resolvable date\n")

    print("Fetching affected episodes ...")
    sel = ("employee_employment_episodes"
           "?select=id,employee_id,source,exit_reason,end_date,start_date,"
           "employees!inner(id,guard_code,full_name,status,start_date,end_date)"
           "&exit_reason=not.is.null"
           f"&or=(and(source.eq.manual,end_date.is.null),"
           f"and(source.eq.xls_import,end_date.in.({','.join(RUN_DATES)})))"
           "&limit=2000")
    rows = http_get(url, key, sel)
    print(f"  {len(rows)} episodes in scope\n")

    fixes, unresolved, unchanged = [], [], []
    for r in rows:
        e = r["employees"]
        bucket = "insert_path_null" if r["source"] == "manual" else "update_path_runstamp"
        code = e.get("guard_code")
        emp_start = dt.date.fromisoformat(e["start_date"]) if e.get("start_date") else None
        # guard_code is the identity key (CLAUDE.md invariant #16). A name-only
        # match is accepted ONLY when the employee has a start_date, so the
        # ">= start_date" check below can actually falsify a wrong match.
        # Without it, name matching silently lands on a same-named guard's
        # OLD employment: the 28 code-less 2026-04-25 backout rows all matched
        # 2015-2016 exits that way — a decade before the record existed.
        cands = by_code.get(code) if code else None
        via = "guard_code"
        note = ""
        if not cands:
            if emp_start is None:
                unresolved.append({
                    "ep_id": r["id"], "emp_id": e["id"], "bucket": bucket,
                    "code": code, "name": e.get("full_name"), "status": e.get("status"),
                    "exit_reason": r["exit_reason"],
                    "cur": dt.date.fromisoformat(r["end_date"]) if r.get("end_date") else None,
                    "new": None, "via": "unverifiable", "emp_end": e.get("end_date")})
                continue
            cands = by_name.get(norm_name(e.get("full_name")))
            via = "full_name"
        new = pick_latest(cands) if cands else None
        if new and emp_start and new < emp_start:
            new = None
        cur = dt.date.fromisoformat(r["end_date"]) if r.get("end_date") else None
        rec = {"ep_id": r["id"], "emp_id": e["id"], "bucket": bucket,
               "code": code, "name": e.get("full_name"), "status": e.get("status"),
               "exit_reason": r["exit_reason"], "cur": cur, "new": new, "via": via,
               "emp_end": e.get("end_date")}
        if new is None:
            unresolved.append(rec)
        elif new == cur:
            unchanged.append(rec)
        else:
            fixes.append(rec)

    def show(title, recs, limit=None):
        print(f"\n{title} ({len(recs)})")
        if not recs:
            return
        print(f"  {'code':>8} {'name':28} {'exit_reason':16} {'current':>11} -> {'new':>11}  drift  via")
        for r in sorted(recs, key=lambda x: -(abs((x['new'] - x['cur']).days)
                                              if x['new'] and x['cur'] else 10**6))[:limit]:
            drift = (f"{(r['new'] - r['cur']).days:+d}d" if r["new"] and r["cur"] else "was NULL")
            print(f"  {str(r['code']):>8} {str(r['name'])[:28]:28} {str(r['exit_reason']):16} "
                  f"{str(r['cur'] or 'NULL'):>11} -> {str(r['new'] or 'NULL'):>11}  {drift:>8}  {r['via']}")

    for b in ("insert_path_null", "update_path_runstamp"):
        show(f"WOULD FIX — {b}", [f for f in fixes if f["bucket"] == b])
    show("UNRESOLVED (no sheet yields a date — left as-is)", unresolved)
    if unchanged:
        print(f"\nAlready correct, no change: {len(unchanged)}")

    if not fixes:
        print("\nNothing to write.")
        return 0

    vals = ",\n  ".join(
        f"('{f['ep_id']}'::uuid, '{f['emp_id']}'::uuid, DATE '{f['new'].isoformat()}')"
        for f in sorted(fixes, key=lambda x: (x["bucket"], str(x["code"]))))

    sql = f"""-- Backfill the exit dates the roster reseed dropped.
-- GENERATED by scripts/backfill_exit_dates_2026_07_27.py — do not hand-edit;
-- re-run the script to regenerate.
--
-- Root cause + resolution rule: supabase/migrations/20260727190000_reseed_exit_dates.sql
-- Source of truth: the master-sheet exports (8 sheets, 2026-05-27 .. 2026-07-20; not kept in
-- the repo), resolved with the same shifted-column-first rule
-- as public._reseed_exit_date(), taking the latest sheet that yields a date.
--
-- Rows fixed: {len(fixes)}  ({sum(1 for f in fixes if f['bucket'] == 'insert_path_null')} insert-path NULLs,
--             {sum(1 for f in fixes if f['bucket'] == 'update_path_runstamp')} update-path run-date stamps)
-- Left alone: {len(unresolved)} unresolved (no sheet yields a date), {len(unchanged)} already correct.
--
-- Writes employee_employment_episodes.end_date AND employees.end_date (both
-- were wrong/NULL). An end_date-only UPDATE on employees fires no triggers —
-- _episode_lifecycle_on_status_change is AFTER UPDATE OF status — so the two
-- writes cannot feed back into each other.
--
-- No explicit BEGIN/COMMIT: apply_migration and `supabase db push` each wrap a
-- migration in its own transaction, and ON COMMIT DROP rides that one.

CREATE TEMP TABLE _exit_backfill (ep_id uuid, emp_id uuid, new_end date) ON COMMIT DROP;

INSERT INTO _exit_backfill (ep_id, emp_id, new_end) VALUES
  {vals};

-- Pre-flight: every target must still exist and still be terminal, and the new
-- date must not precede the episode start.
DO $$
DECLARE v_present int; v_missing int; v_bad int;
BEGIN
  -- This is a one-time repair keyed to {len(fixes)} specific PRODUCTION rows. Any database
  -- that contains none of them is not prod — a from-zero CI replay or a fresh
  -- local stack — and there is simply nothing here to repair, so skip rather
  -- than raise. Without this the migration can only ever succeed against prod:
  -- on an empty database all {len(fixes)} targets count as "missing", the exception fires
  -- and `supabase db reset` dies, taking the whole e2e suite with it.
  --
  -- Deliberately NOT loosened further: if SOME targets are present the rest of
  -- the checks run exactly as before, so a genuine anomaly on prod (a target
  -- deleted or no longer terminal) still fails loudly.
  SELECT count(*) INTO v_present
  FROM _exit_backfill b
  JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id;
  IF v_present = 0 THEN
    RAISE NOTICE 'exit_backfill: none of the target episodes exist — not the production database, skipping';
    RETURN;
  END IF;

  SELECT count(*) INTO v_missing
  FROM _exit_backfill b
  LEFT JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.id IS NULL OR ep.exit_reason IS NULL;
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'exit_backfill: % target episode(s) missing or no longer terminal', v_missing;
  END IF;

  SELECT count(*) INTO v_bad
  FROM _exit_backfill b
  JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.start_date IS NOT NULL AND b.new_end < ep.start_date;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'exit_backfill: % row(s) would set end_date before the episode start', v_bad;
  END IF;
END $$;

UPDATE public.employee_employment_episodes ep
SET end_date = b.new_end
FROM _exit_backfill b
WHERE ep.id = b.ep_id AND ep.end_date IS DISTINCT FROM b.new_end;

UPDATE public.employees e
SET end_date = b.new_end
FROM _exit_backfill b
WHERE e.id = b.emp_id AND e.end_date IS DISTINCT FROM b.new_end;

-- Post-assert: no targeted episode is left on a run-date stamp or a NULL.
DO $$
DECLARE v_left int;
BEGIN
  SELECT count(*) INTO v_left
  FROM _exit_backfill b
  JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.end_date IS DISTINCT FROM b.new_end;
  IF v_left > 0 THEN
    RAISE EXCEPTION 'exit_backfill: % row(s) did not take', v_left;
  END IF;
END $$;
"""
    OUT_SQL.write_text(sql)
    print(f"\nWrote data migration -> {OUT_SQL.relative_to(ROOT)}")
    print("Apply it with mcp__plugin_supabase_supabase__apply_migration. Nothing written yet.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
