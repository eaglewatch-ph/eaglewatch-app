"""Generate the 2026-09-18 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0918", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_09_18.py"))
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
# runner and needs DB names), so the survivor count here is 1 higher than the 11,171
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-09-18 chunked --apply run ---
match = {"direct": 11027, "prev_code": 0, "name": 94, "inserted": 50}
changes = {
    "matched": 11121, "status": 126, "detachment": 26, "detach_newly_set": 2,
    "detach_moved": 24, "gender": 0, "civil_status": 3, "religion": 0, "birth_date": 0,
    "educational_attainment": 0, "contact_number": 7, "email": 1, "sss_number": 31,
    "bir_tin": 26, "philhealth_prn": 36, "atm_number": 50, "net_worth": 1888,
    "start_date": 5, "height": 0,
}
post = {"total_guards": 11140, "with_detachment": 1811, "with_atm": 9372,
        "with_prev_codes": 886, "with_sss": 9105, "with_gender": 10285,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "awol_unverified", "to": "on_duty", "n": 22},
    {"from": "for_interview", "to": "on_duty", "n": 13},
    {"from": "awol_notice_sent", "to": "awol_permanent", "n": 10},
    {"from": "for_interview", "to": "backout", "n": 7},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 5},
    {"from": "on_duty", "to": "suspended", "n": 4},
    {"from": "under_investigation", "to": "on_duty", "n": 4},
    {"from": "under_investigation", "to": "resigned", "n": 4},
    {"from": "on_sick_leave", "to": "on_duty", "n": 3},
    {"from": "new_guard", "to": "on_duty", "n": 3},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 3},
    {"from": "on_duty", "to": "under_investigation", "n": 3},
    {"from": "awol_unverified", "to": "on_sick_leave", "n": 3},
    {"from": "awol_confirmed", "to": "suspended", "n": 3},
    {"from": "awol_unverified", "to": "resigned", "n": 2},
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
<p class="muted">11,171 rows sent, <b>12/12 batches clean</b>, no DATA SAFETY abort.
Match cascade: direct 11,027 / prev_code 0 / name 94 / <b>+50 inserts</b>.
<b>37 movement rows filed, 0 skipped.</b> Stale-leave sweep closed <b>7</b>.
<b>Re-running the dry run after the apply returned 0 across every field</b> (0 status,
0 detachment, 0 net_worth, 0 inserts) &mdash; the round is fully idempotent and settled,
and the 50 new guards now match <code>direct</code> (11,027 &rarr; 11,077).
Curated aliases resolved 70 detachment variant spellings; 41 rows across 9 names remain
unmatched (augmentation / one-off posts that do not exist as detachments) and keep their
existing placement. <code>awol_permanent</code> <b>909/909 dated (100%)</b>; episodes with
<code>end_date &lt; start_date</code> = 0; no future start dates; terminal guards pinned to
a detachment = 0; <code>prior_code_orphans</code> / <code>prior_code_underived</code> both
0. <code>deceased</code> remains structurally undated &mdash; the export still has no
Date-Deceased column.</p>

<h2>&#10003; Pre-apply backup taken &mdash; destructive check is the cleanest yet</h2>
<p class="muted"><code>backups.employees_backup_20260918</code> (<b>11,345 rows</b>) was
snapshotted <em>before</em> the apply and verified row-for-row against live first. Every
destructive check came back clean: <b>rows vanished 0, lost_atm 0, lost_net_worth 0,
zeroed_net_worth 0, changed_full_name 0, changed_guard_code 0</b>. The <b>anti-join phantom
test returned exactly 50</b>, matching the 50 inserts precisely &mdash; no phantom rows.
Employees 11,345 &rarr; <b>11,395</b>, a delta of exactly +50.</p>

<h2>The sweep closed 7, not the 4 the dry run predicted &mdash; and that is correct</h2>
<p class="muted">The dry run said the stale-leave sweep <em>would</em> close 4; the apply
closed <b>7</b>. Not a discrepancy: the sweep runs <em>after</em> the import, so it sees
post-import statuses. Three guards only became sweepable once the import moved them &mdash;
<b>[name removed], </b> and <b>[name removed], </b> (both into
<code>under_investigation</code>, return dates already passed) and <b>[name removed], </b>
(<code>on_sick_leave</code>, return date already passed). A dry run models the sweep against
<em>current</em> state and therefore systematically under-predicts it; compare the two only
after an apply.</p>

<h2>Out Guards drops 134 &rarr; 91</h2>
<p class="muted">The Out-Guards tracker read <b>134</b> before this round and reads <b>91</b>
after (measured on prod). 58 guards left the tracker, 14 entered, and <b>1 arrived as a new
insert</b> &mdash; [code removed] [name removed], , already <code>awol_unverified</code>. The
dominant block is <b>22 guards sitting in <code>awol_unverified</code> who had actually
returned to duty</b>, plus 10 <code>awol_notice_sent</code> &rarr;
<code>awol_permanent</code>. The tracker had been over-reporting by a third.</p>
<p class="muted">Worth noting for next round: a pre-apply projection that walks only
<em>existing</em> employees under-counts by exactly the number of inserts landing in a
tracker status &mdash; that is the 90-vs-91 gap, and it is a modelling artefact, not a
reseed defect. Separately, <b>8 of the current 91 carry no detachment</b> (all recent hires
who went AWOL before first placement): the nav badge counts them, the detachment-scoped
dashboard card does not, so those two surfaces legitimately disagree by 8.</p>

<h2>The reconcile report was rewritten &mdash; it had been wrong for ten rounds</h2>
<p class="muted"><code>scripts/reconcile-profiling-dryrun.mjs</code> carried <b>five</b>
defects, every one of them measured on this export. (1) <b>Duplicate guard codes</b> made it
compare a guard against a stranger&rsquo;s row &mdash; 23 codes carry 2&ndash;3 different
people ([code removed] = [name removed], [name removed] <em>and</em> [name removed]) &mdash; inventing phantom overwrites.
(2) It was <b>not shift-aware</b>, so <code>ATM Number</code> read an always-empty column
and reported 0 changes where the reseed makes 50; that counter had read zero since the
shift appeared in round 3. (3) It <b>did not model the reseed&rsquo;s parsers</b>: the
export&rsquo;s new &ldquo;Live-in&rdquo; civil status is not an accepted value and is
discarded, so 1,676 reported overwrites were really 3. (4) It <b>accepted the raw .xls</b>,
whose Guard Name is formula-only, silently killing the name-match arm. (5) It <b>reported
six fields the reseed never writes</b> (hdmf_id, appraisal, pre-orientation, travel time,
temporary residence, frequency) &mdash; 1,389 phantom changes, dwarfing every real one.
It now agrees with the authoritative reseed on all 13 imported fields, and both tools
independently returned <b>zero</b> after this apply.</p>

<h2>Four sheet detachments suppressed &mdash; the app is ahead of the export</h2>
<p class="muted">For <b>[code removed] [name removed], </b>, <b>[code removed] [name removed], </b>,
<b>[code removed] [name removed], </b> and <b>[code removed] [name removed], </b>, an Assignment
Order was filed in the app <em>after</em> the 2026-09-18 export was taken, so the sheet
still names the old post. <code>suppress_app_reassigned_detachments()</code> kept the
app&rsquo;s newer placement and let every other field on the row import &mdash; without it,
<code>COALESCE(i.detachment_id, e.detachment_id)</code> would silently revert all four.
<b>Fix at source:</b> update these guards&rsquo; Current Detachment in Glide, or they will
be suppressed again next round. (Last round&rsquo;s two &mdash; [name removed] and [name removed]
&mdash; have cleared.)</p>

<h2>Clean-suppressor streak holds &mdash; sixth round running</h2>
<p class="muted"><b>Stale offboardings suppressed = 0</b> and <b>name/code conflicts
dropped = 0</b>, unchanged since the [code removed] [name removed] repair on 2026-08-12. The
<code>guard_code</code> rewrite suppression (invariant #16) is unchanged at <b>1</b>, and
prior-code <b>markers = 0</b> on all twelve batches. The SLT&nbsp;-&nbsp;TRT redirect ran
again at <code>redirect = 36</code>, the same count as last round.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">(1) The test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still exported and junk-skipped for the <b>9th</b> round
running; it exists only in Glide, so it can only be deleted there. (2) <b>23 guard codes
carry 2&ndash;3 different people</b> &mdash; 45 rows skipped entirely this round. This is
the largest correctable defect in the sheet and it silently costs those guards their
update every round. (3) <b>Guard [code removed] [name removed], </b> declares
<code>[email removed]</code>, but that address is already on a <em>different</em>
employee, <b>[code removed] [name removed], </b> &mdash; the RPC&rsquo;s collision guard refuses
it, so that guard&rsquo;s email will never update until one of the two records is corrected.
(4) <b>[name removed], </b> &mdash; the older codeless stint row is still exported
and was dropped again by <code>drop_codeless_shadow_rows()</code>; de-prioritised, as the
row carries no guard code and all such rows are terminal and unpinned. Also recurring and
benign: <b>[name removed], &nbsp;&nbsp;B.</b> is skipped every round as a codeless row
matching no existing employee (the internal double space defeats the exact name match).</p>

<h2>Upstream sheet defect &mdash; unchanged</h2>
<p class="muted">The trailing 5-value exit block (Date Resigned &hellip; ATM Number) is
<b>still written one column left of its headers</b> (<code>shifted -1</code>; 4,462
date-like values sitting under "Actual Location Category"). The detector compensated
automatically, as it has since 2026-07-27, and refuses to guess if the layout changes
again. <code>roster_sheet_columns.py</code> self-test passes. Nothing is blocked by it,
but it remains an upstream Glide export-template bug worth fixing.</p>

<h2>&#9888; One step still outstanding</h2>
<p class="muted">The <b>name-parts backfill has not yet run</b>. The 50 inserted guards
carry a canonical <code>full_name</code> but no first/middle/last parts, so
<code>null_firstname</code> currently reads <b>62</b> (12 long-standing + the 50 new).
Run <code>node scripts/backfill_name_parts_0918.mjs</code> to clear it; expect
<b>50/50 patched with 0 full_name drift</b>, after which the count returns to 12.</p>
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
