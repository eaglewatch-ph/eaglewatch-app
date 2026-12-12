"""Generate the 2026-11-13 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1113", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_11_13.py"))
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
dets = m.http_get_all(url, key, "detachments?select=id,name,status&order=id")
resolver = m.DetachmentResolver(dets)
raw_rows = m.load_rows(resolver)
rows, skipped_same_code, merged_same_name = m.dedupe(raw_rows)
# Same note as prior rounds: this local re-run drops the codeless shadow row but
# KEEPS the codeless-unmatched row (that guard lives in the chunked runner and
# needs DB names), so the survivor count here is 1 higher than the 11,334
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-11-13 chunked --apply run ---
match = {"direct": 11207, "prev_code": 0, "name": 94, "inserted": 33}
changes = {
    "matched": 11301, "status": 139, "detachment": 31, "detach_newly_set": 5,
    "detach_moved": 26, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 3, "email": 3, "sss_number": 44,
    "bir_tin": 35, "philhealth_prn": 44, "atm_number": 25, "net_worth": 1216,
    "start_date": 3, "height": 0,
}
post = {"total_guards": 11154, "with_detachment": 1829, "with_atm": 9509,
        "with_prev_codes": 891, "with_sss": 9244, "with_gender": 10423,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 14},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 13},
    {"from": "on_duty", "to": "on_sick_leave", "n": 12},
    {"from": "suspended", "to": "on_duty", "n": 9},
    {"from": "on_sick_leave", "to": "on_duty", "n": 9},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 8},
    {"from": "on_duty", "to": "under_investigation", "n": 7},
    {"from": "for_interview", "to": "backout", "n": 7},
    {"from": "awol_unverified", "to": "on_duty", "n": 6},
    {"from": "on_duty", "to": "suspended", "n": 6},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 6},
    {"from": "on_duty", "to": "awol_notice_sent", "n": 5},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 3},
    {"from": "on_duty", "to": "dismissed", "n": 3},
    {"from": "on_duty", "to": "awol_unverified", "n": 3},
    {"from": "awol_unverified", "to": "on_vacation_leave", "n": 3},
    {"from": "awol_unverified", "to": "new_guard", "n": 2},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 2},
    {"from": "awol_unverified", "to": "on_sick_leave", "n": 2},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 2},
    {"from": "on_duty", "to": "for_interview", "n": 1},
    {"from": "awol_unverified", "to": "awol_confirmed", "n": 1},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 1},
    {"from": "awol_confirmed", "to": "resigned", "n": 1},
    {"from": "awol_notice_sent", "to": "on_duty", "n": 1},
]
stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
    # The runner computed the pre-apply unconfirmed-alias listing and it was empty ("moves through
    # UNCONFIRMED aliases ... : 0" in -apply.log). None would render "Not computed", contradicting the note.
    unconfirmed_moves=[],
    # Same expression as main() in reseed_employees_from_xls_2026_11_13.py: without it the
    # report's "No guard code in the sheet" section reads "None" for a round that had codeless rows.
    codeless=[r for r in rows if not r["guard_code"]],
)

note = """
<h2>Round notes</h2>
<p class="muted">The export was recomputed to .xlsx with Excel and kept in a folder outside
the repository; the round (apply &rarr; confirming dry run &rarr; name backfill) ran as the
owner's single <code>scripts/reseed_round.py</code> command.
11,334 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,207 / prev_code 0 / name 94 / <b>+33 inserts</b>.
<b>63 movement rows filed, 0 skipped</b>; 6 carry the sheet's AWOL date. The dry run said 62:
its <code>would_file</code> counts matched guards only, and the 63rd is a NEW guard inserted
straight onto sick leave (<code>prior_status</code> null), which <code>filed</code> includes by
design. <b>41 returns to duty filed</b> (0 without a detachment), as predicted.
Stale-leave sweep closed <b>0</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the 33 new guards now
match <code>direct</code> (11,207 &rarr; 11,240).
Terminal guards with no end date = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0.</p>
<p class="muted"><b>The "Status transitions" table above is partial:</b> it lists the 25 largest
of the 37 distinct transitions the runner printed (127 guards). The other 12 single-guard
transitions (139 &minus; 127) were not captured, so the table does not add up to the 139 status
changes; the AWOL and offboarding sections below were measured on prod and are complete.</p>

<h2>Import run recorded, export day and statistics</h2>
<p class="muted">Import run <b>#11</b> (<code>source = runner</code>, day 2026-11-13) opened and
closed OK in 62 seconds, with the sheet's export day <b>2026-11-13 recorded</b>
(<code>covered_through</code>), so this import's statistics window ends on the export day. It
holds <b>104</b> provenance rows: 63 out-movements (6 sheet-dated) and 41 filed returns, one per
guard. The 139 status-audit rows written during the run equal the 139 status changes, and no
app status change landed between the backup and the apply. The runner refreshed the Deployment
Statistics for <b>120 days</b> (2026-07-16 &hellip; 2026-11-12) with no failures.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261113</code> (<b>11,382 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,382 = 11,382). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_tin 0, lost_philhealth 0, lost_email 0, lost_contact 0, lost_birth_date 0,
changed_birth_date 0, changed_full_name 0, changed_guard_code 0, shrank_prev_codes 0</b>.
The anti-join returned exactly <b>33</b> new rows, matching the 33 inserts; employees
11,382 &rarr; <b>11,415</b>. Inserts by status: for_interview 21, new_guard 7, on_duty 3,
on_sick_leave 1, backout 1; none is missing a guard code.</p>

<h2>The 29+1 guards the 201 import could not find are in</h2>
<p class="muted">The 2026-11-13 201 import found guard codes 19457&ndash;19486 missing from
<code>employees</code> (0 of 30 before this round). All 30 were on the sheet and <b>all 30 now
exist</b> (for_interview 21, new_guard 4, on_duty 3, on_sick_leave 1, backout 1), so the next
201 import can attach their documents.</p>

<h2>Detachment changes: 31 by the reseed, 16 by the offboarding</h2>
<p class="muted">Against the backup 47 guards have a different detachment. 31 are the reseed's
own count (26 moved, 5 newly set). The other 16 are guards who moved into a permanent-out
status and lost their detachment by design; every guard who lost a detachment is one of them.
17 guards moved into a permanent-out status (backout 9, dismissed 4, resigned 3,
awol_permanent 1); the 17th had no detachment to lose. 0 moved out of one.</p>

<h2>Small-field changes reviewed</h2>
<p class="muted">3 email, 3 contact-number and 2 civil-status changes, all well formed.
3 start-date changes. No birth date, gender or religion changed.</p>

<h2>AWOL (Unverified) 28 &rarr; 11</h2>
<p class="muted">Measured on prod against the backup. 3 guards moved in (all from on_duty) and
20 moved out (on_duty 6, on_vacation_leave 3, awol_notice_sent 2, new_guard 2,
on_emergency_leave 2, on_sick_leave 2, awol_confirmed 1, backout 1, suspended 1). The
confirming dry run reads 0 status changes, so the 11 match the sheet.</p>

<h2>Suppressors</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b>, <b>app reassignments protected = 0</b> and <b>moves through unconfirmed
aliases = 0</b>. The <code>guard_code</code> rewrite suppression (invariant #16) is unchanged at
<b>1</b>; prior-code <b>markers = 0</b>; the SLT&nbsp;-&nbsp;TRT redirect ran at
<code>redirect = 35</code>.</p>

<h2>Detachment names that match nothing</h2>
<p class="muted"><b>As this round applied:</b> <b>41 rows</b> (round 21: 54) kept their existing
placement because their detachment name matched nothing; the table above lists the names. No
alias was added during this round.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record (<code>298397268</code>) is still exported and
junk-skipped (15th round). (2) <b>45 rows share a guard code with a different person</b>
and are skipped entirely every round. (3) The codeless shadow row (an older dismissed stint
duplicating a coded guard) and the codeless backout row with an internal double space are
skipped again, as every round. (4) The status <code>awol_permament</code> is misspelt in the
export; the import handles it.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,524 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs --confirm</code>, run by
<code>reseed_round.py</code>: <b>33 of 33</b> eligible rows patched, 0 PATCH failures, 0 trigger
disagreements. 3 full_name rewrites, a "Jr" suffix moved to the end by design. Skipped by design:
2 rows whose sheet name has a stray double space or a space before the comma (patching would
rewrite full_name), and the 2 codeless surnames carrying a suffix.</p>
"""

p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"shadow_dropped={len(shadow_codeless)} "
      f"alias={resolver.matched_alias} redirect={resolver.matched_redirect} "
      f"unmatched={sum(resolver.unmatched.values())}")
