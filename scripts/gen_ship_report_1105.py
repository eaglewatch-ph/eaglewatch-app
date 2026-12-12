"""Generate the 2026-11-05 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1105", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_11_05.py"))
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
# needs DB names), so the survivor count here is 1 higher than the 11,301
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-11-05 chunked --apply run ---
match = {"direct": 11185, "prev_code": 0, "name": 94, "inserted": 22}
changes = {
    "matched": 11279, "status": 143, "detachment": 10, "detach_newly_set": 3,
    "detach_moved": 7, "gender": 0, "civil_status": 0, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 3, "email": 2, "sss_number": 22,
    "bir_tin": 21, "philhealth_prn": 22, "atm_number": 29, "net_worth": 1134,
    "start_date": 3, "height": 0,
}
post = {"total_guards": 11122, "with_detachment": 1813, "with_atm": 9492,
        "with_prev_codes": 891, "with_sss": 9197, "with_gender": 10391,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "on_sick_leave", "to": "on_duty", "n": 14},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 13},
    {"from": "for_interview", "to": "on_duty", "n": 12},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 11},
    {"from": "on_duty", "to": "on_sick_leave", "n": 9},
    {"from": "on_duty", "to": "suspended", "n": 8},
    {"from": "suspended", "to": "on_duty", "n": 7},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 7},
    {"from": "on_sick_leave", "to": "awol_unverified", "n": 5},
    {"from": "on_duty", "to": "awol_unverified", "n": 5},
    {"from": "awol_unverified", "to": "on_duty", "n": 4},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 4},
    {"from": "on_duty", "to": "resigned", "n": 4},
    {"from": "on_vacation_leave", "to": "awol_unverified", "n": 4},
    {"from": "new_guard", "to": "for_interview", "n": 3},
    {"from": "awol_notice_sent", "to": "dismissed", "n": 3},
    {"from": "for_ojt", "to": "on_duty", "n": 3},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 3},
    {"from": "on_emergency_leave", "to": "awol_unverified", "n": 2},
    {"from": "on_duty", "to": "awol_notice_sent", "n": 2},
    {"from": "for_interview", "to": "backout", "n": 2},
    {"from": "on_duty", "to": "under_investigation", "n": 2},
    {"from": "under_investigation", "to": "resigned", "n": 2},
    {"from": "new_guard", "to": "on_duty", "n": 2},
    {"from": "on_duty", "to": "dismissed", "n": 2},
]
stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
    # Same expression as main() in reseed_employees_from_xls_2026_11_05.py: without it the
    # report's "No guard code in the sheet" section reads "None" for a round that had codeless rows.
    codeless=[r for r in rows if not r["guard_code"]],
)

note = """
<h2>Round notes</h2>
<p class="muted">The export was recomputed to .xlsx with Excel and kept in a folder outside
the repository; the round (apply &rarr; confirming dry run &rarr; name backfill) ran as the
owner's single <code>scripts/reseed_round.py</code> command.
11,301 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,185 / prev_code 0 / name 94 / <b>+22 inserts</b>.
<b>56 movement rows filed, 0 skipped</b>, exactly as the dry run predicted; 4 carry the
sheet's AWOL date. Stale-leave sweep closed <b>0</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the 22 new guards now
match <code>direct</code> (11,185 &rarr; 11,207).
Terminal guards with no end date = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0.</p>

<h2>Import run recorded (first round through the runner)</h2>
<p class="muted">Import run <b>#10</b> (<code>source = runner</code>, day 2026-11-05) opened and
closed OK, spanning 22 seconds. It holds all <b>56</b> movements, <b>4</b> of them dated from
the sheet. Runs 8 and 9 (10-14, 10-28) stay as <code>backfill</code> records.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261105</code> (<b>11,359 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,359 = 11,359). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_tin 0, lost_philhealth 0, lost_email 0, lost_contact 0, lost_birth_date 0,
changed_birth_date 0, changed_full_name 0, changed_guard_code 0, shrank_prev_codes 0</b>.
The anti-join returned exactly <b>22</b> new rows, matching the 22 inserts; employees
11,359 &rarr; <b>11,381</b>. Inserts by status: for_interview 15, on_duty 5, new_guard 1,
backout 1; none is missing a guard code.</p>

<h2>Detachment changes: 10 by the reseed, 21 by the offboarding</h2>
<p class="muted">Against the backup 31 guards have a different detachment, not the 10 the
reseed counted. The other 21 are exactly the <b>21 guards who moved into a permanent-out
status</b> (resigned 8, dismissed 6, awol_permanent 4, backout 3): each lost its detachment
and none kept one. Nobody else lost a detachment.</p>

<h2>Small-field changes reviewed</h2>
<p class="muted">2 email and 3 contact-number changes, all well formed. 3 start-date
changes. No birth date, gender, civil status or religion changed.</p>

<h2>AWOL (Unverified) 19 &rarr; 28</h2>
<p class="muted">Measured on prod against the backup. 16 guards moved in (from on_duty 5,
on_sick_leave 5, on_vacation_leave 4, on_emergency_leave 2) and 7 moved out (on_duty 4,
for_interview 1, new_guard 1, resigned 1). The confirming dry run reads 0 status changes, so
the 28 match the sheet. 21 guards moved into an offboard status this round, 0 moved out.</p>

<h2>Suppressors</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b> and <b>app reassignments protected = 0</b>. The <code>guard_code</code>
rewrite suppression (invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 0</b>;
the SLT&nbsp;-&nbsp;TRT redirect ran at <code>redirect = 35</code>.</p>

<h2>Detachment names that match nothing</h2>
<p class="muted"><b>As this round applied:</b> <b>54 rows over 14 names</b> (46 rows on the 10-14
sheet) kept their existing placement; 9 of those guards are active. Four looked like spelling
differences an alias would settle (Planet Sports Mactan Outlet Cebu, Planet Sports Pavia Iloilo,
and the two McDo roving names). Planet Sports Mactan Newton Cebu and Accenture Cybergate Three
resemble only terminated detachments. Foot Locker Central Bloc Cebu and Sports Direct Subic have
no clear match. No alias was added during this round.</p>
<p class="muted"><b>Why the table above can differ:</b> the figures in the paragraph above are
the round-21 history. The &ldquo;Unmatched detachment names&rdquo; table and the &ldquo;Resolved
(curated alias)&rdquo; counter are recomputed each time this script runs, against the alias map
as of that run. The four names above were aliased on 2026-11-05, <i>after</i> round 21 applied,
so a re-run lists 4 fewer unmatched names (10 distinct, not 14) and counts those rows as alias
matches. Those four aliases are placement-unconfirmed; see
<code>UNCONFIRMED_ALIAS_KEYS</code> in <code>scripts/detachment_aliases.py</code>.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record (<code>298397268</code>) is still exported and
junk-skipped (14th round). (2) <b>45 rows share a guard code with a different person</b>
and are skipped entirely every round. (3) The codeless shadow row and the codeless row with
an internal double space are skipped again, as every round. (4) The status
<code>awol_permament</code> is misspelt in the export; the import handles it.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,521 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs --confirm</code>, run by
<code>reseed_round.py</code>: <b>22 of 22</b> eligible rows patched, 0 PATCH failures, 0 trigger
disagreements. 1 full_name rewrite, a "Jr" suffix moved to the end by design. Skipped by design:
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
