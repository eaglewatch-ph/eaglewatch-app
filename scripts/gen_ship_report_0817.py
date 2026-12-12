"""Generate the 2026-08-17 reseed ship report WITHOUT re-calling the RPC.

The direct script's main() does a single un-chunked _reseed_employees_run POST
(the multi-MB hang the chunked runner exists to avoid), so we never call it here.
Instead: import the module, re-run the local RPC-free load_rows/dedupe/resolver
for structural + resolver + dedup stats, and hand write_report the match /
changes / trans / post values captured from the chunked --apply run.
"""
import importlib.util, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location(
    "reseed0817", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_08_17.py"))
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
# Same note as prior rounds: this local re-run drops the codeless shadow row but
# KEEPS the codeless-unmatched row (that guard lives in the chunked
# runner and needs DB names), so the survivor count here is 1 higher than the 11,040
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-08-17 chunked --apply run ---
match = {"direct": 10925, "prev_code": 1, "name": 94, "inserted": 20}
changes = {
    "matched": 11020, "status": 107, "detachment": 62, "detach_newly_set": 1,
    "detach_moved": 61, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 2,
    "educational_attainment": 0, "contact_number": 7, "email": 1, "sss_number": 32,
    "bir_tin": 26, "philhealth_prn": 31, "atm_number": 28, "net_worth": 978,
    "start_date": 1, "height": 0,
}
post = {"total_guards": 11016, "with_detachment": 1790, "with_atm": 9290,
        "with_prev_codes": 884, "with_sss": 9043, "with_gender": 10161,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "on_duty", "to": "on_sick_leave", "n": 14},
    {"from": "for_interview", "to": "on_duty", "n": 9},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 9},
    {"from": "awol_unverified", "to": "on_duty", "n": 7},
    {"from": "on_sick_leave", "to": "on_duty", "n": 6},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 6},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 5},
    {"from": "for_interview", "to": "backout", "n": 4},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 3},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 3},
    {"from": "on_duty", "to": "suspended", "n": 2},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 2},
    {"from": "awol_unverified", "to": "under_investigation", "n": 2},
    {"from": "on_duty", "to": "under_investigation", "n": 2},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 2},
]
stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
)

note = """
<h2>Round notes</h2>
<p class="muted">Pre-apply backup: <code>backups.employees_backup_20260817</code>
(11,241 rows, access revoked from anon/authenticated/PUBLIC) &mdash; taken BEFORE the run.
Destructive check against it: <b>lost_end_date 0*, lost_atm 0, lost_net_worth 0,
changed_full_name 0</b>. (*One end_date went NULL: <b>[code removed] [name removed], </b>
(resigned &rarr; on_duty) is a guard who RETURNED from a terminal status, where the
episode trigger correctly clears the exit date. The figure equals the run's
"out of offboard" count exactly.) Employees 11,241 &rarr; <b>11,261 (+20)</b>; of the 26
rows created in the last 3h, 6 were already present in the pre-apply backup (ordinary
app inserts), leaving <b>exactly 20 truly new rows</b> &mdash; no phantom inserts.
Name-parts backfill patched <b>20/20, 0 drift</b>. Stale-leave sweep closed 4 ([name removed], [name removed],
[name removed], [name removed] &mdash; all Ayala East Gallery, all past their due-back date).
56 movement rows filed, 0 skipped. Curated aliases resolved 69 detachment variant
spellings; 41 tokens remain unmatched (offboarded / augmentation labels).
<code>awol_permanent</code> 893/893 dated (100%); episodes with
<code>end_date &lt; start_date</code> = 0; no future episode starts; terminal guards
pinned to a detachment = 0; <code>guard_null_firstname</code> = 0;
<code>prior_code_orphans</code> / <code>prior_code_underived</code> both 0.
<code>deceased</code> remains 0/35 dated &mdash; structural, the export has no
Date-Deceased column.</p>

<h2>The adjacent-code suppression is gone &mdash; as designed</h2>
<p class="muted">Rounds 10 and 11 both reported <b>1 stale offboarding suppressed</b> for
<b>[code removed] [name removed], </b>, whose years-old sheet exit date predated a spurious
episode opened by a misfiled movement. That corruption was repaired live on
2026-08-12 (the movements cancelled, the spurious episode deleted, the employee restored
to <code>resigned</code>). This round he imported clean: <b>stale offboardings suppressed
= 0</b>, exactly the predicted new normal. The suppressor is still wired in and still
carried forward &mdash; it simply had nothing to fire on.</p>

<h2>Fix at source (Glide) &mdash; both chores still outstanding</h2>
<p class="muted">(1) <b>[code removed] [name removed], </b> &mdash; the duplicate <em>codeless</em>
row for the older codeless stint is <b>still in the export</b> and was dropped again by
<code>drop_codeless_shadow_rows()</code>. The app is immune either way now, but the
duplicate should be deleted at source. (2) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped for the <b>5th</b> round
running; it exists only in Glide (0 rows in <code>public.employees</code>), so it can only
be deleted at source. Also recurring and benign: <b>[name removed], &nbsp;&nbsp;B.</b> is
skipped every round as a codeless row matching no existing employee.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing 5-value exit block (Date Resigned &hellip; ATM Number) is
<b>still written one column left of its headers</b> (<code>shifted -1</code>; 4,435
date-like values sitting under "Actual Location Category"). The detector compensated
automatically, as it has since 2026-07-27, and refuses to guess if the layout changes
again. Nothing is blocked by it, but it remains an upstream bug worth fixing in Glide.</p>
"""

p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"shadow_dropped={len(shadow_codeless)} "
      f"alias={resolver.matched_alias} unmatched={sum(resolver.unmatched.values())}")
