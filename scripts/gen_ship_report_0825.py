"""Generate the 2026-08-25 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0825", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_08_25.py"))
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

# --- captured from the 2026-08-25 chunked --apply run ---
match = {"direct": 10946, "prev_code": 0, "name": 94, "inserted": 27}
changes = {
    "matched": 11040, "status": 133, "detachment": 21, "detach_newly_set": 6,
    "detach_moved": 15, "gender": 0, "civil_status": 9, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 9, "email": 2, "sss_number": 1,
    "bir_tin": 1, "philhealth_prn": 1, "atm_number": 21, "net_worth": 1122,
    "start_date": 6, "height": 0,
}
post = {"total_guards": 11036, "with_detachment": 1784, "with_atm": 9290,
        "with_prev_codes": 884, "with_sss": 9039, "with_gender": 10181,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 12},
    {"from": "awol_unverified", "to": "on_duty", "n": 8},
    {"from": "on_sick_leave", "to": "on_duty", "n": 7},
    {"from": "on_duty", "to": "on_sick_leave", "n": 7},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 5},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 5},
    {"from": "on_duty", "to": "dismissed", "n": 5},
    {"from": "on_sick_leave", "to": "awol_unverified", "n": 5},
    {"from": "suspended", "to": "on_duty", "n": 4},
    {"from": "awol_notice_sent", "to": "resigned", "n": 4},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 4},
    {"from": "for_interview", "to": "backout", "n": 4},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 4},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 4},
    {"from": "on_emergency_leave", "to": "awol_unverified", "n": 4},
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
<p class="muted">Pre-apply backup: <code>backups.employees_backup_20260825</code>
(11,262 rows) &mdash; taken BEFORE the run.
Destructive check against it: <b>lost_end_date 1*, lost_atm 0, lost_net_worth 0,
changed_full_name 0</b>. (*The one end_date that went NULL is <b>[code removed] [name removed], </b>
(backout &rarr; for_interview), a guard who RETURNED from a terminal status, where the
episode trigger correctly clears the exit date. The figure equals the run's
"out of offboard" count exactly.) Employees 11,262 &rarr; <b>11,289 (+27)</b>; the
anti-join phantom test (rows created in the last 3h that are <em>absent</em> from the
pre-apply backup) returns <b>exactly 27</b>, matching the reported insert count &mdash;
no phantom inserts. Name-parts backfill patched <b>27/27</b>; the single reported
"drift" is a double&rarr;single space collapse on new insert <b>[code removed] [name removed], 
Wanhar G.</b>, not a name change (no pre-existing row's <code>full_name</code> moved).
Stale-leave sweep closed 0.
51 movement rows filed, 0 skipped. Curated aliases resolved 68 detachment variant
spellings; 41 tokens remain unmatched (offboarded / augmentation labels).
<code>awol_permanent</code> 893/893 dated (100%); episodes with
<code>end_date &lt; start_date</code> = 0; no future episode starts; terminal guards
pinned to a detachment = 0; <code>guard_null_firstname</code> = 0;
<code>prior_code_orphans</code> / <code>prior_code_underived</code> both 0.
<code>deceased</code> remains 0/35 dated &mdash; structural, the export has no
Date-Deceased column.</p>

<h2>Clean-suppressor streak holds &mdash; second round running</h2>
<p class="muted">Rounds 10 and 11 both reported <b>1 stale offboarding suppressed</b> for
<b>[code removed] [name removed], </b>, whose years-old sheet exit date predated a spurious
episode opened by a misfiled movement. That corruption was repaired live on
2026-08-12 (the movements cancelled, the spurious episode deleted, the employee restored
to <code>resigned</code>). Round 12 imported clean and <b>round 13 does too</b>:
<b>stale offboardings suppressed = 0</b>, <b>name/code conflicts dropped = 0</b>,
<b>app reassignments protected = 0</b>. All three suppressors are still wired in and
still carried forward &mdash; they simply had nothing to fire on. The one guard that
did fire is the long-standing <code>guard_code</code> rewrite suppression (invariant
#16), unchanged at <b>1</b> since round 10.</p>

<h2>Three large exit-date jumps &mdash; checked, all legitimate</h2>
<p class="muted">Thirty-two exit dates moved this round, three of them by a visible
margin: <b>[code removed] [name removed], </b> (+2,143d), <b>[code removed] [name removed], </b>
(+95d) and <b>[code removed] [name removed], </b> (+41d). All three were
<code>awol_permanent</code> in the DB carrying a single closed episode, and the sheet
now reports them <code>dismissed</code> &mdash; i.e. their AWOL cases were formally
closed out, and the new exit date is the date the dismissal was finalised. Every new
end date is <em>after</em> its episode start, so <code>episodes_dates_sane</code> is
never at risk; this is the opposite shape to the round-10 abort (which was an exit date
<em>preceding</em> an open episode). Verified against the DB before the apply.</p>

<h2>Fix at source (Glide) &mdash; both chores still outstanding</h2>
<p class="muted">(1) <b>[code removed] [name removed], </b> &mdash; the duplicate <em>codeless</em>
row for the older codeless stint is <b>still in the export</b> and was dropped again by
<code>drop_codeless_shadow_rows()</code>. The app is immune either way now, but the
duplicate should be deleted at source. (2) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped for the <b>6th</b> round
running; it exists only in Glide (0 rows in <code>public.employees</code>), so it can only
be deleted at source. Also recurring and benign: <b>[name removed], &nbsp;&nbsp;B.</b> is
skipped every round as a codeless row matching no existing employee.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing 5-value exit block (Date Resigned &hellip; ATM Number) is
<b>still written one column left of its headers</b> (<code>shifted -1</code>; 4,443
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
