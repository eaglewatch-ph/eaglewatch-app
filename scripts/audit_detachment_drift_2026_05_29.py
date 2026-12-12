#!/usr/bin/env python3
"""
Audit: for every on-duty guard in DB, compare employees.detachment_id
against the xls "Current Detachment" (with paren-strip normalization).
Counts mismatches + samples per detachment.

Read-only — no DB writes. Output prints to stdout AND writes an HTML
report so HR can scan + spot-check before we run the actual fix.

Needs RESEED_SHEET=<fresh Glide export, .xlsx, kept outside the repo>; the report is written
next to it (names inside: never in the repo).
"""
from __future__ import annotations
import json
import re
import sys
import urllib.request
from pathlib import Path
from collections import defaultdict, Counter

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util
spec = importlib.util.spec_from_file_location(
    "reseed_main",
    Path(__file__).resolve().parent / "reseed_employees_from_xls_2026_05_28.py",
)
main_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_mod)
from reseed_sheet_args import report_path, require_sheet  # noqa: E402  (--sheet is $RESEED_SHEET here)


# The report carries names: it goes next to the sheet ($RESEED_SHEET, kept outside the repo), never in the repo.
REPORT_PATH = report_path(None, require_sheet(), "2026-05-29-detachment-drift-audit.html")


_WORD_TO_DIGIT = {
    "one":"1","two":"2","three":"3","four":"4","five":"5",
    "six":"6","seven":"7","eight":"8","nine":"9","ten":"10",
}

def norm(s: str) -> str:
    s = (s or "").lower().strip()
    # Strip ANY number of trailing parenthetical groups so nested vendor
    # wraps like "Foo (Sub Zero) (Alogis Artico Inc.)" reduce to "Foo".
    while True:
        new_s = re.sub(r"\s*\([^()]*\)\s*$", "", s).strip()
        if new_s == s:
            break
        s = new_s
    # Word-numbers → digits so xls "Accenture Cybergate Two" matches DB
    # "Accenture Cybergate 2". Normalize both sides to digits.
    s = re.sub(
        r"\b(one|two|three|four|five|six|seven|eight|nine|ten)\b",
        lambda m: _WORD_TO_DIGIT[m.group(1)], s,
    )
    s = re.sub(r"\s+", " ", s)
    return s


def postgrest_get(url: str, key: str, path: str) -> list:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        method="GET",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read())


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
    # code -> (name, xls_det_raw)
    code_to_det: dict[str, tuple[str, str]] = {}
    for row in s.iter_rows(min_row=2, values_only=True):
        code = main_mod.parse_code(row[1])
        det = (row[16] or "").strip() if row[16] else ""
        if det.lower() == "none":
            det = ""
        name = (row[0] or "").strip() if row[0] else ""
        if code and det:
            code_to_det[code] = (name, det)
    print(f"  xls: {len(code_to_det)} guards with a detachment")

    print("Loading detachments ...")
    dets = fetch_all(url, key, "detachments?select=id,name,status")
    det_by_exact = {d["name"].lower().strip(): d["id"] for d in dets}
    det_by_norm: dict[str, str] = {}
    for d in dets:
        det_by_norm.setdefault(norm(d["name"]), d["id"])
    det_name_by_id = {d["id"]: d["name"] for d in dets}
    print(f"  {len(dets)} detachments")

    print("Loading on-duty guards from DB ...")
    guards = fetch_all(url, key,
        "employees?select=id,full_name,guard_code,detachment_id&employee_type=eq.guard&status=eq.on_duty")
    print(f"  {len(guards)} on-duty guards")

    # Compare
    matches = 0
    mismatches: list[dict] = []
    no_xls_row = 0
    xls_det_unmatched: Counter = Counter()  # xls detachment names that don't map to any DB detachment
    mismatches_by_db_det: dict[str, list] = defaultdict(list)

    for g in guards:
        code = g.get("guard_code")
        db_det_id = g.get("detachment_id")
        if not code or code not in code_to_det:
            no_xls_row += 1
            continue
        xls_name, xls_det_raw = code_to_det[code]
        # Resolve expected detachment_id
        expected_id = det_by_exact.get(xls_det_raw.lower().strip()) \
            or det_by_norm.get(norm(xls_det_raw))
        if not expected_id:
            xls_det_unmatched[xls_det_raw] += 1
            continue
        if db_det_id == expected_id:
            matches += 1
        else:
            entry = {
                "id": g["id"],
                "code": code,
                "name": g.get("full_name", ""),
                "db_det_name": det_name_by_id.get(db_det_id, "(NULL)") if db_det_id else "(NULL)",
                "db_det_id": db_det_id,
                "xls_det_name": det_name_by_id.get(expected_id, xls_det_raw),
                "xls_det_id": expected_id,
                "xls_raw": xls_det_raw,
            }
            mismatches.append(entry)
            mismatches_by_db_det[entry["db_det_name"]].append(entry)

    print()
    print(f"  ✓ matches:         {matches:>5}")
    print(f"  ✗ mismatches:      {len(mismatches):>5}")
    print(f"  - no xls row:      {no_xls_row:>5}")
    print(f"  - xls unmatched:   {sum(xls_det_unmatched.values()):>5} ({len(xls_det_unmatched)} distinct names)")

    print()
    print("Top 15 DB detachments by mismatch count:")
    by_db_det = sorted(mismatches_by_db_det.items(), key=lambda x: -len(x[1]))[:15]
    for det_name, rows in by_db_det:
        print(f"  {len(rows):>4}  {det_name}")

    if xls_det_unmatched:
        print()
        print(f"xls detachment names that don't match any DB detachment (top 10):")
        for name, count in xls_det_unmatched.most_common(10):
            print(f"  {count:>4}  {name!r}")

    # Write HTML report
    write_report(matches, mismatches, no_xls_row, xls_det_unmatched, mismatches_by_db_det, by_db_det)
    print(f"\nHTML report -> {REPORT_PATH}")
    return 0


def write_report(matches, mismatches, no_xls_row, xls_unmatched, mismatches_by_db_det, by_db_det):
    css = """
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
             max-width: 1100px; margin: 24px auto; padding: 0 16px; color: #1f2937; }
      h1 { font-size: 22px; margin: 0 0 4px; }
      h2 { font-size: 16px; margin: 24px 0 8px; }
      .sub { color: #6b7280; font-size: 13px; margin-bottom: 16px; }
      .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin: 12px 0; }
      .stat { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; }
      .stat .lbl { font-size: 11px; color: #6b7280; text-transform: uppercase; }
      .stat .val { font-size: 22px; font-weight: 600; margin-top: 4px; tabular-nums; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; }
      th, td { padding: 6px 10px; border-bottom: 1px solid #f3f4f6; text-align: left; vertical-align: top; }
      th { background: #f9fafb; font-weight: 600; }
      .mono { font-family: ui-monospace, Menlo, monospace; font-size: 11px; }
      details { margin: 8px 0; }
      summary { cursor: pointer; font-weight: 600; padding: 4px 0; color: #374151; }
    """
    total = matches + len(mismatches) + no_xls_row + sum(xls_unmatched.values())
    by_db_det_html = "".join(
        f"<tr><td>{len(rows)}</td><td>{det}</td></tr>"
        for det, rows in by_db_det
    )

    detachment_blocks = ""
    for det_name, rows in sorted(mismatches_by_db_det.items(), key=lambda x: -len(x[1])):
        sample_rows = "".join(
            f"<tr><td class='mono'>{r['code']}</td><td>{r['name']}</td>"
            f"<td>{r['xls_det_name']}</td></tr>"
            for r in rows[:200]
        )
        detachment_blocks += f"""
        <details>
          <summary>{det_name} — {len(rows)} guard(s) should move out</summary>
          <table><thead><tr><th>Code</th><th>Name</th><th>Should be at</th></tr></thead>
          <tbody>{sample_rows}</tbody></table>
        </details>"""

    unmatched_html = "".join(
        f"<tr><td>{count}</td><td class='mono'>{name}</td></tr>"
        for name, count in xls_unmatched.most_common(50)
    )

    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Detachment Drift Audit · 2026-05-29</title>
<style>{css}</style></head><body>
<h1>Detachment Drift Audit</h1>
<div class="sub">Comparing <code>employees.detachment_id</code> against xls "Current Detachment". On-duty guards only.</div>
<div class="grid">
  <div class="stat"><div class="lbl">Total on-duty checked</div><div class="val">{total}</div></div>
  <div class="stat"><div class="lbl">✓ Match</div><div class="val">{matches}</div></div>
  <div class="stat"><div class="lbl">✗ Mismatch</div><div class="val">{len(mismatches)}</div></div>
  <div class="stat"><div class="lbl">No xls row</div><div class="val">{no_xls_row}</div></div>
</div>
<div class="stat" style="grid-column: span 4; margin-top: 8px;">
  <div class="lbl">xls detachment names that don't match any DB detachment</div>
  <div class="val">{sum(xls_unmatched.values())} guards / {len(xls_unmatched)} distinct names</div>
</div>

<h2>Top DB detachments by mismatch count</h2>
<table><thead><tr><th>Count</th><th>DB Detachment (current)</th></tr></thead>
<tbody>{by_db_det_html}</tbody></table>

<h2>Per-detachment breakdown — guards that should move OUT</h2>
{detachment_blocks}

<h2>xls detachment names with no DB match</h2>
<table><thead><tr><th>Count</th><th>xls detachment name (raw)</th></tr></thead>
<tbody>{unmatched_html}</tbody></table>
</body></html>"""
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(html, encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
