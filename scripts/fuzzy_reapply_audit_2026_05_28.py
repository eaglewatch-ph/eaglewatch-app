#!/usr/bin/env python3
"""
Fuzzy-match audit: find probable additional reapplies the xls source
didn't flag.

For each guard in DB with a NULL guard_code AND status='resigned'
(typical "lost their old code" pattern), find guards with a CURRENT
code whose full_name is >=0.88 similar (difflib ratio). Surface as
HTML for HR review.

This is read-only — no DB writes. Output: 2026-05-28-fuzzy-reapply-audit.html, written next to
$RESEED_SHEET (a fresh Glide export kept outside the repo; the report carries names, so it is
never written inside the repo).
"""
from __future__ import annotations
import datetime as dt
import difflib
import json
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util
spec = importlib.util.spec_from_file_location(
    "reseed_main",
    Path(__file__).resolve().parent / "reseed_employees_from_xls_2026_05_28.py",
)
main_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_mod)
from reseed_sheet_args import report_path, require_sheet  # noqa: E402


THRESHOLD = 0.88  # match ratio; tune up for stricter, down for looser
# The report carries names: it goes next to the sheet ($RESEED_SHEET, kept outside the repo), never in the repo.
REPORT_PATH = report_path(None, require_sheet(), "2026-05-28-fuzzy-reapply-audit.html")


def get_all_employees(url: str, key: str) -> list[dict]:
    rows: list[dict] = []
    offset = 0
    while True:
        req = urllib.request.Request(
            f"{url}/rest/v1/employees?select=id,full_name,guard_code,status,previous_guard_codes,person_group_id"
            f"&employee_type=eq.guard&limit=1000&offset={offset}",
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            batch = json.loads(resp.read())
        rows.extend(batch)
        if len(batch) < 1000:
            break
        offset += 1000
    return rows


def normalize_name(s: str) -> str:
    return (s or "").lower().strip()


def main() -> int:
    env = main_mod.load_env()
    url = env["NEXT_PUBLIC_SUPABASE_URL"]
    key = env["SUPABASE_SERVICE_ROLE_KEY"]

    print("Fetching all guards ...")
    rows = get_all_employees(url, key)
    print(f"  {len(rows)} guards loaded")

    # Two pools:
    coded = [r for r in rows if r.get("guard_code")]
    uncoded = [r for r in rows if not r.get("guard_code")]
    print(f"  with code: {len(coded)}, without: {len(uncoded)}")

    # Build coded names index for fast retrieval
    coded_names = [(r, normalize_name(r["full_name"])) for r in coded if r.get("full_name")]

    pairs: list[dict] = []
    print(f"Fuzzy-matching uncoded against coded (threshold {THRESHOLD}) ...")
    for u in uncoded:
        uname = normalize_name(u.get("full_name") or "")
        if len(uname) < 6:
            continue
        # Skip if already linked via person_group_id to a coded row
        u_pgid = u.get("person_group_id")
        if u_pgid and any(c["person_group_id"] == u_pgid and c.get("guard_code") for c in coded):
            continue
        # difflib.get_close_matches gives top-N closest
        candidates = difflib.get_close_matches(
            uname, [n for _, n in coded_names], n=3, cutoff=THRESHOLD,
        )
        for cand in candidates:
            # find the coded record by name (first match)
            for r, n in coded_names:
                if n == cand:
                    ratio = difflib.SequenceMatcher(None, uname, n).ratio()
                    pairs.append({
                        "uncoded": u,
                        "coded": r,
                        "ratio": ratio,
                    })
                    break

    # Sort by ratio desc
    pairs.sort(key=lambda p: -p["ratio"])
    print(f"  found {len(pairs)} candidate pairs")

    # Emit HTML report
    rows_html: list[str] = []
    for p in pairs[:500]:
        u, c = p["uncoded"], p["coded"]
        ratio_pct = f"{p['ratio']*100:.1f}%"
        u_link = f'<a href="/dashboard/admin/human-resources/employees/{u["id"]}">{(u["full_name"] or "").replace("<","&lt;")}</a>'
        c_link = f'<a href="/dashboard/admin/human-resources/employees/{c["id"]}">{(c["full_name"] or "").replace("<","&lt;")}</a>'
        rows_html.append(
            f"<tr><td>{ratio_pct}</td>"
            f"<td>{u_link}<br><span class='muted'>{u.get('status','')}</span></td>"
            f"<td>{c_link} <span class='mono'>{c.get('guard_code','')}</span><br>"
            f"<span class='muted'>{c.get('status','')}</span></td></tr>"
        )

    css = """
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
             max-width: 1100px; margin: 24px auto; padding: 0 16px; color: #1f2937; }
      h1 { font-size: 22px; margin: 0 0 4px; }
      .sub { color: #6b7280; font-size: 13px; margin-bottom: 24px; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; }
      th, td { padding: 8px 12px; border-bottom: 1px solid #f3f4f6; text-align: left; vertical-align: top; }
      th { background: #f9fafb; font-weight: 600; }
      .muted { color: #9ca3af; font-size: 11px; }
      .mono { font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #6b7280; }
      a { color: #1d4ed8; text-decoration: none; }
      a:hover { text-decoration: underline; }
    """
    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Fuzzy reapply audit - 2026-05-28</title>
<style>{css}</style></head><body>
<h1>Probable reapplies — fuzzy name match</h1>
<div class="sub">
  Generated: {dt.datetime.now().isoformat(timespec='seconds')} &middot;
  Threshold: {THRESHOLD} &middot; Pairs found: {len(pairs)}
</div>
<p>Each row pairs a guard with <strong>no current code</strong> against a guard with a current code whose name is similar. HR should confirm whether they're the same person (link via person_group_id, archive duplicate) or distinct people.</p>
<table>
<thead><tr><th>Match</th><th>Uncoded (probable old record)</th><th>Coded (probable current record)</th></tr></thead>
<tbody>
{''.join(rows_html) if rows_html else '<tr><td colspan="3" class="muted">No matches at this threshold.</td></tr>'}
</tbody>
</table>
</body></html>"""

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(html, encoding="utf-8")
    print(f"Wrote {REPORT_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
