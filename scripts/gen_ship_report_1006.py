"""Generate the 2026-10-06 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed1006", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_10_06.py"))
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
# runner and needs DB names), so the survivor count here is 1 higher than the 11,213
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-10-06 chunked --apply run ---
match = {"direct": 11107, "prev_code": 1, "name": 94, "inserted": 11}
changes = {
    "matched": 11202, "status": 140, "detachment": 17, "detach_newly_set": 4,
    "detach_moved": 13, "gender": 0, "civil_status": 3, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 3, "email": 2, "sss_number": 28,
    "bir_tin": 26, "philhealth_prn": 27, "atm_number": 25, "net_worth": 1066,
    "start_date": 4, "height": 0,
}
post = {"total_guards": 11034, "with_detachment": 1804, "with_atm": 9433,
        "with_prev_codes": 887, "with_sss": 9151, "with_gender": 10303,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "on_duty", "to": "on_sick_leave", "n": 15},
    {"from": "on_sick_leave", "to": "on_duty", "n": 15},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 11},
    {"from": "on_duty", "to": "under_investigation", "n": 9},
    {"from": "on_duty", "to": "suspended", "n": 8},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 7},
    {"from": "on_duty", "to": "awol_unverified", "n": 6},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 6},
    {"from": "for_interview", "to": "backout", "n": 5},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 5},
    {"from": "suspended", "to": "on_duty", "n": 5},
    {"from": "for_interview", "to": "on_duty", "n": 5},
    {"from": "awol_unverified", "to": "on_duty", "n": 5},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 4},
    {"from": "on_duty", "to": "resigned", "n": 3},
    {"from": "new_guard", "to": "for_interview", "n": 3},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 3},
    {"from": "on_duty", "to": "dismissed", "n": 2},
    {"from": "suspended", "to": "resigned", "n": 2},
    {"from": "on_duty", "to": "for_interview", "n": 2},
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
<p class="muted">11,213 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,107 / prev_code 1 / name 94 / <b>+11 inserts</b>.
<b>66 movement rows filed, 0 skipped.</b> Stale-leave sweep closed <b>1</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the round is fully
idempotent and settled, and the 11 new guards plus the re-coded rehire now match
<code>direct</code> (11,107 &rarr; 11,119). 46 sheet rows name a detachment that does not
exist and keep their existing placement (listed above). <code>awol_permanent</code>
<b>912/912 dated (100%)</b>; terminal guards with no end date = 0;
<code>prior_code_orphans</code> / <code>prior_code_underived</code> both 0.</p>

<h2>&#10003; Pre-apply backup taken &mdash; every destructive check clean</h2>
<p class="muted"><code>backups.employees_backup_20261006</code> (<b>11,282 rows</b>) was
snapshotted <em>before</em> the apply and verified against live (11,282 = 11,282). After
the apply: <b>rows vanished 0, lost_atm 0, lost_net_worth 0, zeroed_net_worth 0, lost_sss 0,
lost_email 0, changed_full_name 0</b>. The anti-join returned exactly <b>11</b> new rows,
matching the 11 inserts; employees 11,282 &rarr; <b>11,293</b>.
<code>changed_guard_code</code> = <b>1</b>, the <code>prev_code</code> arm working as
designed (below). Inserts by status: for_interview 6, new_guard 3, for_ojt 1,
awol_unverified 1.</p>

<h2>One rehire re-coded through the prev_code arm</h2>
<p class="muted">Glide issued a fresh code to a returning guard and lists the old code
under Previous Codes, so the RPC promoted the new code and archived the old one:
<b>[name removed], </b> [code removed] &rarr; [code removed] (backout &rarr; <code>for_interview</code>,
an earlier start date &rarr; a later one; previous codes now [code removed]). This is the round&rsquo;s
1 &ldquo;out of offboard&rdquo; transition. His email and contact number were refreshed
from the sheet in the same pass.</p>

<h2>Small-field changes reviewed &mdash; no typos this round</h2>
<p class="muted">Both email changes move a guard off a generated company address onto a
personal Gmail ([name removed] [code removed], [name removed] [code removed]). The 4 start-date changes are 3 new hires whose
start date was blank ([name removed] [code removed], [name removed] [code removed] &rarr; 2026-09-30; [name removed] [code removed] &rarr;
2026-10-02) plus the [name removed] rehire. The 3 contact-number changes ([name removed] [code removed], [name removed] [code removed],
[name removed] [code removed]) are full new numbers, not digit slips.</p>

<h2>AWOL (Unverified) 15 &rarr; 19</h2>
<p class="muted">Measured on prod against the backup. The sheet moved 6 on-duty guards to
<code>awol_unverified</code> and 1 insert arrives already AWOL (Unverified), while 5 returned
to duty. 19 guards moved into an offboard status this round (resigned, dismissed,
awol_permanent, backout, &hellip;), 1 moved out (the [name removed] rehire).</p>

<h2>Stale-leave sweep matched its dry run</h2>
<p class="muted">The dry run predicted <b>[name removed], </b> (a post,
on_vacation_leave whose leave had already ended) and the apply closed exactly her.</p>

<h2>Independent cross-check</h2>
<p class="muted"><code>scripts/reconcile-profiling-dryrun.mjs</code> was run
<em>after</em> the apply against the same recomputed export: <b>0 fill / 0 overwrite on
every field the reseed writes</b> (civil_status, religion, contact_number, email,
educational_attainment, sss, bir_tin, philhealth, atm, start_date, net_worth) &mdash;
agreeing with the authoritative post-apply dry run. (<code>status</code> and
<code>detachment</code> are not modelled by the checker &mdash; a 0 there is not
evidence.)</p>

<h2>Clean-suppressor streak holds &mdash; eighth round running</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b>, <b>name/code conflicts
dropped = 0</b> and <b>app reassignments protected = 0</b>. The <code>guard_code</code>
rewrite suppression (invariant #16) is unchanged at <b>1</b>; prior-code <b>markers = 0</b>
on all twelve batches; the SLT&nbsp;-&nbsp;TRT redirect again ran at
<code>redirect = 36</code>.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped (11th round). (2) <b>45 rows
share a guard code with a different person</b> and are skipped entirely every round.
(3) <b>[name removed], </b> codeless shadow row and <b>[name removed], &nbsp;&nbsp;B.</b>
(internal double space) are skipped again, as every round.</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing exit block is <b>still written one column left of its
headers</b> (<code>shifted -1</code>; 4,482 date-like values under "Actual Location
Category"). The detector compensated automatically.</p>

<h2>Name-parts backfill</h2>
<p class="muted"><code>node scripts/backfill_name_parts_0923.mjs</code> (date-agnostic, run
rather than copied) dry run: <b>11 to patch</b> &mdash; exactly the 11 inserts &mdash;
0 full_name rewrites. Two codeless surnames carrying a suffix ([name removed] III,
[name removed] Jr.) are skipped by design &mdash; renaming them would detach them from their sheet
row. Applied with <code>--confirm</code>: <b>11/11 patched, 0 PATCH failures, 0 trigger disagreements</b>. Guards with a null <code>first_name</code> now read <b>0</b>.</p>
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
