"""Generate the 2026-09-30 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0930", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_09_30.py"))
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
# runner and needs DB names), so the survivor count here is 1 higher than the 11,202
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-09-30 chunked --apply run ---
match = {"direct": 11075, "prev_code": 2, "name": 94, "inserted": 31}
changes = {
    "matched": 11171, "status": 195, "detachment": 37, "detach_newly_set": 6,
    "detach_moved": 31, "gender": 0, "civil_status": 4, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 9, "email": 7, "sss_number": 12,
    "bir_tin": 11, "philhealth_prn": 12, "atm_number": 72, "net_worth": 1330,
    "start_date": 8, "height": 0,
}
post = {"total_guards": 11023, "with_detachment": 1810, "with_atm": 9411,
        "with_prev_codes": 886, "with_sss": 9120, "with_gender": 10292,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "awol_unverified", "to": "on_duty", "n": 28},
    {"from": "for_interview", "to": "on_duty", "n": 17},
    {"from": "on_duty", "to": "on_sick_leave", "n": 17},
    {"from": "on_duty", "to": "suspended", "n": 13},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 9},
    {"from": "suspended", "to": "on_duty", "n": 9},
    {"from": "new_guard", "to": "on_duty", "n": 8},
    {"from": "for_interview", "to": "backout", "n": 6},
    {"from": "on_duty", "to": "resigned", "n": 5},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 4},
    {"from": "on_duty", "to": "under_investigation", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 4},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 4},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 4},
    {"from": "awol_permanent", "to": "dismissed", "n": 3},
    {"from": "awol_unverified", "to": "resigned", "n": 3},
    {"from": "awol_unverified", "to": "on_sick_leave", "n": 3},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 3},
    {"from": "on_duty", "to": "awol_confirmed", "n": 3},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 3},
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
<p class="muted">11,202 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,075 / prev_code 2 / name 94 / <b>+31 inserts</b>.
<b>77 movement rows filed, 0 skipped.</b> Stale-leave sweep closed <b>3</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the round is fully
idempotent and settled, and the 31 new guards plus the 2 re-coded rehires now match
<code>direct</code> (11,075 &rarr; 11,108). 46 sheet rows name a detachment that does not
exist and keep their existing placement (listed above). <code>awol_permanent</code>
<b>910/910 dated (100%)</b>; episodes with <code>end_date &lt; start_date</code> = 0; no
future start dates; terminal guards pinned to a detachment = 0;
<code>prior_code_orphans</code> / <code>prior_code_underived</code> both 0.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20260930</code> (<b>11,251 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,251 = 11,251). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_email 0, changed_full_name 0</b>. The anti-join returned exactly <b>31</b> new rows,
matching the 31 inserts; employees 11,251 &rarr; <b>11,282</b>.
<code>changed_guard_code</code> = <b>2</b>, both the <code>prev_code</code> arm working as
designed (below).</p>

<h2>Two rehires re-coded through the prev_code arm</h2>
<p class="muted">Glide issued fresh codes to two returning guards and lists the old code
under Previous Codes, so the RPC promoted the new code and archived the old one:
<b>[name removed], </b> [code removed] &rarr; [code removed] (resigned &rarr;
<code>for_interview</code>, an earlier start date &rarr; a later one; previous codes now
[code removed], [code removed]) and <b>[name removed], </b> [code removed] &rarr; [code removed] (dismissed
&rarr; <code>for_interview</code>, an earlier start date &rarr; a later one). These are the round's
2 &ldquo;out of offboard&rdquo; transitions. The second guard was previously
<em>dismissed</em>; the re-hire is HR&rsquo;s call, noted here only so it is visible.</p>

<h2>Out Guards 125 &rarr; 112; AWOL (Unverified) 55 &rarr; 11</h2>
<p class="muted">Measured on prod against the backup (the 12 out statuses plus
<code>awol_notice_sent</code>). The dominant block is again <b>28 guards sitting in
<code>awol_unverified</code> who had actually returned to duty</b>; 2 of the 31 inserts
arrive already out (1 <code>awol_unverified</code>, 1 <code>on_emergency_leave</code>).
Inserts by status: for_interview 13, on_duty 9, new_guard 5, backout 2, awol_unverified 1,
on_emergency_leave 1.</p>

<h2>The sweep closed a different 3 than the dry run named &mdash; correct</h2>
<p class="muted">The dry run predicted [name removed], [name removed] and [name removed]; the apply closed [name removed],
[name removed] and <b>[name removed], </b> The sweep runs <em>after</em> the import: the sheet moved
<b>[name removed], </b> on_duty &rarr; <code>on_sick_leave</code> (nothing left to close),
and returned <b>another guard</b> on_emergency_leave &rarr; on_duty, which made the lapsed leave
sweepable. A further guard&rsquo;s detachment reads differently in the two runs because the import
moved that guard. A dry run models the sweep against <em>current</em> state; compare the two only
after an apply.</p>

<h2>Independent cross-check</h2>
<p class="muted"><code>scripts/reconcile-profiling-dryrun.mjs</code> agreed with the
authoritative dry run on every field it models: matched 11,171; civil_status 4,
contact_number 9, email 7 (1 fill + 6 overwrites), sss 12, bir_tin 11, philhealth 12,
atm 72, start_date 8, net_worth 1,330. (<code>status</code> and <code>detachment</code> are
not modelled by the checker &mdash; a 0 there is not evidence.)</p>

<h2>Clean-suppressor streak holds &mdash; seventh round running</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b> and <b>app reassignments protected = 0</b> (last round&rsquo;s four &mdash;
[name removed], [name removed], [name removed], [name removed] &mdash; have cleared). The <code>guard_code</code>
rewrite suppression (invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 0</b>
on all twelve batches; the SLT&nbsp;-&nbsp;TRT redirect again ran at
<code>redirect = 36</code>.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) <b>[name removed], </b> ([code removed]): the sheet changes his email from
<code>[email removed]</code> to <code>[email removed]</code> (the second with a misspelled domain) &mdash; almost
certainly a typo, and the sheet is master, so it was written. Correct it in Glide (or in the
app, then in Glide). (2) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped (10th round). (3) <b>45 rows
share a guard code with a different person</b> and are skipped entirely every round.
(4) <b>[name removed], </b> codeless shadow row and <b>[name removed], &nbsp;&nbsp;B.</b>
(internal double space) are skipped again, as every round.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,475 date-like values under "Actual Location
Category"); the header row is identical to 2026-09-18. The detector compensated
automatically.</p>

<h2>&#10003; Name-parts backfill done</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs --confirm</code> (the
script is date-agnostic, so it was run rather than copied): <b>31/31 patched, 0 PATCH
failures, 0 trigger disagreements</b>; one predicted full_name rewrite ([code removed]
&ldquo;[name removed] , &rdquo; &rarr; &ldquo;[name removed], &rdquo;). Guards
with a null <code>first_name</code> now read <b>0</b>. Two codeless surnames carrying a
suffix ([name removed], [name removed]) are skipped by design &mdash; renaming them would
detach them from their sheet row.</p>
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
