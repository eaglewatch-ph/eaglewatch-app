"""Generate the 2026-08-12 reseed ship report WITHOUT re-calling the RPC.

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
    "reseed0812", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_08_12.py"))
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
# Applies this round's new guard too. The local survivor count (11,021) happens to
# equal the payload the apply sent, but they are DIFFERENT sets: this re-run drops
# the codeless shadow row and keeps a double-spaced codeless name (the codeless-unmatched
# guard lives in the chunked runner and needs DB names); the apply did the reverse.
# The apply predates this guard — the shadow it let through is the by-hand repair below.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the 2026-08-12 chunked --apply run ---
match = {"direct": 10902, "prev_code": 1, "name": 95, "inserted": 23}
changes = {
    "matched": 10998, "status": 135, "detachment": 27, "detach_newly_set": 6,
    "detach_moved": 21, "gender": 0, "civil_status": 15, "religion": 0, "birth_date": 1,
    "educational_attainment": 0, "contact_number": 24, "email": 0, "sss_number": 29,
    "bir_tin": 27, "philhealth_prn": 29, "atm_number": 30, "net_worth": 856,
    "start_date": 6, "height": 0,
}
post = {"total_guards": 10998, "with_detachment": 1787, "with_atm": 9265,
        "with_prev_codes": 883, "with_sss": 8998, "with_gender": 10143,
        "prior_code_orphans": 0, "prior_code_underived": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 13},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 11},
    {"from": "on_duty", "to": "on_vacation_leave", "n": 9},
    {"from": "on_duty", "to": "on_sick_leave", "n": 8},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 8},
    {"from": "suspended", "to": "on_duty", "n": 7},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 7},
    {"from": "on_duty", "to": "awol_confirmed", "n": 6},
    {"from": "on_sick_leave", "to": "on_duty", "n": 6},
    {"from": "on_duty", "to": "suspended", "n": 6},
    {"from": "awol_confirmed", "to": "awol_notice_sent", "n": 5},
    {"from": "on_duty", "to": "resigned", "n": 5},
    {"from": "new_guard", "to": "on_duty", "n": 4},
    {"from": "on_emergency_leave", "to": "awol_unverified", "n": 4},
    {"from": "awol_confirmed", "to": "on_duty", "n": 4},
]
# Redacted (#3104): the original row was real data; only its count (1) is kept.
stale_exits = [{"guard_code": "[code removed]", "name": "[name removed]", "status": "[removed]",
                "exit_date": "[date removed]", "episode_start": "[date removed]"}]

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
)

note = """
<h2>Round notes</h2>
<p class="muted">Pre-apply backup: <code>backups.employees_backup_20260812</code>
(11,212 rows, access revoked from anon/authenticated/PUBLIC) — taken BEFORE the run.
Destructive check against it: <b>lost_end_date 0*, lost_atm 0, lost_net_worth 0,
changed_full_name 0</b>. (*Two end_dates went NULL: [code removed] [name removed], 
(dismissed &rarr; for_interview) and [code removed] [name removed],  (resigned &rarr; on_duty)
are guards who RETURNED from a terminal status, where the episode trigger correctly
clears the exit date. The figure equals the run's "out of offboard" count exactly.)
Employees 11,212 &rarr; <b>11,235 (+23)</b>, matching <code>created_at</code> in the
last 3h exactly — no phantom inserts. Name-parts backfill patched 23/23, 0 drift.
Stale-leave sweep closed 0. Curated aliases resolved 69 detachment variant spellings;
40 tokens remain unmatched (offboarded / augmentation labels).
<code>awol_permanent</code> 892/892 dated (100%); episodes with
<code>end_date &lt; start_date</code> = 0; terminal guards pinned to a detachment = 0;
<code>prior_code_orphans</code> / <code>prior_code_underived</code> both 0.</p>

<h2>New this round: codeless shadow rows can no longer clobber a coded row</h2>
<p class="muted">The export carried TWO rows for <b>[code removed] [name removed], </b> — the
coded row for the current stint and a
<b>codeless</b> row for an older stint that Glide never
retired. <code>dedupe()</code> did not collapse them: its same-name merge only fires
when two or more rows in the group carry a code. Both rows therefore reached the RPC,
and the codeless one resolved onto the same employee through the full_name fallback and
overwrote his employment dates with the older stint's — leaving <code>employees</code>
disagreeing with the guard's own episode, and flip-flopping the pair from round to
round depending on which row the RPC wrote last. Round 9 logged the same guard moving the same direction and mis-attributed it to
the column-shift fix.</p>
<p class="muted">Fixed by <code>drop_codeless_shadow_rows()</code> in the from_xls
module, called from BOTH the module's <code>main()</code> and the chunked runner — a
carry-forward guard like <code>is_junk_row</code> / <code>suppress_stale_exit_dates</code>
/ the alias resolver. It drops a codeless row whose name matches a person the sheet
already describes under a code, and reports it. This is distinct from the existing
codeless-unmatched guard, which drops codeless rows that match NO existing employee.
The guard landed AFTER this round's apply, so that guard was repaired directly on prod
back to the coded stint's dates (matching the episode and the coded sheet row); the next
round is protected by the guard itself. Blast radius this export: exactly 1 row.</p>

<h2>Fix at source (Glide)</h2>
<p class="muted">Three source-data chores, all re-detected automatically every round:
(1) <b>[code removed] [name removed], </b> — delete the duplicate codeless row for the
older stint; (2) <b>[code removed] [name removed], </b> — the guard has returned, but the
sheet still exports the old resignation, so that offboarding is suppressed
every round; (3) the test record <b>[name removed]  ,  data</b>
(<code>298397268</code>) is still in the export and is junk-skipped for the 4th round
running.</p>
"""
p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"shadow_dropped={len(shadow_codeless)} "
      f"alias={resolver.matched_alias} unmatched={sum(resolver.unmatched.values())}")
