#!/usr/bin/env python3
"""
Re-seed public.employees from /Users/jamila/Downloads/guards-recomputed.xlsx
(the 2026-05-27 guards-profiling snapshot, re-saved as xlsx so formula cells
expose their cached values).

Behavior (see brainstorming docs/superpowers/specs/2026-05-28-guard-roster-reseed):

  Matching cascade (per xls row):
    1) DB.guard_code == xls.current_code              -> 'direct'
    2) DB.guard_code IN xls.prev_codes                -> 'prev_code'
    3) lower(DB.full_name) == lower(xls.name)         -> 'name'
    4) otherwise                                      -> INSERT new

  For matches 2 and 3, DB's existing guard_code is pushed into
  employees.previous_guard_codes and DB.guard_code is promoted to the
  newer code from xls (only when the target code isn't already taken
  by another employees row -- avoids unique violation).

  Update rules on existing rows:
    - status:    OVERWRITE  (Q-final A; xls is authoritative for beta)
    - addresses: NEVER touch (guards may have updated via accessibility)
    - everything else: COALESCE-fill (only fills NULL/blank columns)

  Within-xls dedup (in Python, before staging):
    - rows with same lowercased name -> keep the row with the highest
      guard_code; absorb the lower code(s) into prev_codes
    - rows where the same guard_code maps to different names -> skip
      entirely (data quality issue; logged in audit)
    - rows with guard_code='Unknown' -> set code=NULL, rely on name match

Run via:
  /usr/bin/python3 scripts/reseed_employees_from_xls_2026_05_28.py --sheet PATH

Idempotent.  Wrapped in a single DB transaction; aborts the whole run on error.
"""
from __future__ import annotations

import datetime as dt
import io
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

from openpyxl import load_workbook

# Sheet + report locations come from --sheet / --report-dir (see reseed_sheet_args.py):
# the HR export is never kept in the repo.
_HERE_DIR = str(Path(__file__).resolve().parent)
if _HERE_DIR not in sys.path:
    sys.path.insert(0, _HERE_DIR)
from reseed_sheet_args import add_sheet_args, require_sheet, resolve_paths, sheet_from_env  # noqa: E402
import argparse
import json
import urllib.request
import urllib.error


# --------------------------------------------------------------------------
# Config
# --------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
XLSX_PATH = sheet_from_env()  # --sheet / $RESEED_SHEET (resolved in main()); NO in-repo default
ENV_FILE = ROOT / ".env.local"
REPORT_NAME = "2026-05-28-guard-roster-reseed-deliverable.html"
# The report carries names, so it is written OUTSIDE the repo: --report-dir, default = the sheet's own
# folder (set in main(); gen_ship_report_*.py sets it the same way).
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


def clean(v) -> str:
    if v is None:
        return ""
    if isinstance(v, dt.datetime):
        return v.date().isoformat()
    if isinstance(v, dt.date):
        return v.isoformat()
    s = str(v).strip()
    return "" if s.lower() in {"none", "nan", "-"} else s


def parse_code(raw: str) -> str | None:
    s = clean(raw)
    if not s or s.lower() == "unknown":
        return None
    # codes are numeric strings; strip stray decimals (Excel may store ints as floats)
    if re.fullmatch(r"\d+\.0", s):
        s = s.split(".")[0]
    return s


def parse_prev_codes_field(raw: str, current: str | None) -> list[str]:
    """Col C is comma-separated; first is usually the current code, rest are prior."""
    s = clean(raw)
    if not s:
        return []
    parts = [p.strip() for p in s.split(",") if p.strip() and p.strip().lower() != "unknown"]
    parts = [p.split(".")[0] if re.fullmatch(r"\d+\.0", p) else p for p in parts]
    # drop the current code; keep only legitimately prior ones
    return [p for p in parts if current is None or p != current]


def parse_status(raw: str) -> str | None:
    s = clean(raw).lower()
    if not s:
        return None
    mapped = STATUS_MAP.get(s, s)
    return mapped if mapped in ALLOWED_STATUS else None


def parse_height(raw: str) -> tuple[int | None, int | None]:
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
    ["January","February","March","April","May","June","July","August",
     "September","October","November","December"], start=1)}


def parse_date(raw) -> dt.date | None:
    """Accept datetime/date objects, ISO strings, or 'September 01, 2020'."""
    if raw is None or raw == "":
        return None
    if isinstance(raw, dt.datetime):
        return raw.date()
    if isinstance(raw, dt.date):
        return raw
    s = str(raw).strip()
    if not s or s.lower() in {"none", "nan", "-"}:
        return None
    # ISO
    try:
        return dt.date.fromisoformat(s[:10])
    except ValueError:
        pass
    # "September 01, 2020"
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
    # some rows have "09... , 09..." -- keep the first number
    return s.split(",")[0].strip() or None


# --------------------------------------------------------------------------
# Read xls
# --------------------------------------------------------------------------


def load_rows():
    wb = load_workbook(str(require_sheet(XLSX_PATH)), read_only=True, data_only=True)
    s = wb.active
    rows = []
    for r in s.iter_rows(min_row=2, values_only=True):
        name = clean(r[0]) or None
        cur = parse_code(r[1])
        prev = parse_prev_codes_field(r[2], cur)
        status = parse_status(r[3])
        bd = parse_date(r[6])
        hf, hi = parse_height(r[5])
        gender = parse_gender(r[7])
        civil = parse_civil(r[8])
        religion = clean(r[9]) or None
        contact = parse_contact(r[12], r[11])
        email = clean(r[13]).lower() or None
        addr_complete = clean(r[14]) or None
        addr_city = clean(r[15]) or None
        date_hired = parse_date(r[17])
        education = clean(r[27]) or None
        sss = clean(r[29]) or None
        bir = clean(r[30]) or None
        philhealth = clean(r[31]) or None
        date_resigned = parse_date(r[32])
        date_dismissed = parse_date(r[33])
        date_backed_out = parse_date(r[34])
        awol_date = parse_date(r[35])
        atm = clean(r[36]) or None
        net_worth = parse_numeric(r[26])
        rows.append({
            "name": name, "guard_code": cur, "prev_codes": prev, "status": status,
            "birth_date": bd, "height_feet": hf, "height_inches": hi,
            "gender": gender, "civil_status": civil, "religion": religion,
            "educational_attainment": education,
            "contact_number": contact, "email": email,
            "street": addr_complete, "city": addr_city,
            "date_hired": date_hired,
            "sss_number": sss, "bir_tin": bir, "philhealth_prn": philhealth,
            "atm_number": atm, "net_worth": net_worth,
            "date_resigned": date_resigned, "date_dismissed": date_dismissed,
            "date_backed_out": date_backed_out, "awol_date": awol_date,
        })
    return rows


# --------------------------------------------------------------------------
# Within-xls dedup
# --------------------------------------------------------------------------


def dedupe(rows):
    """Returns (kept_rows, skipped_same_code, merged_same_name)."""
    # 1) same-code-different-name groups -> skip entirely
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

    # 2) same-name-different-code groups -> keep highest code, absorb lower into prev_codes
    by_name = defaultdict(list)
    for r in survivors:
        if r["name"]:
            by_name[r["name"].lower().strip()].append(r)
    merged_same_name = []
    drop_ids = set()
    for name, group in by_name.items():
        codes = [r["guard_code"] for r in group if r["guard_code"]]
        if len(codes) > 1:
            # sort by numeric value of code (higher = newer)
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

    return survivors, skipped_same_code, merged_same_name


# --------------------------------------------------------------------------
# DB work
# --------------------------------------------------------------------------


STAGING_DDL = """
CREATE TEMP TABLE _roster_in (
  row_id              serial PRIMARY KEY,
  name                text,
  guard_code          text,
  prev_codes          text[] NOT NULL DEFAULT '{}',
  status              text,
  birth_date          date,
  height_feet         int,
  height_inches       int,
  gender              text,
  civil_status        text,
  religion            text,
  educational_attainment text,
  contact_number      text,
  email               text,
  street              text,
  city                text,
  date_hired          date,
  sss_number          text,
  bir_tin             text,
  philhealth_prn      text,
  atm_number          text,
  net_worth           numeric,
  date_resigned       date,
  date_dismissed      date,
  date_backed_out     date,
  awol_date           date,
  matched_employee_id uuid,
  match_via           text
) ON COMMIT DROP;
"""

COPY_COLS = [
    "name","guard_code","prev_codes","status","birth_date","height_feet",
    "height_inches","gender","civil_status","religion","educational_attainment",
    "contact_number","email","street","city","date_hired","sss_number",
    "bir_tin","philhealth_prn","atm_number","net_worth","date_resigned",
    "date_dismissed","date_backed_out","awol_date",
]


def pg_array(lst):
    if not lst:
        return "{}"
    # postgres array literal: escape commas/quotes
    parts = []
    for x in lst:
        x = str(x).replace("\\", "\\\\").replace('"', '\\"')
        parts.append('"' + x + '"')
    return "{" + ",".join(parts) + "}"


def to_copy_value(v):
    if v is None:
        return "\\N"
    if isinstance(v, bool):
        return "t" if v else "f"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, dt.date):
        return v.isoformat()
    if isinstance(v, list):
        return pg_array(v)
    s = str(v)
    # TSV escape
    return s.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


# Match SQL --------------------------------------------------------------

SQL_MATCH = """
-- Step 1: direct guard_code match
UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
FROM public.employees e
WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

-- Step 2: prev_code match (only for unmatched + no target-code conflict)
UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
FROM (
  SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
  FROM _roster_in i2
  JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
  WHERE i2.matched_employee_id IS NULL
    AND i2.guard_code IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
  ORDER BY i2.row_id, e.guard_code DESC
) sub
WHERE i.row_id = sub.row_id;

-- Step 3: name match (still-unmatched, prefer oldest DB record)
UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
FROM (
  SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
  FROM _roster_in i2
  JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
  WHERE i2.matched_employee_id IS NULL
    AND i2.name IS NOT NULL
    AND (
      i2.guard_code IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    )
  ORDER BY i2.row_id, e.created_at ASC
) sub
WHERE i.row_id = sub.row_id;
"""

# Coalesce-fill columns for ALL match types (status handled separately - overwrite).
SQL_APPLY_DIRECT = """
UPDATE public.employees e SET
  status                  = COALESCE(i.status, e.status),
  birth_date              = COALESCE(e.birth_date, i.birth_date),
  height_feet             = COALESCE(e.height_feet, i.height_feet),
  height_inches           = COALESCE(e.height_inches, i.height_inches),
  gender                  = COALESCE(e.gender, i.gender),
  civil_status            = COALESCE(e.civil_status, i.civil_status),
  religion                = COALESCE(e.religion, i.religion),
  educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
  contact_number          = COALESCE(e.contact_number, i.contact_number),
  email                   = COALESCE(e.email, i.email),
  sss_number              = COALESCE(e.sss_number, i.sss_number),
  bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
  philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
  atm_number              = COALESCE(e.atm_number, i.atm_number),
  with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
  net_worth               = COALESCE(e.net_worth, i.net_worth),
  start_date              = COALESCE(e.start_date, i.date_hired),
  previous_guard_codes    = (
    SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
    FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
    WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
  )
FROM _roster_in i
WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';
"""

# For prev_code match: promote new code, archive old.
SQL_APPLY_PREV = """
UPDATE public.employees e SET
  guard_code              = i.guard_code,
  status                  = COALESCE(i.status, e.status),
  birth_date              = COALESCE(e.birth_date, i.birth_date),
  height_feet             = COALESCE(e.height_feet, i.height_feet),
  height_inches           = COALESCE(e.height_inches, i.height_inches),
  gender                  = COALESCE(e.gender, i.gender),
  civil_status            = COALESCE(e.civil_status, i.civil_status),
  religion                = COALESCE(e.religion, i.religion),
  educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
  contact_number          = COALESCE(e.contact_number, i.contact_number),
  email                   = COALESCE(e.email, i.email),
  sss_number              = COALESCE(e.sss_number, i.sss_number),
  bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
  philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
  atm_number              = COALESCE(e.atm_number, i.atm_number),
  with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
  net_worth               = COALESCE(e.net_worth, i.net_worth),
  start_date              = COALESCE(e.start_date, i.date_hired),
  previous_guard_codes    = (
    SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
    FROM unnest(
      COALESCE(e.previous_guard_codes, '{}'::text[])
      || COALESCE(i.prev_codes, '{}'::text[])
      || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
              THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
    ) c
    WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
  )
FROM _roster_in i
WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';
"""

# For name match: promote xls code if present and not taken; archive old.
SQL_APPLY_NAME = """
UPDATE public.employees e SET
  guard_code              = COALESCE(i.guard_code, e.guard_code),
  status                  = COALESCE(i.status, e.status),
  birth_date              = COALESCE(e.birth_date, i.birth_date),
  height_feet             = COALESCE(e.height_feet, i.height_feet),
  height_inches           = COALESCE(e.height_inches, i.height_inches),
  gender                  = COALESCE(e.gender, i.gender),
  civil_status            = COALESCE(e.civil_status, i.civil_status),
  religion                = COALESCE(e.religion, i.religion),
  educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
  contact_number          = COALESCE(e.contact_number, i.contact_number),
  email                   = COALESCE(e.email, i.email),
  sss_number              = COALESCE(e.sss_number, i.sss_number),
  bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
  philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
  atm_number              = COALESCE(e.atm_number, i.atm_number),
  with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
  net_worth               = COALESCE(e.net_worth, i.net_worth),
  start_date              = COALESCE(e.start_date, i.date_hired),
  previous_guard_codes    = (
    SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
    FROM unnest(
      COALESCE(e.previous_guard_codes, '{}'::text[])
      || COALESCE(i.prev_codes, '{}'::text[])
      || CASE WHEN i.guard_code IS NOT NULL AND e.guard_code IS NOT NULL
                  AND e.guard_code <> i.guard_code
              THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
    ) c
    WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(i.guard_code, '')
  )
FROM _roster_in i
WHERE i.matched_employee_id = e.id AND i.match_via = 'name';
"""

# INSERT new (unmatched rows that have at least a name or code).
SQL_INSERT_NEW = """
INSERT INTO public.employees (
  employee_type, guard_code, full_name, status,
  birth_date, height_feet, height_inches, gender, civil_status, religion,
  educational_attainment, contact_number, email,
  street, city,
  sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
  start_date, previous_guard_codes
)
SELECT
  'guard',
  i.guard_code,
  i.name,
  COALESCE(i.status, 'for_interview'),
  i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
  i.educational_attainment, i.contact_number, i.email,
  i.street, i.city,
  i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
  i.date_hired,
  COALESCE(i.prev_codes, '{}'::text[])
FROM _roster_in i
WHERE i.matched_employee_id IS NULL
  AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);
"""

SQL_COUNTS = """
SELECT
  COUNT(*) FILTER (WHERE match_via = 'direct')    AS direct,
  COUNT(*) FILTER (WHERE match_via = 'prev_code') AS prev_code,
  COUNT(*) FILTER (WHERE match_via = 'name')      AS name_match,
  COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                   AND (guard_code IS NOT NULL OR name IS NOT NULL))
                                                  AS inserted_new
FROM _roster_in;
"""

SQL_POST_COUNTS = """
SELECT
  (SELECT COUNT(*) FROM public.employees WHERE employee_type='guard') AS total_guards,
  (SELECT COUNT(*) FROM public.employees WHERE employee_type='guard' AND atm_number IS NOT NULL) AS with_atm,
  (SELECT COUNT(*) FROM public.employees WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0) AS with_prev_codes,
  (SELECT COUNT(*) FROM public.employees WHERE employee_type='guard' AND sss_number IS NOT NULL) AS with_sss,
  (SELECT COUNT(*) FROM public.employees WHERE employee_type='guard' AND gender IS NOT NULL) AS with_gender;
"""


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def _row_to_json(r: dict) -> dict:
    """Convert a parsed row dict to JSON-safe form for the RPC payload."""
    out: dict = {}
    for k, v in r.items():
        if v is None:
            out[k] = ""
        elif isinstance(v, dt.date):
            out[k] = v.isoformat()
        elif isinstance(v, list):
            out[k] = v
        else:
            out[k] = v
    return out


def call_rpc(url: str, key: str, payload_rows: list[dict]) -> dict:
    body = json.dumps({"payload": payload_rows}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/_reseed_employees_run",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=600) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"RPC HTTP {e.code}: {err}") from None


def main() -> int:
    ap = argparse.ArgumentParser()
    add_sheet_args(ap)
    args = ap.parse_args()
    global XLSX_PATH, REPORT_PATH
    XLSX_PATH, REPORT_PATH = resolve_paths(args.sheet, args.report_dir, REPORT_NAME)
    env = load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local",
              file=sys.stderr)
        return 1

    print(f"Loading {XLSX_PATH.name} ...")
    raw_rows = load_rows()
    print(f"  parsed {len(raw_rows)} rows")

    rows, skipped_same_code, merged_same_name = dedupe(raw_rows)
    print(f"  after dedup: {len(rows)} rows")
    print(f"  skipped (same-code-different-name): {len(skipped_same_code)}")
    print(f"  merged (same-name-different-code):  {len(merged_same_name)}")

    payload = [_row_to_json(r) for r in rows]
    body_size = sum(len(json.dumps(r)) for r in payload)
    print(f"Payload size: {body_size/1024:.1f} KB ({len(payload)} rows)")

    print("Calling RPC _reseed_employees_run ...")
    result = call_rpc(url, key, payload)

    match = result.get("match", {})
    post = result.get("post", {})
    direct = match.get("direct", 0)
    prev_code = match.get("prev_code", 0)
    name_match = match.get("name", 0)
    inserted = match.get("inserted", 0)

    print(f"\nMatch cascade:")
    print(f"  direct:    {direct}")
    print(f"  prev_code: {prev_code}")
    print(f"  name:      {name_match}")
    print(f"  inserted:  {inserted}")

    print(f"\nPost-import DB state:")
    print(f"  total guards:    {post.get('total_guards')}")
    print(f"  with ATM:        {post.get('with_atm')}")
    print(f"  with prev codes: {post.get('with_prev_codes')}")
    print(f"  with SSS:        {post.get('with_sss')}")
    print(f"  with gender:     {post.get('with_gender')}")

    write_report(
        raw_count=len(raw_rows),
        survivor_count=len(rows),
        skipped_same_code=skipped_same_code,
        merged_same_name=merged_same_name,
        match_counts={"direct": direct, "prev_code": prev_code, "name": name_match, "inserted": inserted},
        apply_counts={"direct": direct, "prev_code": prev_code, "name": name_match, "inserted": inserted},
        post={"total_guards": post.get("total_guards", 0),
              "with_atm": post.get("with_atm", 0),
              "with_prev_codes": post.get("with_prev_codes", 0),
              "with_sss": post.get("with_sss", 0),
              "with_gender": post.get("with_gender", 0)},
    )
    print(f"\nWrote ship report -> {REPORT_PATH}")
    return 0


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------


def write_report(*, raw_count, survivor_count, skipped_same_code, merged_same_name,
                 match_counts, apply_counts, post):
    css = """
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
             max-width: 980px; margin: 24px auto; padding: 0 16px; color: #1f2937; }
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
      .pill { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 12px; }
      .pill-good { background: #d1fae5; color: #065f46; }
      .pill-warn { background: #fef3c7; color: #92400e; }
      .pill-bad { background: #fee2e2; color: #991b1b; }
      .muted { color: #9ca3af; }
      details { margin: 8px 0; }
      summary { cursor: pointer; font-weight: 600; color: #374151; padding: 6px 0; }
    """

    def stat(lbl, val):
        return f'<div class="stat"><div class="lbl">{lbl}</div><div class="val">{val}</div></div>'

    same_code_rows = "".join(
        f"<tr><td>{r['guard_code'] or ''}</td><td>{(r['name'] or '').replace('<','&lt;')}</td>"
        f"<td>{r['status'] or ''}</td></tr>"
        for r in skipped_same_code[:200]
    )
    if not same_code_rows:
        same_code_rows = '<tr><td colspan="3" class="muted">None.</td></tr>'

    merged_rows = "".join(
        f"<tr><td>{m['kept']}</td><td>{m['dropped']}</td><td>{(m['name'] or '').replace('<','&lt;')}</td></tr>"
        for m in merged_same_name[:200]
    )
    if not merged_rows:
        merged_rows = '<tr><td colspan="3" class="muted">None.</td></tr>'

    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Guard Roster Reseed - 2026-05-28</title>
<style>{css}</style></head><body>
<h1>Guard Roster Reseed Ship Report</h1>
<div class="sub">Source: guards-profiling-20260527.xls &middot; Run: {dt.datetime.now().isoformat(timespec='seconds')}</div>

<h2>Run summary</h2>
<div class="grid">
  {stat("Raw rows in xls", raw_count)}
  {stat("After dedup", survivor_count)}
  {stat("Skipped (same code, diff names)", len(skipped_same_code))}
  {stat("Merged (same name, diff codes)", len(merged_same_name))}
</div>

<h2>Match cascade</h2>
<div class="grid">
  {stat("Matched by code", match_counts["direct"])}
  {stat("Matched by prev code", match_counts["prev_code"])}
  {stat("Matched by name", match_counts["name"])}
  {stat("New inserts", match_counts["inserted"])}
</div>
<div class="sub">Applied: direct {apply_counts["direct"]} &middot; prev_code {apply_counts["prev_code"]} &middot; name {apply_counts["name"]} &middot; inserted {apply_counts["inserted"]}</div>

<h2>Post-import DB state</h2>
<div class="grid">
  {stat("Total guards", post["total_guards"])}
  {stat("With ATM", post["with_atm"])}
  {stat("With prev codes", post["with_prev_codes"])}
  {stat("With SSS", post["with_sss"])}
</div>

<h2>Skipped: same code, different names <span class="pill pill-warn">audit</span></h2>
<details open><summary>{len(skipped_same_code)} row(s) - skip reason: same guard_code used by 2+ distinct names in xls (data-quality issue). Not written to DB.</summary>
<table><thead><tr><th>Guard Code</th><th>Name</th><th>Status</th></tr></thead>
<tbody>{same_code_rows}</tbody></table>
</details>

<h2>Merged: same name, different codes <span class="pill pill-good">reapplied</span></h2>
<details open><summary>{len(merged_same_name)} row(s) - same person, prior employment under different code. Higher code kept as current; lower archived in previous_guard_codes.</summary>
<table><thead><tr><th>Kept (current)</th><th>Dropped (archived)</th><th>Name</th></tr></thead>
<tbody>{merged_rows}</tbody></table>
</details>

<h2>Conventions applied</h2>
<ul>
<li><b>Status:</b> overwritten from xls (beta-test snapshot is authoritative). Mappings: <code>awol_permament</code> -> <code>awol_permanent</code>, <code>awol_in_process</code> -> <code>awol_notice_sent</code>, <code>awol_verified</code> -> <code>awol_confirmed</code>, <code>deployed</code> -> <code>on_duty</code>.</li>
<li><b>Address:</b> never overwritten on existing rows. Populated on new inserts.</li>
<li><b>Everything else:</b> COALESCE-fill (only fills NULL/blank).</li>
<li><b>previous_guard_codes:</b> additive union of (existing, xls Previous Guard Code parsed, superseded DB code).</li>
</ul>

</body></html>"""

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(html, encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
