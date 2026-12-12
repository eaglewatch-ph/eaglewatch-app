"""Generate the 2026-09-01 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0901", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_09_01.py"))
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
# runner and needs DB names), so the survivor count here is 1 higher than the 11,094
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-09-01 chunked --apply run ---
match = {"direct": 10970, "prev_code": 3, "name": 94, "inserted": 27}
changes = {
    "matched": 11067, "status": 111, "detachment": 23, "detach_newly_set": 7,
    "detach_moved": 16, "gender": 0, "civil_status": 2, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 9, "email": 1, "sss_number": 16,
    "bir_tin": 12, "philhealth_prn": 16, "atm_number": 32, "net_worth": 973,
    "start_date": 4, "height": 0,
}
post = {"total_guards": 11063, "with_detachment": 1786, "with_atm": 9326,
        "with_prev_codes": 885, "with_sss": 9071, "with_gender": 10208,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 10},
    {"from": "awol_unverified", "to": "on_duty", "n": 9},
    {"from": "for_interview", "to": "on_duty", "n": 9},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 5},
    {"from": "awol_unverified", "to": "on_sick_leave", "n": 5},
    {"from": "for_interview", "to": "backout", "n": 5},
    {"from": "suspended", "to": "on_duty", "n": 5},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 4},
    {"from": "awol_unverified", "to": "under_investigation", "n": 4},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 4},
    {"from": "resigned", "to": "dismissed", "n": 3},
    {"from": "resigned", "to": "on_duty", "n": 3},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 3},
    {"from": "awol_notice_sent", "to": "dismissed", "n": 3},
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
<p class="muted">11,094 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 10,970 / prev_code 3 / name 94 / <b>+27 inserts</b>.
<b>48 movement rows filed, 0 skipped.</b> Stale-leave sweep closed 0.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements) &mdash; the round is fully
idempotent and settled. Name-parts backfill patched <b>27/27 with 0 drift</b>;
<code>guard_null_firstname</code> is back to <b>0</b>. Curated aliases resolved 69
detachment variant spellings; 41 rows across 9 names remain unmatched (augmentation /
one-off posts that do not exist as detachments) and keep their existing placement.
<code>awol_permanent</code> <b>896/896 dated (100%)</b>; episodes with
<code>end_date &lt; start_date</code> = 0; no future start dates; terminal guards
pinned to a detachment = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0. <code>deceased</code> remains structurally
undated &mdash; the export still has no Date-Deceased column.</p>

<h2>&#9888; No pre-apply backup was taken this round</h2>
<p class="muted">Every round from 10 to 13 snapshotted <code>public.employees</code> into
<code>backups.employees_backup_&lt;date&gt;</code> <em>before</em> the apply; <b>that step
was missed here</b>, so there is no same-day rollback point and no exact-baseline
destructive check. The check was instead run against the previous round's snapshot
<code>backups.employees_backup_20260825</code> (11,262 rows, one week old), which mixes
in a week of ordinary app activity but still rules out bulk loss:
<b>lost_atm 0, lost_net_worth 0, changed_full_name 0, rows vanished 0</b>.
<b>lost_end_date 4</b> &mdash; all four (<b>[code removed] [name removed], </b>,
<b>[code removed] [name removed], </b>, <b>[code removed] [name removed], </b>,
<b>[code removed] [name removed] , </b>) went terminal &rarr; <code>on_duty</code>,
i.e. guards who RETURNED, where the episode trigger correctly clears the exit date.
That is the same benign shape rounds 10&ndash;13 recorded, not data loss.
Employees 11,262 &rarr; <b>11,316</b>; the +54 is this round's 27 inserts plus 27
ordinary app-side inserts over the intervening week. <b>Restore the pre-apply backup
step next round</b> &mdash; it is the only thing that makes the destructive check exact.</p>

<h2>Clean-suppressor streak holds &mdash; fourth round running</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b> and <b>name/code conflicts
dropped = 0</b>, unchanged since the adjacent-code repair. The
<code>guard_code</code> rewrite suppression (invariant #16) is unchanged at <b>1</b>.
New this round: <b>app reassignments protected = 4</b> &mdash; the first non-zero
reading for that suppressor since it shipped (see below).</p>

<h2>Four sheet detachments suppressed &mdash; the app is ahead of the export</h2>
<p class="muted">For <b>[code removed] [name removed], </b>, <b>[code removed] [name removed], </b>,
<b>[code removed] [name removed], </b> and <b>[code removed] [name removed], </b>, an Assignment Order was
filed in the app <em>after</em> the 2026-09-01 export was taken, so the sheet still names
the old store. <code>suppress_app_reassigned_detachments()</code> kept the app's newer
placement and let every other field on the row import &mdash; without it,
<code>COALESCE(i.detachment_id, e.detachment_id)</code> would silently revert all four
reassignments. <b>Fix at source:</b> update these four guards' Current Detachment in Glide,
or they will be suppressed again next round.</p>

<h2>Fix at source (Glide) &mdash; both chores still outstanding</h2>
<p class="muted">(1) <b>[code removed] [name removed], </b> &mdash; the duplicate <em>codeless</em>
row for the older codeless stint is <b>still in the export</b> and was dropped again by
<code>drop_codeless_shadow_rows()</code>. The app is immune either way, but the duplicate
should be deleted at source. (2) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped for the <b>7th</b> round
running; it exists only in Glide, so it can only be deleted there. Also recurring and
benign: <b>[name removed], &nbsp;&nbsp;B.</b> is skipped every round as a codeless row
matching no existing employee (the internal double space defeats the exact name match).</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing 5-value exit block (Date Resigned &hellip; ATM Number) is
<b>still written one column left of its headers</b> (<code>shifted -1</code>; 4,449
date-like values sitting under "Actual Location Category"). The detector compensated
automatically, as it has since 2026-07-27, and refuses to guess if the layout changes
again. <code>roster_sheet_columns.py</code> self-test passes. Nothing is blocked by it,
but it remains an upstream Glide export-template bug worth fixing.</p>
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
