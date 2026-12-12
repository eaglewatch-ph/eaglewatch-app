"""Generate the 2026-09-07 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0907", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_09_07.py"))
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

# --- captured from the 2026-09-07 chunked --apply run ---
match = {"direct": 11000, "prev_code": 0, "name": 94, "inserted": 27}
changes = {
    "matched": 11094, "status": 101, "detachment": 26, "detach_newly_set": 1,
    "detach_moved": 25, "gender": 0, "civil_status": 5, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 6, "email": 0, "sss_number": 1,
    "bir_tin": 1, "philhealth_prn": 1, "atm_number": 19, "net_worth": 1118,
    "start_date": 1, "height": 0,
}
post = {"total_guards": 11087, "with_detachment": 1795, "with_atm": 9332,
        "with_prev_codes": 885, "with_sss": 9070, "with_gender": 10232,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "awol_unverified", "to": "on_duty", "n": 15},
    {"from": "awol_unverified", "to": "under_investigation", "n": 14},
    {"from": "for_interview", "to": "on_duty", "n": 11},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 8},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 6},
    {"from": "awol_unverified", "to": "on_sick_leave", "n": 6},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 3},
    {"from": "awol_notice_sent", "to": "on_duty", "n": 3},
    {"from": "awol_unverified", "to": "suspended", "n": 3},
    {"from": "under_investigation", "to": "on_duty", "n": 3},
    {"from": "awol_unverified", "to": "on_emergency_leave", "n": 3},
    {"from": "for_interview", "to": "backout", "n": 2},
    {"from": "new_guard", "to": "on_duty", "n": 2},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 2},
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
<p class="muted">11,121 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,000 / prev_code 0 / name 94 / <b>+27 inserts</b>.
<b>39 movement rows filed, 0 skipped.</b> Stale-leave sweep closed 1
(<b>[name removed], </b>, a post, <code>on_sick_leave</code> whose leave had already ended).
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts, 0 movements, 0 sweep) &mdash; the round is fully
idempotent and settled. Name-parts backfill patched <b>27/27 with 0 drift</b>;
<code>guard_null_firstname</code> is <b>0</b>. Curated aliases resolved 69 detachment
variant spellings; 41 rows across 9 names remain unmatched (augmentation / one-off posts
that do not exist as detachments) and keep their existing placement.
<code>awol_permanent</code> <b>901/901 dated (100%)</b>; episodes with
<code>end_date &lt; start_date</code> = 0; no future start dates; terminal guards
pinned to a detachment = 0; <code>prior_code_orphans</code> /
<code>prior_code_underived</code> both 0. <code>deceased</code> remains structurally
undated &mdash; the export still has no Date-Deceased column.</p>

<h2>&#10003; Pre-apply backup taken &mdash; the destructive check is exact again</h2>
<p class="muted"><code>backups.employees_backup_20260907</code> (<b>11,318 rows</b>) was
snapshotted <em>before</em> the apply, restoring the step that was missed last round. That
makes this round&rsquo;s destructive check exact rather than approximate, and it is the
cleanest result in the series: <b>rows vanished 0, lost_atm 0, lost_net_worth 0,
changed_full_name 0, and lost_end_date 0</b>. The <b>anti-join phantom test returned
exactly 27</b>, matching the 27 inserts precisely &mdash; no phantom rows. Employees
11,318 &rarr; <b>11,345</b>, a delta of exactly +27. Note <code>lost_end_date 0</code>
is expected here because no guard came <em>out</em> of an offboard status this round
(10 went in, 0 came out); the benign trigger-clears-the-exit-date pattern seen in rounds
10&ndash;14 simply had nothing to fire on.</p>

<h2>The SLT - TRT redirect fired for the first time</h2>
<p class="muted"><code>RETIRED_DETACHMENT_REDIRECTS</code> (shipped in PR #1021) ran on a
live round for the first time. The resolver counted <b>redirect = 36</b>, but that counter
counts <em>resolver calls</em>, not placements: 35 of the 36 sheet rows naming
&ldquo;SLT - TRT&rdquo; are terminal guards (18 resigned, 11 backout, 3 dismissed,
3 awol_permanent) who are never pinned to a detachment. Exactly <b>one active guard,
[code removed] [name removed], </b>, was repointed &mdash; and he now sits on <b>SLT1</b>,
which is what the redirect is for. Without it he would have been re-pinned to the
terminated duplicate detachment every week. The redirect stays in place until HR renames
the post at source in Glide.</p>

<h2>Clean-suppressor streak holds &mdash; fifth round running</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b> and <b>name/code conflicts
dropped = 0</b>, unchanged since the adjacent-code repair. The
<code>guard_code</code> rewrite suppression (invariant #16) is unchanged at <b>1</b>, and
prior-code <b>markers = 0</b> on all twelve batches.</p>

<h2>Two sheet detachments suppressed &mdash; the app is ahead of the export</h2>
<p class="muted">For <b>[code removed] [name removed], </b> and <b>[code removed] [name removed], </b>,
an Assignment Order was filed in the app <em>after</em> the 2026-09-07 export was taken, so
the sheet still names the old post. <code>suppress_app_reassigned_detachments()</code> kept
the app&rsquo;s newer placement and let every other field on the row import &mdash; without
it, <code>COALESCE(i.detachment_id, e.detachment_id)</code> would silently revert both
reassignments. <b>Fix at source:</b> update these two guards&rsquo; Current Detachment in
Glide, or they will be suppressed again next round. (Last round&rsquo;s four &mdash;
[name removed], [name removed], [name removed], [name removed] &mdash; have cleared.)</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped for the <b>8th</b> round
running; it exists only in Glide, so it can only be deleted there. (2) <b>the older codeless stint</b> &mdash; that row is still in the export and was
dropped again by <code>drop_codeless_shadow_rows()</code>. This is <b>de-prioritised</b>:
the row carries no guard code (so it cannot be found by code in Glide), the app has been
immune to it since round 11, and all such codeless rows are terminal, unpinned and have no
login &mdash; none reach active headcount. Also recurring and benign:
<b>[name removed], &nbsp;&nbsp;B.</b> is skipped every round as a codeless row matching no
existing employee (the internal double space defeats the exact name match).</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing 5-value exit block (Date Resigned &hellip; ATM Number) is
<b>still written one column left of its headers</b> (<code>shifted -1</code>; 4,450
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
