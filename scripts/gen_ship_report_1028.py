"""Generate the 2026-10-28 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1028", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_10_28.py"))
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
# KEEPS the codeless-unmatched row (that guard lives in the chunked runner and
# needs DB names), so the survivor count here is 1 higher than the 11,279
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-10-28 chunked --apply run ---
match = {"direct": 11140, "prev_code": 2, "name": 94, "inserted": 43}
changes = {
    "matched": 11236, "status": 203, "detachment": 35, "detach_newly_set": 5,
    "detach_moved": 30, "gender": 0, "civil_status": 4, "religion": 0, "birth_date": 1,
    "educational_attainment": 0, "contact_number": 10, "email": 4, "sss_number": 17,
    "bir_tin": 15, "philhealth_prn": 17, "atm_number": 34, "net_worth": 1940,
    "start_date": 7, "height": 0,
}
post = {"total_guards": 11100, "with_detachment": 1810, "with_atm": 9472,
        "with_prev_codes": 891, "with_sss": 9175, "with_gender": 10369,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "on_duty", "to": "on_sick_leave", "n": 17},
    {"from": "on_duty", "to": "resigned", "n": 15},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 14},
    {"from": "for_interview", "to": "on_duty", "n": 13},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 12},
    {"from": "under_investigation", "to": "on_duty", "n": 12},
    {"from": "on_sick_leave", "to": "on_duty", "n": 10},
    {"from": "on_duty", "to": "suspended", "n": 9},
    {"from": "suspended", "to": "on_duty", "n": 9},
    {"from": "awol_permanent", "to": "dismissed", "n": 7},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 7},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 6},
    {"from": "on_duty", "to": "awol_unverified", "n": 6},
    {"from": "on_duty", "to": "dismissed", "n": 6},
    {"from": "for_interview", "to": "backout", "n": 5},
    {"from": "awol_notice_sent", "to": "resigned", "n": 4},
    {"from": "on_duty", "to": "under_investigation", "n": 4},
    {"from": "new_guard", "to": "backout", "n": 4},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 4},
    {"from": "on_duty", "to": "awol_notice_sent", "n": 3},
    {"from": "on_sick_leave", "to": "awol_notice_sent", "n": 2},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 2},
    {"from": "new_guard", "to": "on_duty", "n": 2},
    {"from": "under_investigation", "to": "dismissed", "n": 2},
    {"from": "awol_confirmed", "to": "on_duty", "n": 2},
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
<p class="muted">The export was recomputed to .xlsx with Excel and kept in a folder outside
the repository; the whole round (apply &rarr; confirming dry run &rarr; name backfill) ran
as the owner's single <code>scripts/reseed_round.py</code> command for the first time.
11,279 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,140 / prev_code 2 / name 94 / <b>+43 inserts</b>.
<b>72 movement rows filed, 0 skipped</b> &mdash; the dry run predicted 70; one extra row
each in batches 2 and 6. Stale-leave sweep closed <b>0</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the 43 new guards and
both re-coded rehires now match <code>direct</code> (11,140 &rarr; 11,185). 54 sheet rows
name a detachment that does not exist and keep their existing placement (listed above).
Terminal guards with no end date = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261028</code> (<b>11,316 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,316 = 11,316). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_email 0, changed_full_name 0</b>. The anti-join returned exactly <b>43</b> new rows,
matching the 43 inserts; employees 11,316 &rarr; <b>11,359</b>.
<code>changed_guard_code</code> = <b>2</b>, the two <code>prev_code</code> rehires (below).
Inserts by status: for_interview 18, on_duty 12, new_guard 6, for_ojt 2, backout 2,
on_sick_leave 2, awol_unverified 1.</p>

<h2>Two rehires re-coded through the prev_code arm</h2>
<p class="muted">Glide issued fresh codes and listed the old ones under Previous Codes, so
the RPC promoted the new codes and archived the old (one previous code each), both with a
start date of 2026-10-27. One returns from <code>resigned</code> (2025) to
<code>new_guard</code>. <b>The other was <code>dismissed</code> after a June 2026 stint and
is now <code>for_ojt</code></b> &mdash; worth an owner glance to confirm rehiring a
dismissed guard was intended. These are the round&rsquo;s 2 &ldquo;out of offboard&rdquo;
transitions.</p>

<h2>Small-field changes reviewed</h2>
<p class="muted">The 4 email changes: company &rarr; gmail, yahoo &rarr; gmail and two
gmail &rarr; gmail address changes; no misspelt domains. The 10 contact-number changes are
all full 11-digit numbers. The 7 start-date changes: 5 guards whose start date was blank
(2026-10-14 &times;4, 2026-10-26) plus the two rehires. <b>One birth date changed month
only</b> (September &rarr; January, same day and year) &mdash; a correction or a typo in
Glide; worth a glance.</p>

<h2>AWOL (Unverified) 19 &rarr; 19</h2>
<p class="muted">Measured on prod against the backup. 48 guards moved into an offboard
status this round (resigned, dismissed, awol_permanent, backout, &hellip;), 2 moved out
(the two rehires). Seven <code>awol_permanent</code> guards were closed out as
<code>dismissed</code>.</p>

<h2>Suppressors</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b> and <b>app reassignments protected = 0</b>. The <code>guard_code</code>
rewrite suppression (invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 0</b>;
the SLT&nbsp;-&nbsp;TRT redirect again ran at <code>redirect = 36</code>.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record (<code>298397268</code>) is still exported and
junk-skipped (13th round). (2) <b>45 rows share a guard code with a different person</b>
and are skipped entirely every round. (3) The codeless shadow row and the codeless row with
an internal double space are skipped again, as every round.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,513 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs --confirm</code>, run by
<code>reseed_round.py</code>: <b>41 of 43</b> new rows patched, 0 PATCH failures, 0 trigger
disagreements. 4 full_name rewrites, each a "Jr" suffix moved to the end by design; in one
of them the sheet's surname also carries a trailing "V", which stays in the surname &mdash;
worth checking in Glide. Skipped by design: 2 new rows whose sheet name has a stray double
space or a space before the comma (patching would rewrite full_name), and the 2 codeless
surnames carrying a suffix.</p>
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

