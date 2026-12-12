#!/usr/bin/env python3
"""
Backfill detachment_id on the 55 on_duty new-insert guards that landed
without a detachment during the May 28 reseed (we explicitly skipped
detachment_id assignment because xls "Current Detachment" is free text).

Strategy: exact lowercase-trim match against detachments.name. Anything
that doesn't match is logged to stdout for HR to assign manually.
"""
from __future__ import annotations
import json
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


def postgrest_get(url: str, key: str, path: str) -> list:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        method="GET",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def postgrest_patch(url: str, key: str, path: str, body: dict) -> list:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        data=json.dumps(body).encode(),
        method="PATCH",
        headers={
            "Content-Type": "application/json",
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Prefer": "return=representation",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def main() -> int:
    env = main_mod.load_env()
    url = env["NEXT_PUBLIC_SUPABASE_URL"]
    key = env["SUPABASE_SERVICE_ROLE_KEY"]

    # 1. Load the xls + extract Current Detachment for every row.
    print("Loading xls + extracting (guard_code, detachment_name) pairs ...")
    from openpyxl import load_workbook
    wb = load_workbook(str(require_sheet()),
                       read_only=True, data_only=True)
    s = wb.active
    code_to_det: dict[str, str] = {}
    name_to_det: dict[str, str] = {}
    for row in s.iter_rows(min_row=2, values_only=True):
        name = (row[0] or "").strip() if row[0] else ""
        code = main_mod.parse_code(row[1])
        det = (row[16] or "").strip() if row[16] else ""
        if det.lower() == "none":
            det = ""
        if code and det:
            code_to_det[code] = det
        if name and det:
            name_to_det[name.lower().strip()] = det

    # 2. Load DB detachments name -> id (all statuses; we'd rather assign than leave NULL)
    print("Fetching detachments ...")
    dets: list = []
    offset = 0
    while True:
        batch = postgrest_get(url, key,
            f"detachments?select=id,name,status&limit=1000&offset={offset}")
        dets.extend(batch)
        if len(batch) < 1000:
            break
        offset += 1000
    # Build multiple lookup maps
    import re
    def norm(s: str) -> str:
        s = s.lower().strip()
        # strip "( ... )" tails
        s = re.sub(r"\s*\([^)]*\)\s*$", "", s).strip()
        # collapse whitespace
        s = re.sub(r"\s+", " ", s)
        return s
    det_by_exact = {d["name"].lower().strip(): d["id"] for d in dets}
    det_by_norm: dict[str, str] = {}
    for d in dets:
        det_by_norm.setdefault(norm(d["name"]), d["id"])
    print(f"  {len(dets)} detachments loaded ({len(det_by_exact)} exact, {len(det_by_norm)} normalized keys)")

    # 3. Find the on_duty employees without detachment_id (use ALL, not just new)
    print("Fetching on_duty employees without detachment_id ...")
    rows = postgrest_get(url, key,
        "employees?select=id,guard_code,full_name&employee_type=eq.guard"
        "&status=eq.on_duty&detachment_id=is.null&limit=2000")
    print(f"  {len(rows)} candidates")

    updates = []
    no_xls = []
    no_det_match = []
    for r in rows:
        code = r.get("guard_code")
        name = (r.get("full_name") or "").lower().strip()
        det_name = code_to_det.get(code) if code else None
        if not det_name and name:
            det_name = name_to_det.get(name)
        if not det_name:
            no_xls.append(r)
            continue
        det_id = det_by_exact.get(det_name.lower().strip()) or det_by_norm.get(norm(det_name))
        if not det_id:
            no_det_match.append((r, det_name))
            continue
        updates.append((r["id"], det_id, det_name))

    print(f"\nResolved: {len(updates)} updates, {len(no_xls)} no-xls-row, "
          f"{len(no_det_match)} no-detachment-match")

    if updates:
        print("\nApplying updates ...")
        for emp_id, det_id, det_name in updates:
            postgrest_patch(url, key,
                f"employees?id=eq.{emp_id}",
                {"detachment_id": det_id})
        print(f"  patched {len(updates)} employees")

    if no_det_match:
        print("\n=== Unmatched detachment names (need manual mapping) ===")
        seen = set()
        for r, det_name in no_det_match:
            key2 = det_name.lower()
            if key2 in seen:
                continue
            seen.add(key2)
            print(f"  xls says: {det_name!r}  (e.g., {r['full_name']!r})")

    if no_xls:
        print(f"\n=== {len(no_xls)} on_duty guards have no xls row at all ===")
        for r in no_xls[:10]:
            print(f"  {r.get('guard_code') or '(no code)'} {r['full_name']!r}")
        if len(no_xls) > 10:
            print(f"  ... and {len(no_xls)-10} more")

    return 0


if __name__ == "__main__":
    sys.exit(main())
