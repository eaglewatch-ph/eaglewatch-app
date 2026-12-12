"""Generate the 2026-08-05 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0805", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_08_05.py"))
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

# --- captured from the 2026-08-05 chunked --apply run (apply2.log) ---
# NB: the round's FIRST apply attempt aborted at batch 2 of 11 on the stale
# exit date (one returned guard) and had already committed batch 1, which inserted 4
# guards. This successful re-run therefore reports inserted=32; the round's true
# total is 36, which is what `created_at >= now() - 3h` shows in the DB.
match = {"direct": 10864, "prev_code": 7, "name": 96, "inserted": 36}
changes = {
    "matched": 10967, "status": 158, "detachment": 39, "detach_newly_set": 9,
    "detach_moved": 30, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 1,
    "educational_attainment": 0, "contact_number": 7, "email": 4, "sss_number": 3,
    "bir_tin": 2, "philhealth_prn": 3, "atm_number": 32, "net_worth": 1275,
    "start_date": 9, "height": 1,
}
post = {"total_guards": 10976, "with_detachment": 1774, "with_atm": 9240,
        "with_prev_codes": 883, "with_sss": 8965, "with_gender": 10121,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "awol_unverified", "to": "on_duty", "n": 24},
    {"from": "for_interview", "to": "on_duty", "n": 11},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 9},
    {"from": "on_duty", "to": "resigned", "n": 9},
    {"from": "on_duty", "to": "on_sick_leave", "n": 9},
    {"from": "on_duty", "to": "suspended", "n": 7},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 7},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 6},
    {"from": "on_duty", "to": "dismissed", "n": 6},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 5},
    {"from": "on_duty", "to": "awol_confirmed", "n": 4},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 3},
    {"from": "on_duty", "to": "awol_notice_sent", "n": 3},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 3},
]
# Redacted (#3104): the original row was real data; only its count (1) is kept.
stale_exits = [{"guard_code": "[code removed]", "name": "[name removed]", "status": "[removed]",
                "exit_date": "[date removed]", "episode_start": "[date removed]"}]

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=1,
    stale_exits=stale_exits,
)

note = """
<h2>Round notes</h2>
<p class="muted">Pre-apply backup: <code>public.employees_backup_20260805</code>
(11,175 rows, access revoked from anon/authenticated/PUBLIC) — taken BEFORE the run,
closing the standing chore that the 07-27 round skipped. Destructive check against it:
<b>lost_end_date 0, lost_atm 0, lost_net_worth 0</b> (the 7 end_dates that went NULL are
guards who returned from a terminal status, where the episode trigger correctly clears it).
Name-parts backfill patched 60/60. Stale-leave sweep closed 0. Curated aliases resolved 68
detachment variant spellings; 40 tokens remain unmatched (offboarded / augmentation labels).</p>
<p class="muted">This round also shipped migration
<code>20260805170000_episode_close_clamp_end_date.sql</code>, which clamps the episode-close
path so no writer can ever end an episode before it starts.</p>
"""
p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"alias={resolver.matched_alias} unmatched={sum(resolver.unmatched.values())}")
