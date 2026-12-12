"""Generate the 2026-11-24 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1124", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_11_24.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

# The sheet and the report (it carries names) both live OUTSIDE the repo: --sheet is the fresh Glide
# export, --report-dir (default: the sheet's folder) is where the round's report was written.
import argparse
from reseed_sheet_args import add_sheet_args, resolve_paths  # noqa: E402
from reseed_round import sheet_date  # noqa: E402  (the date a sheet's file name starts with)

_ap = argparse.ArgumentParser(description="Append this round's captured notes to its ship report.")
add_sheet_args(_ap)
_args = _ap.parse_args()
m.XLSX_PATH, m.REPORT_PATH = resolve_paths(_args.sheet, _args.report_dir, m.REPORT_NAME)
# The figures below are this round's alone: refuse any other export (a stale $RESEED_SHEET) before reading or writing.
if sheet_date(m.XLSX_PATH) != "2026-11-24":
    print(f"REFUSED: this report is for the 2026-11-24 export but the sheet is dated "
          f"{sheet_date(m.XLSX_PATH)} ({m.XLSX_PATH.name})", file=sys.stderr)
    sys.exit(2)

env = m.load_env()
url = env["NEXT_PUBLIC_SUPABASE_URL"]
key = env["SUPABASE_SERVICE_ROLE_KEY"]
dets = m.http_get_all(url, key, "detachments?select=id,name,status&order=id")
resolver = m.DetachmentResolver(dets)
raw_rows = m.load_rows(resolver)
rows, skipped_same_code, merged_same_name = m.dedupe(raw_rows)
# Same note as prior rounds: this local re-run drops the codeless shadow row but
# KEEPS the codeless-unmatched row (that guard lives in the chunked runner and
# needs DB names), so the survivor count here is 1 higher than the 11,346
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-11-24 chunked --apply run ---
match = {"direct": 11237, "prev_code": 3, "name": 94, "inserted": 12}
changes = {
    "matched": 11334, "status": 155, "detachment": 35, "detach_newly_set": 8,
    "detach_moved": 27, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 7, "email": 7, "sss_number": 0,
    "bir_tin": 0, "philhealth_prn": 0, "atm_number": 34, "net_worth": 1539,
    "start_date": 8, "height": 1,
}
post = {"total_guards": 11166, "with_detachment": 1821, "with_atm": 9530,
        "with_prev_codes": 894, "with_sss": 9244, "with_gender": 10435,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 16},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 15},
    {"from": "on_duty", "to": "on_sick_leave", "n": 14},
    {"from": "on_sick_leave", "to": "on_duty", "n": 10},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 9},
    {"from": "on_duty", "to": "dismissed", "n": 8},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 8},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 7},
    {"from": "on_duty", "to": "suspended", "n": 7},
    {"from": "suspended", "to": "on_duty", "n": 6},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 5},
    {"from": "on_duty", "to": "resigned", "n": 4},
    {"from": "awol_unverified", "to": "on_duty", "n": 3},
    {"from": "for_interview", "to": "backout", "n": 3},
    {"from": "on_duty", "to": "under_investigation", "n": 3},
    {"from": "on_sick_leave", "to": "awol_unverified", "n": 3},
    {"from": "dismissed", "to": "for_interview", "n": 2},
    {"from": "new_guard", "to": "for_interview", "n": 2},
    {"from": "on_duty", "to": "awol_unverified", "n": 2},
    {"from": "on_emergency_leave", "to": "awol_unverified", "n": 2},
    {"from": "on_vacation_leave", "to": "awol_unverified", "n": 2},
    {"from": "under_investigation", "to": "dismissed", "n": 2},
    {"from": "under_investigation", "to": "resigned", "n": 2},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 1},
    {"from": "awol_notice_sent", "to": "awol_unverified", "n": 1},
    {"from": "awol_notice_sent", "to": "dismissed", "n": 1},
    {"from": "awol_notice_sent", "to": "on_duty", "n": 1},
    {"from": "awol_notice_sent", "to": "under_investigation", "n": 1},
    {"from": "awol_permanent", "to": "dismissed", "n": 1},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 1},
    {"from": "for_interview", "to": "awol_unverified", "n": 1},
    {"from": "for_ojt", "to": "on_duty", "n": 1},
    {"from": "new_guard", "to": "for_ojt", "n": 1},
    {"from": "new_guard", "to": "on_duty", "n": 1},
    {"from": "on_duty", "to": "awol_confirmed", "n": 1},
    {"from": "on_sick_leave", "to": "resigned", "n": 1},
    {"from": "resigned", "to": "on_duty", "n": 1},
    {"from": "suspended", "to": "awol_confirmed", "n": 1},
    {"from": "suspended", "to": "for_ojt", "n": 1},
    {"from": "suspended", "to": "on_vacation_leave", "n": 1},
    {"from": "under_investigation", "to": "for_interview", "n": 1},
    {"from": "under_investigation", "to": "on_duty", "n": 1},
    {"from": "under_investigation", "to": "suspended", "n": 1},
]
stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
    # The pre-apply dry run listed exactly one move through an unconfirmed alias (owner-approved
    # 2026-11-13); passing it keeps the report from saying "None" (no name: this script is committed).
    unconfirmed_moves=[{"guard_code": "[code removed]", "name": "(see the dry-run log)", "kind": "moved",
                        "from_detachment": "Planet Sports Mactan Newton",
                        "to_detachment": "Planet Sports Mactan Newtown Cebu"}],
    # Same expression as main() in reseed_employees_from_xls_2026_11_24.py: without it the
    # report's "No guard code in the sheet" section reads "None" for a round that had codeless rows.
    codeless=[r for r in rows if not r["guard_code"]],
)

note = """
<h2>Round notes</h2>
<p class="muted">The export was recomputed to .xlsx with Excel and kept in a folder outside
the repository; the round (apply &rarr; confirming dry run &rarr; name backfill) ran as the
owner's single <code>scripts/reseed_round.py</code> command.
11,346 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,237 / prev_code 3 / name 94 / <b>+12 inserts</b>. The 3 prev_code matches
are re-hired guards who came back under a new code: their code changed and the old code was kept in <code>previous_guard_codes</code>
by design (<code>shrank_prev_codes</code> = 0).
<b>64 movement rows filed, 0 skipped</b> (the dry run said 64; 2 carry the sheet's AWOL date).
<b>34 returns to duty filed</b> (0 without a detachment), as predicted.
Stale-leave sweep closed <b>0</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the 12 new guards and 3
re-coded guards now match <code>direct</code> (11,237 &rarr; 11,252).
Terminal guards with no end date = 0 by the app's own count; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0.</p>
<p class="muted">The "Status transitions" table above is <b>complete</b>: all 43 distinct
transitions the runner printed, adding up to the 155 status changes (the uncapped reseed RPC
from #2058 is live, so the earlier "partial table" caveat no longer applies).</p>

<h2>Import run recorded, export day and statistics</h2>
<p class="muted">Import run <b>#12</b> (<code>source = runner</code>, day 2026-11-24) opened and
closed OK in 93 seconds, with the sheet's export day <b>2026-11-24 recorded</b>
(<code>covered_through</code>), so this import's statistics window ends on the export day. It
holds <b>98</b> provenance rows: 64 out-movements (2 sheet-dated) and 34 filed returns. The 155
status-audit rows written during the run equal the 155 status changes (all with no actor, all
agreeing with the live status), and no in-app status change landed between the export and the
apply. The runner refreshed the Deployment Statistics for <b>120 days</b>
(2026-07-27 &hellip; 2026-11-23) with no failures.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261124</code> (<b>11,416 rows</b>) was
snapshotted <em>before</em> the apply. After the apply: <b>rows vanished 0, lost_atm 0,
lost_net_worth 0, zeroed_net_worth 0, lost_sss 0, lost_tin 0, lost_philhealth 0, lost_email 0,
lost_contact 0, lost_birth_date 0, lost_gender 0, lost_start_date 0, changed_birth_date 0,
changed_full_name 0, shrank_prev_codes 0</b>; <b>changed_guard_code 3</b> = the 3 re-hired guards
above, by design. The anti-join returned exactly <b>12</b> new rows, matching the 12 inserts;
employees 11,416 &rarr; <b>11,428</b>. Inserts by status: for_interview 7, new_guard 3,
on_duty 2; none is missing a guard code.
Status changed on exactly 155 guards, as the audit log says.</p>

<h2>Detachment changes: 35 by the reseed, 30 by the offboarding</h2>
<p class="muted">Against the backup 65 guards have a different detachment. 35 are the reseed's
own count (27 moved, 8 newly set). The other 30 are guards who moved into a permanent-out
status and lost their detachment by design; every guard who lost a detachment is one of them
(30 lost, 30 offboarded). 30 guards moved into a permanent-out status (dismissed 11, awol_permanent 9,
resigned 7, backout 3); 3 moved out of one (dismissed &rarr; for_interview 2, resigned &rarr;
on_duty 1).</p>

<h2>Guard placements through an alias</h2>
<p class="muted">One guard moved from the terminated &ldquo;Planet Sports Mactan Newton&rdquo;
onto the open <b>Planet Sports Mactan Newtown Cebu</b> through the unconfirmed alias the owner
approved on 2026-11-13 (the redirect for the old name is retired in this round's code). Confirmed
live after the apply.</p>

<h2>Licence flags on posted status</h2>
<p class="muted">2 guards were put on a posted status with a missing licence date (the reseed never
skips them): both new inserts. HR must fix the dates.</p>

<h2>Small-field changes reviewed</h2>
<p class="muted">7 email, 7 contact-number and 2 civil-status changes, all well formed.
8 start-date changes, 34 ATM-number changes and 1 height change. No birth date, gender or
religion changed.</p>

<h2>AWOL (Unverified) 11 &rarr; 18</h2>
<p class="muted">Measured on prod against the backup. 11 guards moved in (on_sick_leave 3, on_duty 2,
on_emergency_leave 2, on_vacation_leave 2, awol_notice_sent 1, for_interview 1) and 4 moved
out (on_duty 3, awol_notice_sent 1). The confirming dry run reads 0 status changes, so the 18 match
the sheet.</p>

<h2>Suppressors</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b>, <b>app reassignments protected = 0</b> and <b>moves through unconfirmed
aliases = 1</b> (above). The <code>guard_code</code> rewrite suppression
(invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 0</b>; the SLT&nbsp;-&nbsp;TRT
redirect ran at <code>redirect = 35</code>. Guard-confirmed contact / civil-status protection
touched 0 rows.</p>

<h2>Detachment names that match nothing</h2>
<p class="muted"><b>As this round applied:</b> the runner counted <b>40 unmatched</b> detachment
names (round 22: 41); those rows kept their existing placement; the table above lists the
names.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record (<code>298397268</code>) is still exported and
junk-skipped (16th round). (2) <b>45 rows share a guard code with a different person</b>
and are skipped entirely every round. (3) The codeless shadow row (an older dismissed stint
duplicating a coded guard) and the codeless backout row with an internal double space are
skipped again, as every round.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,530 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs --confirm</code>, run by
<code>reseed_round.py</code>: <b>12 of 12</b> eligible rows patched, 0 PATCH failures, 0 trigger
disagreements. 1 full_name rewrite, a "Jr" suffix moved to the end by design.
Skipped by design: 2 rows whose sheet name has a stray double space or a space before the comma
(patching would rewrite full_name), and the 2 codeless surnames carrying a suffix.</p>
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
