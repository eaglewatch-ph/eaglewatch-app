"""Generate the 2026-10-14 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1014", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_10_14.py"))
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
# runner and needs DB names), so the survivor count here is 1 higher than the 11,236
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-10-14 chunked --apply run ---
match = {"direct": 11117, "prev_code": 2, "name": 94, "inserted": 23}
changes = {
    "matched": 11213, "status": 170, "detachment": 37, "detach_newly_set": 6,
    "detach_moved": 31, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 5, "email": 3, "sss_number": 1,
    "bir_tin": 1, "philhealth_prn": 1, "atm_number": 33, "net_worth": 1308,
    "start_date": 6, "height": 0,
}
post = {"total_guards": 11057, "with_detachment": 1805, "with_atm": 9443,
        "with_prev_codes": 889, "with_sss": 9156, "with_gender": 10326,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 13},
    {"from": "on_sick_leave", "to": "on_duty", "n": 13},
    {"from": "on_duty", "to": "on_sick_leave", "n": 11},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 11},
    {"from": "suspended", "to": "on_duty", "n": 10},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 9},
    {"from": "on_duty", "to": "under_investigation", "n": 9},
    {"from": "on_duty", "to": "suspended", "n": 8},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 7},
    {"from": "awol_unverified", "to": "on_duty", "n": 7},
    {"from": "for_interview", "to": "backout", "n": 7},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 4},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 4},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 3},
    {"from": "on_duty", "to": "resigned", "n": 3},
    {"from": "on_duty", "to": "awol_notice_sent", "n": 3},
    {"from": "under_investigation", "to": "on_duty", "n": 3},
    {"from": "suspended", "to": "for_interview", "n": 3},
    {"from": "on_duty", "to": "dismissed", "n": 3},
    {"from": "on_duty", "to": "awol_confirmed", "n": 3},
]
stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=1,
    stale_exits=stale_exits,
)

note = """
<h2>Round notes</h2>
<p class="muted">First round run under the sheet-outside-the-repo rule: the export was
recomputed to .xlsx with Excel (LibreOffice is no longer installed) and kept in a folder
outside the repository. 11,299 data rows, 53 columns, 0 blank names, all five terminal
statuses present. 11,236 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,117 / prev_code 2 / name 94 / <b>+23 inserts</b>.
<b>74 movement rows filed, 1 skipped (no detachment)</b> &mdash; the dry run predicted 73;
one extra row in batch 2. Stale-leave sweep closed <b>0</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the 23 new guards and
both re-coded rehires now match <code>direct</code> (11,117 &rarr; 11,142). 48 sheet rows
name a detachment that does not exist and keep their existing placement (listed above).
Terminal guards with no end date = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261014</code> (<b>11,293 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,293 = 11,293). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_email 0, changed_full_name 0</b>. The anti-join returned exactly <b>23</b> new rows,
matching the 23 inserts; employees 11,293 &rarr; <b>11,316</b>.
<code>changed_guard_code</code> = <b>2</b>, the two <code>prev_code</code> rehires (below).
Inserts by status: for_interview 12, new_guard 4, on_duty 3, awol_unverified 2,
backout 1, on_sick_leave 1.</p>

<h2>Two rehires re-coded through the prev_code arm</h2>
<p class="muted">Glide issued fresh codes and listed the old ones under Previous Codes, so
the RPC promoted the new codes and archived the old. One returns from
<code>resigned</code> to <code>for_interview</code>. <b>The other was <code>on_duty</code>
under the old code and is now <code>new_guard</code> under the new one</b>, with a start
date of 2026-10-14 &mdash; worth an owner glance in Glide to confirm the guard really
re-applied rather than being re-coded by mistake.</p>

<h2>Small-field changes reviewed &mdash; no typos this round</h2>
<p class="muted">The 3 email changes move between real providers (yahoo &rarr; gmail,
company &rarr; gmail, gmail &rarr; icloud); no misspelt domains. The 5 contact-number
changes are full 11-digit numbers. The 6 start-date changes: 4 new hires whose start date
was blank (2026-10-06 &times;2, 2026-10-07, 2026-10-10) plus the two rehires.</p>

<h2>AWOL (Unverified) 21 &rarr; 19</h2>
<p class="muted">Measured on prod against the backup. 22 guards moved into an offboard
status this round (resigned, dismissed, awol_permanent, backout, &hellip;), 2 moved out
(the two rehires).</p>

<h2>Suppressors</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b> and <b>app reassignments protected = 0</b>. The <code>guard_code</code>
rewrite suppression (invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 1</b>
(batch 5, healthy); the SLT&nbsp;-&nbsp;TRT redirect again ran at
<code>redirect = 36</code>.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record (<code>298397268</code>) is still exported and
junk-skipped (12th round). (2) <b>45 rows share a guard code with a different person</b>
and are skipped entirely every round. (3) The codeless shadow row and the codeless row with
an internal double space are skipped again, as every round.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,487 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs</code> (date-agnostic, run
rather than copied) dry run: <b>23 to patch</b> &mdash; exactly the 23 inserts &mdash;
1 full_name rewrite (a "Jr" suffix moved to the end, by design). Two codeless surnames
carrying a suffix are skipped by design. Applied with <code>--confirm</code> by the owner.</p>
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

