"""Generate the 2026-07-20 reseed ship report WITHOUT re-calling the RPC.

The direct script's main() does a single un-chunked _reseed_employees_run POST
(the 7.6 MB hang the chunked runner exists to avoid), so we never call it here.
Instead: import the module, re-run the local RPC-free load_rows/dedupe/resolver
for structural + resolver + dedup stats, and hand write_report the match /
changes / trans / post values captured from the chunked --apply run.
"""
import importlib.util, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location(
    "reseed0720", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_07_20.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

# The sheet and the report (it carries names) both live OUTSIDE the repo: --sheet is the fresh Glide
# export, --report-dir (default: the sheet's folder) is where the round's report was written.
import argparse
from reseed_sheet_args import add_sheet_args, resolve_paths  # noqa: E402

_ap = argparse.ArgumentParser(description="Append this round's captured notes to its ship report.")
add_sheet_args(_ap)
_args = _ap.parse_args()
m.XLSX_PATH, m.REPORT_PATH = resolve_paths(_args.sheet, _args.report_dir, m.REPORT_NAME)

env = m.load_env()
url = env["NEXT_PUBLIC_SUPABASE_URL"]
key = env["SUPABASE_SERVICE_ROLE_KEY"]
dets = m.http_get(url, key, "detachments?select=id,name,status&limit=5000")
resolver = m.DetachmentResolver(dets)
raw_rows = m.load_rows(resolver)
rows, skipped_same_code, merged_same_name = m.dedupe(raw_rows)

# --- captured from the 2026-07-20 chunked --apply run (apply-0720.log) ---
match = {"direct": 10812, "prev_code": 3, "name": 94, "inserted": 31}
changes = {
    "matched": 10909, "status": 178, "detachment": 8711, "detach_newly_set": 8661,
    "detach_moved": 50, "gender": 0, "civil_status": 0, "religion": 0, "birth_date": 1,
    "educational_attainment": 0, "contact_number": 6, "email": 5, "sss_number": 1,
    "bir_tin": 1, "philhealth_prn": 0, "atm_number": 0, "net_worth": 1565,
    "start_date": 6, "height": 1,
}
post = {"total_guards": 10938, "with_detachment": 1812, "with_atm": 9015,
        "with_prev_codes": 877, "with_sss": 8943, "with_gender": 10065}
trans = [
    {"from": "awol_unverified", "to": "on_duty", "n": 29},
    {"from": "for_interview", "to": "on_duty", "n": 17},
    {"from": "on_duty", "to": "on_sick_leave", "n": 13},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 10},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 7},
    {"from": "suspended", "to": "on_duty", "n": 6},
    {"from": "on_duty", "to": "dismissed", "n": 6},
    {"from": "on_duty", "to": "under_investigation", "n": 5},
    {"from": "on_duty", "to": "suspended", "n": 5},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 4},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 4},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 4},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 3},
    {"from": "awol_confirmed", "to": "on_duty", "n": 3},
]

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1,
)

# Append a post-apply cleanup note (junk-guard + count settlement).
note = """
<h2>Post-apply cleanup</h2>
<p>The apply inserted 31 rows, one of which was a recurring junk/test artifact
(<code>[name removed]  ,  data</code>, code <code>298397268</code>) that lives
in the Glide source. It was deleted after apply (verified zero references), and a
durable skip-guard (<code>scripts/reseed_junk_codes.py</code>) was wired into the
loader so future reseeds never re-insert it.</p>
<div class="grid">
  <div class="stat"><div class="lbl">Legit new guards</div><div class="val">30</div></div>
  <div class="stat"><div class="lbl">Junk removed</div><div class="val">1</div></div>
  <div class="stat"><div class="lbl">Employees before</div><div class="val">11,139</div></div>
  <div class="stat"><div class="lbl">Employees after</div><div class="val">11,169</div></div>
</div>
<p class="muted">Pre-apply backup: <code>public.employees_backup_20260720</code>
(11,139 rows, access revoked from anon/authenticated/PUBLIC). Stale-leave sweep
closed 4 returned-from-leave guards. Curated aliases resolved 68 detachment
variant spellings; 37 tokens remain unmatched (offboarded/augmentation labels).</p>
"""
p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"alias={resolver.matched_alias} unmatched={sum(resolver.unmatched.values())}")
