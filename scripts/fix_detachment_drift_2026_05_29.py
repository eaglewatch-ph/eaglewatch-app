#!/usr/bin/env python3
"""
Apply the corrections audited by audit_detachment_drift_2026_05_29.py.
Only updates the high-confidence mismatches where:
  - guard is on_duty
  - guard has a guard_code present in the xls
  - xls "Current Detachment" maps to a DB detachment via exact or
    paren-stripped match
  - employees.detachment_id differs from that resolved id

The 82 borderline cases (xls detachment name doesn't match any DB
detachment) are LEFT UNTOUCHED and surfaced via the audit HTML for
manual reconciliation in the Data Quality dashboard.

Read-then-PATCH via PostgREST (service-role key). No DB-side trigger
will misfire — only detachment_id is changing; episode triggers fire
on status/guard_code, not detachment_id.
"""
from __future__ import annotations
import json
import re
import sys
import urllib.request
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util
spec = importlib.util.spec_from_file_location(
    "reseed_main",
    Path(__file__).resolve().parent / "reseed_employees_from_xls_2026_05_28.py",
)
main_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_mod)
from reseed_sheet_args import require_sheet  # noqa: E402  (the sheet is $RESEED_SHEET, kept outside the repo)


_WORD_TO_DIGIT = {
    "one":"1","two":"2","three":"3","four":"4","five":"5",
    "six":"6","seven":"7","eight":"8","nine":"9","ten":"10",
}

def norm(s: str) -> str:
    s = (s or "").lower().strip()
    while True:
        new_s = re.sub(r"\s*\([^()]*\)\s*$", "", s).strip()
        if new_s == s:
            break
        s = new_s
    # Word-numbers → digits so xls "Accenture Cybergate Two" matches DB
    # "Accenture Cybergate 2". Some detachments use words, some digits —
    # normalize both sides to digits before comparing.
    s = re.sub(
        r"\b(one|two|three|four|five|six|seven|eight|nine|ten)\b",
        lambda m: _WORD_TO_DIGIT[m.group(1)], s,
    )
    s = re.sub(r"\s+", " ", s)
    return s


def postgrest_get(url: str, key: str, path: str) -> list:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}", method="GET",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read())


def postgrest_patch(url: str, key: str, path: str, body: dict) -> None:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        data=json.dumps(body).encode(),
        method="PATCH",
        headers={
            "Content-Type": "application/json",
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Prefer": "return=minimal",
        },
    )
    urllib.request.urlopen(req, timeout=60).read()


def fetch_all(url: str, key: str, query: str) -> list:
    rows = []
    offset = 0
    while True:
        batch = postgrest_get(url, key, f"{query}&limit=1000&offset={offset}")
        rows.extend(batch)
        if len(batch) < 1000:
            break
        offset += 1000
    return rows


def main() -> int:
    env = main_mod.load_env()
    url = env["NEXT_PUBLIC_SUPABASE_URL"]
    key = env["SUPABASE_SERVICE_ROLE_KEY"]

    print("Loading xls ...")
    from openpyxl import load_workbook
    wb = load_workbook(str(require_sheet()),
                       read_only=True, data_only=True)
    s = wb.active
    code_to_det: dict[str, str] = {}
    for row in s.iter_rows(min_row=2, values_only=True):
        code = main_mod.parse_code(row[1])
        det = (row[16] or "").strip() if row[16] else ""
        if det.lower() == "none":
            det = ""
        if code and det:
            code_to_det[code] = det

    print("Loading detachments + guards ...")
    dets = fetch_all(url, key, "detachments?select=id,name")
    det_by_exact = {d["name"].lower().strip(): d["id"] for d in dets}
    det_by_norm: dict[str, str] = {}
    for d in dets:
        det_by_norm.setdefault(norm(d["name"]), d["id"])
    det_name_by_id = {d["id"]: d["name"] for d in dets}

    guards = fetch_all(url, key,
        "employees?select=id,full_name,guard_code,detachment_id&employee_type=eq.guard&status=eq.on_duty")
    print(f"  {len(guards)} on-duty guards")

    updates = []
    for g in guards:
        code = g.get("guard_code")
        db_det_id = g.get("detachment_id")
        if not code or code not in code_to_det:
            continue
        xls_det_raw = code_to_det[code]
        expected_id = det_by_exact.get(xls_det_raw.lower().strip()) \
            or det_by_norm.get(norm(xls_det_raw))
        if not expected_id or db_det_id == expected_id:
            continue
        updates.append({
            "id": g["id"], "code": code,
            "name": g.get("full_name", ""),
            "from": det_name_by_id.get(db_det_id, "(NULL)") if db_det_id else "(NULL)",
            "to": det_name_by_id.get(expected_id, "?"),
            "to_id": expected_id,
        })

    print(f"\n{len(updates)} confident updates queued")
    if not updates:
        print("Nothing to do.")
        return 0

    print("Applying ...")
    ok = 0
    fail = 0
    for u in updates:
        try:
            postgrest_patch(url, key, f"employees?id=eq.{u['id']}",
                            {"detachment_id": u["to_id"]})
            ok += 1
        except urllib.error.HTTPError as e:
            err = e.read().decode("utf-8", errors="replace")
            print(f"  FAIL {u['code']} {u['name']!r}: HTTP {e.code} {err[:120]}")
            fail += 1

    print(f"\n  ok:   {ok}")
    print(f"  fail: {fail}")
    return 0 if fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
