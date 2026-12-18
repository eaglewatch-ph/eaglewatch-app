"""Generate the round's reseed ship report WITHOUT re-calling the RPC (figures: see CAPTURED_FOR).

The direct script's main() does a single un-chunked _reseed_employees_run POST
(the multi-MB hang the chunked runner exists to avoid), so we never call it here.
Instead: import the module, re-run the local RPC-free load_rows/dedupe/resolver
for structural + resolver + dedup stats, and hand write_report the match /
changes / trans / post values captured from the chunked --apply run.

The round's narrative note carries prod findings and never lives in the repo: pass it as a private
file outside the repo (a real file, not a symlink):

    python3 scripts/gen_ship_report.py --sheet <export.xlsx> [--report-dir DIR] --note-file <note.html>
"""
import hashlib, importlib.util, sys
from pathlib import Path

# The export day the figures below were captured from; update with the figures each round.
CAPTURED_FOR = "2026-12-15"

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location(
    "reseed_parser", str(ROOT / "scripts" / "reseed_employees_from_xls.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

# The sheet and the report (it carries names) both live OUTSIDE the repo: --sheet is the fresh Glide
# export, --report-dir (default: the sheet's folder) is where the round's report was written.
import argparse
from reseed_sheet_args import add_sheet_args, inside_repo, require_sheet, resolve_paths  # noqa: E402
from reseed_round import sheet_date  # noqa: E402  (the date a sheet's file name starts with)

_ap = argparse.ArgumentParser(description="Append this round's captured notes to its ship report.")
add_sheet_args(_ap)
_ap.add_argument("--note-file", required=True,
                 help="private HTML note appended to the report (outside the repo, not a symlink)")
_args = _ap.parse_args()
_note_file = Path(_args.note_file).expanduser()
if _note_file.is_symlink():  # a planted link could feed in (or redirect) content from inside the repo
    sys.exit(f"REFUSED: the note file is a symlink ({_note_file}); pass the real file.")
if inside_repo(_note_file):
    sys.exit(f"REFUSED: the note file is inside the git worktree ({_note_file}): the note carries prod "
             "findings and never goes in the repo - keep it in the round's private folder.")
if not _note_file.is_file():
    sys.exit(f"REFUSED: the note file does not exist ({_note_file}).")
m.XLSX_PATH = require_sheet(_args.sheet)  # the report's name carries the sheet's export day
m.XLSX_PATH, m.REPORT_PATH = resolve_paths(_args.sheet, _args.report_dir, m.report_name())
# The figures below are this round's alone: refuse any other export (a stale $RESEED_SHEET) before reading or writing.
if sheet_date(m.XLSX_PATH) != CAPTURED_FOR:
    print(f"REFUSED: these figures were captured from the {CAPTURED_FOR} export but the sheet is dated "
          f"{sheet_date(m.XLSX_PATH)} ({m.XLSX_PATH.name})", file=sys.stderr)
    sys.exit(2)
# Read the note BEFORE write_report touches the report: an unreadable note must not leave a narrative-less
# report, and a note that IS the report would be overwritten before it is read.
# samefile also catches a hard link: two links to one file resolve to different paths.
if _note_file.resolve() == m.REPORT_PATH.resolve() or (m.REPORT_PATH.exists() and _note_file.samefile(m.REPORT_PATH)):
    sys.exit(f"REFUSED: the note file is the report itself ({_note_file}); pass the separate note file.")
try:
    note = _note_file.read_text(encoding="utf-8")
except (OSError, UnicodeDecodeError) as e:
    sys.exit(f"REFUSED: cannot read the note file ({_note_file}): {type(e).__name__}.")

env = m.load_env()
url = env["NEXT_PUBLIC_SUPABASE_URL"]
key = env["SUPABASE_SERVICE_ROLE_KEY"]
dets = m.http_get_all(url, key, "detachments?select=id,name,status&order=id")
resolver = m.DetachmentResolver(dets)
raw_rows = m.load_rows(resolver)
# captured from the CAPTURED_FOR apply log: the detachment-resolver counters the apply ran with. This script
# re-resolves against TODAY's detachments, so a detachment added or renamed since would make the report
# describe counts the apply never had: refuse unless every counter still matches.
_apply_resolver = {"exact": 1963, "strip": 9068, "alias": 81, "redirect": 35, "none": 256, "unmatched": 41,
                   # sha256 of the apply-time unmatched names + counts (9 distinct names, 41 guards); the names stay out of the repo
                   "unmatched_names": "41ca86ae024e9d4abb63b3c8a53dea9dabadbc5889bdc07671f3bba7e14e0111"}
_local_resolver = {"exact": resolver.matched_exact, "strip": resolver.matched_strip,
                   "alias": resolver.matched_alias, "redirect": resolver.matched_redirect,
                   "none": resolver.none_or_blank, "unmatched": sum(resolver.unmatched.values()),
                   "unmatched_names": hashlib.sha256("\n".join(
                       f"{n}\t{c}" for n, c in sorted(resolver.unmatched.items())).encode()).hexdigest()}
_drift = [(f"{k}: the unmatched detachment names differ" if k == "unmatched_names"
           else f"{k}: apply {_apply_resolver[k]} vs now {_local_resolver[k]}")
          for k in _apply_resolver if _apply_resolver[k] != _local_resolver[k]]
if _drift:
    print("REFUSED: detachment resolution differs from the apply, so this report would no longer describe it "
          "(" + "; ".join(_drift) + "). Regenerate only against the apply-time detachments.", file=sys.stderr)
    sys.exit(2)
rows, skipped_same_code, merged_same_name, _kept_namesakes = m.dedupe(raw_rows)  # no DB read here: reproduces the dedup the apply ran
# Same note as prior rounds: this local re-run drops the codeless shadow row but
# KEEPS the codeless-unmatched row (that guard lives in the chunked runner and
# needs DB names), so the survivor count here is 1 higher than the count
# the apply actually sent. Different sets, same size logic — not a discrepancy.
shadow_codeless = m.drop_codeless_shadow_rows(rows)

# --- captured from the CAPTURED_FOR chunked --apply run ---
match = {"direct": 11284, "prev_code": 1, "name": 94, "inserted": 3}
changes = {
    "matched": 11379, "status": 100, "detachment": 14, "detach_newly_set": 3,
    "detach_moved": 11, "gender": 0, "civil_status": 0,
    "religion": 0,
    "birth_date": 0,
    "educational_attainment": 0, "contact_number": 2, "email": 1, "sss_number": 0,
    "bir_tin": 0, "philhealth_prn": 0, "atm_number": 13, "net_worth": 726,
    "start_date": 3, "height": 1,
}
post = {"total_guards": 11198, "with_detachment": 1802, "with_atm": 9561,
        "with_prev_codes": 900, "with_sss": 9256, "with_gender": 10467,
        "prior_code_orphans": 0, "prior_code_underived": 0, "terminal_no_end_date": 0}
trans = [
    {"from": "for_interview", "to": "on_duty", "n": 12},
    {"from": "suspended", "to": "on_duty", "n": 10},
    {"from": "on_duty", "to": "on_sick_leave", "n": 8},
    {"from": "on_sick_leave", "to": "on_duty", "n": 8},
    {"from": "for_interview", "to": "backout", "n": 6},
    {"from": "on_emergency_leave", "to": "on_duty", "n": 6},
    {"from": "new_guard", "to": "backout", "n": 4},
    {"from": "on_duty", "to": "suspended", "n": 4},
    {"from": "on_duty", "to": "dismissed", "n": 3},
    {"from": "on_duty", "to": "under_investigation", "n": 3},
    {"from": "on_sick_leave", "to": "suspended", "n": 3},
    {"from": "awol_permanent", "to": "dismissed", "n": 2},
    {"from": "awol_unverified", "to": "awol_notice_sent", "n": 2},
    {"from": "on_duty", "to": "awol_unverified", "n": 2},
    {"from": "on_duty", "to": "on_emergency_leave", "n": 2},
    {"from": "on_duty", "to": "resigned", "n": 2},
    {"from": "on_vacation_leave", "to": "on_duty", "n": 2},
    {"from": "under_investigation", "to": "resigned", "n": 2},
    {"from": "awol_notice_sent", "to": "resigned", "n": 1},
    {"from": "awol_notice_sent", "to": "suspended", "n": 1},
    {"from": "awol_unverified", "to": "awol_confirmed", "n": 1},
    {"from": "awol_unverified", "to": "for_interview", "n": 1},
    {"from": "awol_unverified", "to": "on_duty", "n": 1},
    {"from": "awol_unverified", "to": "on_vacation_leave", "n": 1},
    {"from": "dismissed", "to": "for_interview", "n": 1},
    {"from": "for_ojt", "to": "on_duty", "n": 1},
    {"from": "new_guard", "to": "awol_unverified", "n": 1},
    {"from": "new_guard", "to": "for_interview", "n": 1},
    {"from": "new_guard", "to": "for_ojt", "n": 1},
    {"from": "new_guard", "to": "on_duty", "n": 1},
    {"from": "on_duty", "to": "awol_confirmed", "n": 1},
    {"from": "on_duty", "to": "for_interview", "n": 1},
    {"from": "on_duty", "to": "on_maternity_leave", "n": 1},
    {"from": "on_maternity_leave", "to": "on_duty", "n": 1},
    {"from": "on_vacation_leave", "to": "for_interview", "n": 1},
    {"from": "suspended", "to": "resigned", "n": 1},
    {"from": "under_investigation", "to": "suspended", "n": 1},
]

stale_exits = []

m.write_report(
    raw_count=len(raw_rows), survivor_count=len(rows),
    skipped_same_code=skipped_same_code, merged_same_name=merged_same_name,
    resolver=resolver, match=match, changes=changes, trans=trans,
    samples={}, post=post, applied=True, code_supp=1, markers=0,
    stale_exits=stale_exits,
    # captured from the CAPTURED_FOR apply: 0 name/code conflicts dropped, 0 app reassignments protected
    name_code_conflicts=[],
    app_reassigns=[],
    # The pre-apply dry run listed no move through an unconfirmed alias this round.
    unconfirmed_moves=[],
    # Same expression as main() in reseed_employees_from_xls.py: without it the
    # report's "No guard code in the sheet" section reads "None" for a round that had codeless rows.
    codeless=[r for r in rows if not r["guard_code"]],
)

p = m.REPORT_PATH
html = Path(p).read_text()
html = html.replace("</body>", note + "\n</body>") if "</body>" in html else html + note
Path(p).write_text(html)
print(f"Wrote ship report -> {p}")
print(f"local re-run: raw={len(raw_rows)} survivors={len(rows)} "
      f"shadow_dropped={len(shadow_codeless)} "
      f"alias={resolver.matched_alias} redirect={resolver.matched_redirect} "
      f"unmatched={sum(resolver.unmatched.values())}")
