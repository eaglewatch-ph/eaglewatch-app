#!/usr/bin/env python3
"""
Chunked runner for the guard-roster reseed (one fixed file, edited in place each round).

Why this exists: the single 7.6 MB JSON POST to _reseed_employees_run hangs the
Supabase REST gateway (the RPC itself is fast — 1000 rows ≈ 2.7 s). So we reuse
the EXACT parsing + dedup + RPC from reseed_employees_from_xls.py, but
send the payload in batches and aggregate the per-batch result dicts.

Correctness of chunking: the RPC matches each row independently (by code/name)
against the live employees table, so batching does not change which employee a
row matches. The only cross-row logic is the in-payload email-dedup; the global
"email collides with a DIFFERENT existing employee" sanitize still catches a
cross-batch duplicate once the first batch commits. Inserts are ~0 this run.

    python3 scripts/reseed_run_chunked.py --sheet PATH  # DRY RUN
    python3 scripts/reseed_run_chunked.py --sheet PATH --apply  # live apply

Idempotent. Re-running a dry run after an apply should show ~0 would-change.

On --apply the chunks and the stale-leave sweep run inside one recorded import run
(reseed_import_run.py: begin_roster_import_run before the first chunk, finish_roster_import_run
after the sweep), so the statistics know exactly when the run started and ended. It prints
`import run #N opened` / `closed`. A dry run never opens a run. KEEP THE with-BLOCK when
editing this runner for a new round.

Since Deployment Statistics PR 3 the block binds the run id (`as run_id`) and, after each chunk that
committed on --apply, calls import_run.touch_roster_import_run(url, key, run_id): it stamps the run's
last activity, so a run closed as stale ends where its work ended (a failed touch is retried and never
fatal). A dry run has no run id and never touches. KEEP THE TOUCH when editing this runner for a new round. The RPC now also
files the "returned to duty" movement of each guard it puts back on duty; the MOVEMENT ROWS block prints
`returns filed N (no detachment M)` (dry run: `returns would file N (no detachment M)`).

Since the stats-correctness work the block also passes `export_day=EXPORT_DAY`: the day the sheet was exported, read
from the --sheet file name (YYYY-MM-DD-..., EXPORT_DAY is set in main() once the sheet is resolved), so a
sheet whose name carries no date is refused before anything is read. The helper records it with
set_roster_import_export_day right after the run opens (the statistics window then ends on that day), and a dry run
prints `export day … would be recorded`. After a successful close the helper refreshes the statistics (the whole
120-day cron horizon, one day per call, never fatal; `stats refreshed N days` / `STATS REFRESH INCOMPLETE`).
KEEP `export_day=EXPORT_DAY` when editing this runner for a new round: scripts/reseed_round.py refuses a runner without it.

Since the confirmed-details protection the parser module's chunk call is `call_rpc(url, key, batch, args.apply, export_day=EXPORT_DAY, import_run_id=run_id)`
(`run_id` is None on a dry run, which then reads the same previous state its apply would): the RPC keeps a contact number / civil status a
guard confirmed in ewiapp and saves the old site's raw cells per run, and it refuses an apply without the export day and the run id. KEEP
`export_day=EXPORT_DAY, import_run_id=run_id` on call_rpc when editing this runner for a new round. The PROTECTED BY GUARD CONFIRMATION block prints the counts.

Since #1828 the wrong-person guard knows the sheet is applied in chunks. Before the first chunk the guard SIMULATES the run
(drop_name_code_conflicts_from_db(..., chunk_size=args.chunk) -> reseed_name_code_guard.drop_chunked_name_code_conflicts): a code an
earlier chunk of THIS sheet creates or re-codes counts as a holder for the later chunks, in a dry run too (such rows are listed as
prev_code_sheet). Two or more rows of the sheet reaching one employee by one previous code are all held back, wherever they sit (prev_code_shared, #487, #504),
and so is a row that reaches the employee by the code a held-back row would have given. On --apply the chunk loop also re-reads the employees before every chunk after the first and re-runs the guard on
that chunk's rows (recheck_batch), which catches another writer and any effect the simulation modelled wrongly (a mismatch is printed
as a WARNING line naming only the code). KEEP BOTH when editing this runner for a new round.

After the last chunk the rows the run held back are saved as JSON beside the round's report (`--report-dir`, default the sheet's folder;
`<report>-held-back.json`, `-dryrun` for a dry run; it carries names), and gen_ship_report.py lists them from that file and refuses without
it (#503). The same file carries the run's dedup result (the survivor count after the codeless shadow drop, the same-name merges, the
namesake groups kept apart with their held-back rows): they depend on the employees read, which the generator does not make, so it takes them
from here and refuses a file without them (#527). A save that does not work is printed and never stops the import. The list belongs to
this run and this sheet: an --apply does not start
when it could not remove the earlier apply list, and deletes that list once the run is open, before the first chunk (a run that does not open sent
nothing, so the list stays). No list is saved when the file on disk is no longer the one the rows were read from (`digest`). KEEP the check, the
deletion, both sheet_digest reads, `survivor_count` (taken right after drop_codeless_shadow_rows) and the write_held_back call with its
dedup arguments when editing this runner for a new round.

Since 20270216100100 an --apply does not start while the previous import run is unfinished or not ok: the database refuses, and the runner
stops before any chunk with a message naming that run. After checking it, `--accept-run N` (apply only) names that run and the apply goes on.
KEEP `--accept-run` and `accept_run_id=args.accept_run` on tracked_import_run when editing this runner for a new round. A dry run whose sheet goes in more than one chunk
cannot know the phone / civil-status figures (a dry-run chunk cannot see an earlier dry-run chunk's rows, so they could be wrong either way):
it prints `unknown` for them, and import_run.preview_detail_counts_note next to each block and again before it ends. KEEP the `unknown` and the
three prints when editing this runner for a new round.

A retry after an unfinished or not-ok run can replace a phone / civil status a guard confirmed. So with --accept-run, and on a dry run while the
newest run is unfinished or not ok, the runner first lists those guards (code + sheet row + which field; never a name or a value), before anything
is opened. Who could be hit: the app still holds the value the guard last confirmed and a sheet row differs; who would be: the import's own answer
to a read-only question about all of the guard's rows. A guard a row matches only because an earlier chunk changes a guard code is
listed as not checked. If the list cannot be built, the apply is refused (a dry run notes it and goes on). Values
the unfinished run already replaced are not in it. KEEP when editing this runner for a new round.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.error
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

_HERE_DIR = str(Path(__file__).resolve().parent)
if _HERE_DIR not in sys.path:
    sys.path.insert(0, _HERE_DIR)
from reseed_sheet_args import (SheetChanged, add_sheet_args, held_back_path, report_path, require_sheet,  # noqa: E402
                               sheet_digest, write_held_back)  # --sheet / --report-dir; never in the repo
import reseed_import_run as import_run  # noqa: E402  (records the import run for the statistics)
from reseed_round import live_import_day_problem, sheet_date  # noqa: E402  (the date a sheet's file name starts with; the live-import window check)

ROOT = Path(__file__).resolve().parent.parent
MOD_PATH = ROOT / "scripts" / "reseed_employees_from_xls.py"

spec = importlib.util.spec_from_file_location("reseed_parser", str(MOD_PATH))
r = importlib.util.module_from_spec(spec)
# NOTE: do NOT touch sys.argv here — the imported module only parses args inside its
# own main() under `if __name__ == "__main__"`, which does not run on import. Resetting
# sys.argv would silently strip OUR --apply flag (it did, in the first apply attempt).
spec.loader.exec_module(r)

# The day the sheet was exported, from the sheet's file name (YYYY-MM-DD); set in main() once the sheet is resolved.
# The statistics window of the run ends on it.
EXPORT_DAY: str | None = None


def build_code_components(rows: list[dict]) -> dict:
    """code -> a representative of the codes the sheet links through previous-code claims (#2956): every row's guard_code and each of its prev_codes
    are one group, and groups sharing a code merge, so a chain 10001 -> 20001 -> 30001 is one group. A code no row mentions is not in the map."""
    parent: dict = {}

    def find(c):
        while parent[c] != c:
            parent[c] = parent[parent[c]]
            c = parent[c]
        return c

    for x in rows:
        codes = [c for c in [x.get("guard_code"), *(x.get("prev_codes") or [])] if c]
        for c in codes:
            parent.setdefault(c, c)
        for c in codes[1:]:
            ra, rb = find(codes[0]), find(c)
            if ra != rb:
                parent[max(ra, rb)] = min(ra, rb)
    return {c: find(c) for c in parent}


def canonical_guard_key(entry: dict, components: dict):
    """The dedupe key of a per-chunk list entry (#2956): an apply reports a guard matched by previous code under its OLD code, and a later chunk that
    matches the same person by name under the NEW one. Two entries are one guard only when their codes are linked by the sheet AND they carry the same
    name (the RPC never rewrites full_name), so two different people whose codes are linked stay two entries. No guard code: the name, as before.
    An entry that carries a non-null employee_id (the RPC lists it since 20270121150500, #3166) is keyed by that id alone: exact, whatever code or name a chunk
    reported it under. An entry without one (an older RPC, or a sheet row that matched no employee) keeps the code / name key above.
    The run-wide merge of these keys is merge_chunk_entries."""
    emp = entry.get("employee_id")
    if emp:
        return ("employee", emp)
    code = entry.get("guard_code")
    if code:
        return (components.get(code, code), entry.get("name"))
    return entry.get("name")


def merge_chunk_entries(entries: list, listed: dict, components: dict, apply: bool, ever_listed: set | None = None) -> list:
    """Fold one chunk's entries into the run-wide list (#2956): per key, the chunk's entries replace the listed ones when it has more (one chunk's entries are distinct
    employees, DISTINCT ON e.id, and a later chunk carries the current codes). A dry run renames nobody, so its key is the raw code (or name): two codes are two people;
    an entry with an employee_id is keyed by it in a dry run too, so one person reported twice is still one. An entry that carries an employee_id is exact in both modes: two
    chunks that each prove a different namesake under linked codes show both. Only an entry without one (an older RPC, a sheet row that matched no employee) falls back to
    the code / name key, where two such namesakes proven by two different chunks still show one. An employee_id entry always replaces the same id's earlier one (the later chunk
    carries the current code). The RPC lists a guard it inserted with that guard's id (20270121150500), so a code that changes hands between chunks never merges two people. Returns the whole list.
    `ever_listed` collects the raw key of every entry the RPC reported, also one skipped or later replaced (the kept report's Assignment-Order check needs them)."""
    groups: dict = {}
    for p in entries:
        k = canonical_guard_key(p, components) if (apply or p.get("employee_id")) else (p.get("guard_code") or p.get("name"))
        groups.setdefault(k, []).append(p)
        raw = p.get("guard_code") or p.get("name")
        if ever_listed is not None and raw is not None:
            ever_listed.add(raw)
    for k, chunk in groups.items():
        if k is None:
            listed.setdefault(None, []).extend(chunk)  # no code and no name: nothing to match on, always listed
        elif (isinstance(k, tuple) and k[0] == "employee") or len(chunk) > len(listed.get(k, [])):
            listed[k] = chunk  # an employee_id key is exact: the later chunk's entry carries the current code, so it always wins
    return [p for v in listed.values() for p in v]


def run_stale_leave_sweep(url: str, key: str, apply: bool) -> None:
    """Final post-import step (stale-leave-autoclose, 2026-07-20): close stale
    leave returns. The reseed writes employees.status but cannot close the
    movement ledger; guards flipped back to on_duty with a lapsed leave would
    otherwise show as AWOL (Unverified) on the roster. Dry-run prints what the
    sweep WOULD close; apply files the closing deployed-AO rows.
    KEEP THIS STEP when editing this runner for a new round."""
    import json as _json
    import urllib.request
    import urllib.error
    body = _json.dumps({"p_dry_run": (not apply)}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/close_stale_leave_returns",
        data=body, method="POST",
        headers={
            "Content-Type": "application/json",
            "apikey": key, "Authorization": f"Bearer {key}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            rep = _json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        print(f"\n=== STALE-LEAVE SWEEP FAILED (non-fatal): HTTP {e.code}: {err} ===")
        print("Run manually: node scripts/close-stale-leave-returns.mjs --apply")
        return
    except (urllib.error.URLError, TimeoutError) as e:
        # Connection-level failure (gateway timeout / refused / DNS) — must stay
        # non-fatal: the reseed import already committed before this last step.
        print(f"\n=== STALE-LEAVE SWEEP FAILED (non-fatal): {type(e).__name__}: {e} ===")
        print("Run manually: node scripts/close-stale-leave-returns.mjs --apply")
        return
    mode = "CLOSED" if apply else "WOULD CLOSE (dry-run)"
    print(f"\n=== STALE-LEAVE SWEEP — {mode}: {rep.get('closed_count', 0)} ===")
    for c in rep.get("closed", []):
        types = ", ".join(c.get("leave_types", []))
        print(f"  guard {c.get('guard_id')}  {str(c.get('detachment')):28} {types} due back {c.get('due_back')}")
    skipped = rep.get("skipped_needs_review", [])
    if skipped:
        print(f"  needs manual review: {len(skipped)}")
        for s in skipped:
            print(f"    guard {s.get('guard_id')} status={s.get('status')} ({s.get('detachment')})")


def recheck_batch(batch_rows: list[dict], chunk_no: int, url: str, key: str,
                  expected: dict | None, name_code_conflicts: list[dict]) -> list[dict]:
    """Layer 2 of #1828 (apply only): re-read the employees and drop, from THIS chunk, the rows whose code now
    resolves to a different person, or that reach one employee by the same previous code (#487; the batch is judged as
    ONE chunk, as the RPC matches it). Drops are appended to `name_code_conflicts` and printed; the payload is rebuilt
    from the kept rows (`_row_to_json` stays the only serializer). `expected` is the simulated code -> name index
    after the previous chunk: any difference from the re-read is a WARNING line naming only the code (another
    writer, or an RPC effect the simulation modelled wrongly)."""
    name_by_code, _ = r.fetch_name_by_code(url, key)
    if expected is not None:
        differ = sorted(c for c in set(name_by_code) | set(expected) if name_by_code.get(c) != expected.get(c))
        for c in differ[:20]:
            print(f"  WARNING: the employees re-read differ from the simulated run at code {c}")
        if len(differ) > 20:
            print(f"  WARNING: {len(differ) - 20} more codes differ from the simulated run")
    kept = list(batch_rows)
    dropped = r.drop_chunked_name_code_conflicts(kept, name_by_code, len(kept))
    r.tag_sheet_rows(dropped, batch_rows)
    if dropped:
        name_code_conflicts.extend(dropped)
        r.report_name_code_conflicts(dropped, f" before chunk {chunk_no}")
    # The stores are re-read too: a merge between two chunks deletes its source store, and a row still carrying that id would fail the employees
    # foreign key and abort this chunk after the earlier ones committed. Such a row goes as no store, as a fresh run resolves a vanished name.
    live_stores = {str(d.get("id")) for d in r.http_get_all(url, key, "detachments?select=id,name,status&order=id")}
    return [r._row_to_json({**x, "detachment_id": None} if x.get("detachment_id") and str(x["detachment_id"]) not in live_stores else x) for x in kept]


def _runs_table_missing(e: Exception) -> bool:
    """Does an unsuccessful run-table read mean 'this database has no such table or column'? Only a 4xx PostgREST answer whose JSON `code` is exactly one of
    PGRST205 (table not in the schema cache, 404), PGRST204 (column not in the schema cache), Postgres 42P01 (undefined_table) or 42703
    (undefined_column). The body is read once, only to classify; it is never printed. Anything else is not: a 5xx, a body that is not a JSON
    object, a different code, a timeout, a dropped connection, the short read of http_get_all."""
    if not isinstance(e, urllib.error.HTTPError) or not 400 <= e.code < 500:
        return False
    try:
        body = json.loads(e.read().decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 - an unreadable or non-JSON body cannot prove the table is missing
        return False
    return isinstance(body, dict) and body.get("code") in ("PGRST205", "PGRST204", "42P01", "42703")


def older_than_last_import_problem(export_day: str, url: str, key: str) -> str | None:
    """The database also refuses (after the run is open) an export day earlier than the latest end day, coalesce(covered_through, run_day), of a
    finished-ok import run. One read-only read of the run table, the same way. An older database without the table or the column (a recognised
    'does not exist' answer) is skipped with a note: the database stays the authority. Any other read error returns a refusal, so the caller stops
    before the run opens: an older sheet must not slip through on a transient error and leave a not-ok run that blocks the next import."""
    try:
        runs = r.http_get_all(url, key, "roster_import_runs?select=run_id,run_day,covered_through&ok=eq.true&finished_at=not.is.null&order=run_id")
    except Exception as e:  # noqa: BLE001 - classified below; only the exception type is ever printed
        if _runs_table_missing(e):
            print(f"NOTE: could not read the earlier import runs ({type(e).__name__}); the database will still refuse an older sheet")
            return None
        return (f"could not read the earlier import runs ({type(e).__name__}), so the sheet could not be checked against the last import; "
                "nothing was imported, try again")
    ends = [str(x.get("covered_through") or x.get("run_day")) for x in runs if x.get("covered_through") or x.get("run_day")]
    last = max(ends, default=None)
    if last is not None and str(export_day) < last:
        return f"export day {export_day} is older than the last imported sheet (covered through {last}): this is not the latest round's sheet"
    return None


# The two fields a guard can confirm, with the words the retry list prints for them.
CONFIRMABLE = (("contact_number", "phone"), ("civil_status", "civil status"))


def _phone_key(value) -> tuple:
    """A phone cell by meaning: every comma segment (so a second number the sheet would drop still differs), the spellings of one number alike."""
    key = []
    for seg in str(value or "").split(","):
        seg = r.clean(seg)
        if not seg:
            continue
        d = re.sub(r"[^0-9]", "", seg)
        if len(d) == 12 and d.startswith("63"):
            d = "0" + d[2:]
        elif len(d) == 10 and d.startswith("9"):
            d = "0" + d
        key.append(d or seg.lower())
    return tuple(key)


def _civil_key(value) -> str:
    return r.clean(value).lower()


def _meaning(field: str, value):
    return _phone_key(value) if field == "contact_number" else _civil_key(value)


def _stamp(text) -> datetime:
    """A PostgREST timestamptz as an aware datetime. Python 3.9's fromisoformat takes neither `Z` nor any length of fraction."""
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$", str(text))
    if not m:
        raise ValueError("unreadable timestamp")
    day, clock, frac, zone = m.groups()
    zone = "+00:00" if zone == "Z" else f"{zone[:3]}:{zone[3:].lstrip(':') or '00'}"
    return datetime.fromisoformat(f"{day}T{clock}.{(frac or '')[:6]:0<6}{zone}")


def _newest(records: list, stamp: str, keep) -> dict:
    """employee_id -> the newest (time, id) record `keep` accepts; one dated later than now is ignored."""
    now = datetime.now(timezone.utc)
    best: dict = {}
    for x in records:
        rank = (_stamp(x[stamp]), x["id"])
        if rank[0] <= now and keep(x) and (x["employee_id"] not in best or rank > best[x["employee_id"]][0]):
            best[x["employee_id"]] = (rank, x)
    return {k: v[1] for k, v in best.items()}


def confirmed_candidates(rows: list[dict], payload: list[dict], url: str, key: str, chunk_size: int) -> tuple[list[dict], list[tuple]]:
    """The guards the import COULD overwrite: the app holds a phone / civil status as the guard last confirmed it, and a sheet row of theirs differs.
    One dict per guard: `label` (code + sheet row), `fields`, and `entries` = the guard's payload rows that match them both before the import and in
    their own chunk. Read-only.
    Second, [(label, [printed field names])] of the guards that question cannot judge: a differing row matches them only in its chunk, because an
    earlier chunk has changed who holds a code (before the import it matches someone else or nobody)."""
    by_code, by_name = r.fetch_employee_index(url, key, rpc_order=True)
    # The apply commits chunk by chunk, so walk the sheet the same way over a copy of the index (as reseed_name_code_guard does): a chunk is matched
    # against the employees as the earlier chunks leave them, then its previous-code matches re-code and its unmatched rows insert.
    copies: dict = {}
    codes = {c: copies.setdefault(e["id"], dict(e)) for c, e in by_code.items()}
    names = {n: copies.setdefault(e["id"], dict(e)) for n, e in by_name.items()}
    guards: dict = {}  # employee id -> [(row, payload entry)] matching them before the import and in their chunk, in sheet order
    moved: dict = {}  # employee id -> rows that match them only in their chunk
    size = max(1, int(chunk_size))
    for start in range(0, len(rows), size):
        chunk = []
        for row, entry in zip(rows[start:start + size], payload[start:start + size]):
            coded = r.match_employee(row, codes, {})  # by the code or a previous code
            now = coded or r.match_employee(row, codes, names)
            first = r.match_employee(row, by_code, by_name)
            if now and first and now["id"] == first["id"]:
                guards.setdefault(now["id"], []).append((row, entry))
            elif now and now["id"] is not None:
                moved.setdefault(now["id"], []).append(row)
            code = str(row.get("guard_code") or "").strip()
            # decided before the chunk's effects: a match is by previous code when no employee holds the row's own code
            chunk.append((row, code, coded if code not in codes else None, now))
        for row, code, recoded, now in chunk:
            if recoded:  # the import writes a guard code for previous-code matches only; a direct match keeps the code
                old = str(recoded.get("guard_code") or "").strip()
                if codes.get(old) is recoded:
                    del codes[old]
                    recoded["guard_code"] = code
                    codes[code] = recoded
            elif not now:  # insert: a new holder of the row's code and name, with no existing id
                new = {"id": None, "guard_code": code}
                if code:
                    codes[code] = new
                if row.get("name"):
                    names.setdefault(row["name"].strip().lower(), new)
    people = {e["id"]: e for e in r.http_get_all(url, key, "employees?select=id,guard_code,user_id,linked_user_ids,contact_number,civil_status&order=id")}

    def by_own_account(x: dict) -> bool:
        e = people.get(x["employee_id"])
        # a deleted account leaves submitted_by empty, which must not equal the empty user_id of a guard with no account (as in the import's SQL)
        return bool(e) and x["submitted_by"] is not None and x["submitted_by"] in [e.get("user_id"), *(e.get("linked_user_ids") or [])]

    reports = _newest(r.http_get_all(url, key, "accessibility_reports?select=id,employee_id,submitted_by,submitted_at,contact_number,civil_status"
                                     "&submitted_at_repaired=is.false&order=id"), "submitted_at", by_own_account)
    linked = _newest(r.http_get_all(url, key, "employee_contact_confirmations?select=id,employee_id,contact_number,confirmed_at&order=id"),
                     "confirmed_at", lambda x: True)
    out: list = []
    unchecked: list = []
    for emp_id in [*guards, *(k for k in moved if k not in guards)]:
        pairs = guards.get(emp_id, [])
        e = people.get(emp_id) or {}
        confirmed = {}  # field -> meaning of the value the app holds as the guard last confirmed it
        for field, _ in CONFIRMABLE:
            now_held = _meaning(field, e.get(field))
            # an account link confirms the phone only
            sources = [reports, linked] if field == "contact_number" else [reports]
            if now_held and any(_meaning(field, s.get(emp_id, {}).get(field)) == now_held for s in sources):
                confirmed[field] = now_held

        def differing(row: dict) -> set:
            return {f for f, held in confirmed.items() if _meaning(f, row.get(f)) not in (held, _meaning(f, None))}

        gained = next((row for row in moved.get(emp_id, []) if differing(row)), None)
        judged = [row for row, _ in pairs] + moved.get(emp_id, [])
        fields = [f for f, _ in CONFIRMABLE if any(f in differing(row) for row in judged)]
        if gained:
            unchecked.append((r.who(e.get("guard_code"), gained.get("_sheet_row")), [name for field, name in CONFIRMABLE if field in fields]))
        elif fields:
            # The import counts a change by text, and the confirmed value typed another way is none: send such a cell as the app writes it.
            entries = [{**entry, **{f: e[f] for f in fields if _meaning(f, entry.get(f)) == _meaning(f, e[f])}} for _, entry in pairs]
            out.append({"label": r.who(e.get("guard_code"), pairs[0][0].get("_sheet_row")), "fields": fields, "entries": entries})
    return out, unchecked


def would_replace(candidates: list[dict], url: str, key: str) -> list[tuple]:
    """[(label, [printed field names])] of the candidates the import would really overwrite. The verdict is the import's own, asked read-only
    (p_apply False writes nothing and reads the same earlier state the apply would): 50 guards at once, halved while the answer counts a change.
    All rows of one guard are always in the same call, so the split-preview blind spot does not apply."""
    def ask(group: list) -> list:
        batch = [entry for g in group for entry in g["entries"]]
        res = r.call_rpc(url, key, batch, False, export_day=EXPORT_DAY)
        changes = res["changes"]
        if not any(changes[field] for field, _ in CONFIRMABLE):
            return []
        if len(group) > 1:
            return ask(group[:len(group) // 2]) + ask(group[len(group) // 2:])
        names = [name for field, name in CONFIRMABLE if changes[field] and field in group[0]["fields"]]
        return [(group[0]["label"], names)] if names else []

    return [hit for i in range(0, len(candidates), 50) for hit in ask(candidates[i:i + 50])]


def unfinished_newest_run(url: str, key: str) -> int | None:
    """The newest import run's id when it is unfinished or not ok, else None."""
    runs = r.http_get_all(url, key, "roster_import_runs?select=run_id,ok,finished_at&order=run_id")
    newest = max(runs, key=lambda x: x["run_id"], default=None)
    if newest is None or (newest.get("finished_at") is not None and newest.get("ok") is True):
        return None
    return newest["run_id"]


def print_would_replace(run_id: int, hits: list[tuple], unchecked: list[tuple]) -> None:
    """The retry list. Code, sheet row and field words only: never a name or a value."""
    print(f"\n=== CONFIRMED DETAILS THIS IMPORT WOULD REPLACE (import run #{run_id} is unfinished or not ok) ===")
    print(f"  {len(hits)} guard(s) with a confirmed phone / civil status this import would replace")
    for label, names in hits:
        print(f"  {label}: {', '.join(names)}")
    if unchecked:
        print(f"  {len(unchecked)} guard(s) not checked for a replaced phone / civil status: a later part of the sheet reaches them only after an "
              "earlier part changes a guard code")
        for label, names in unchecked:
            print(f"  {label}: {', '.join(names)}, not checked")
    if hits or unchecked:
        print("  Note the app's values before the import (the round's backup table has them) and put them back afterwards. A value put back by hand "
              "is replaced again by the next import unless the guard confirms it again in the app or the old site is corrected.")
        print("  This list is a prediction: compare the current value with the backup before putting one back.")
    print("  Values the unfinished run already replaced are not in this list.")


def main() -> int:
    ap = argparse.ArgumentParser()
    add_sheet_args(ap)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--chunk", type=int, default=r.CHUNK)
    ap.add_argument("--accept-run", type=int, metavar="N",
                    help="apply only: accept previous import run N (unfinished or not ok) after checking it, and start anyway. KEEP when editing this runner for a new round.")
    args = ap.parse_args()
    if args.chunk < 1:
        ap.error("--chunk must be a positive integer")
    if args.accept_run is not None and not args.apply:
        ap.error("--accept-run only applies together with --apply")
    if args.accept_run is not None and args.accept_run < 1:
        ap.error("--accept-run must be a run number (a positive integer)")
    r.XLSX_PATH = require_sheet(args.sheet)
    # The export day comes from the sheet's name (no file-date fallback): without it the window of the run would end on a guessed
    # day. Refuse before anything is read or written.
    global EXPORT_DAY
    EXPORT_DAY = sheet_date(r.XLSX_PATH)
    if EXPORT_DAY is None:
        print(f"REFUSED: the sheet name must start with its export date (YYYY-MM-DD-...): {r.XLSX_PATH.name}", file=sys.stderr)
        return 2
    # The database refuses a future or older-than-14-days export day only after the run is opened (and then blocks the next import):
    # stop the wrong round's sheet before anything is read or opened. A dry run opens no run, so it only warns.
    problem = live_import_day_problem(EXPORT_DAY, import_run.today_pht())
    if problem and args.apply:
        print(f"REFUSED: {problem}", file=sys.stderr)
        return 2
    if problem:
        print(f"WARNING: {problem} — an --apply of this sheet would be refused", file=sys.stderr)
    # Where the round's report goes (refused here, before anything is read, if that is inside the worktree): the held-back rows are saved beside it.
    report_file = report_path(args.report_dir, r.XLSX_PATH, r.report_name())

    env = r.load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing env", file=sys.stderr)
        return 1

    dets = r.http_get_all(url, key, "detachments?select=id,name,status&order=id")
    resolver = r.DetachmentResolver(dets)
    # Taken before the rows are parsed: the held-back list is saved only while the file on disk is still the one they came from (#503).
    digest = sheet_digest(r.XLSX_PATH)
    raw_rows = r.load_rows(resolver)
    if sheet_digest(r.XLSX_PATH) != digest:
        print("REFUSED: the sheet was replaced or removed while it was being read; nothing was sent, run again", file=sys.stderr)
        return 2
    # One employees read, taken BEFORE dedupe: the codes each employee holds (current or previous) decide whether a same-name group is
    # a reapplicant (merge) or namesakes (kept apart), and the same read feeds the codeless name preflight below. Paged through
    # http_get_all with a unique order: a short or reordered read would miss a holder and merge two employees' codes.
    employees = r.http_get_all(url, key, "employees?select=id,full_name,is_placeholder,guard_code,previous_guard_codes&order=id")
    code_owner: dict = {}
    current_codes = {str(e["guard_code"]): e.get("id") for e in employees if e.get("guard_code")}
    for e in employees:
        for c in [e.get("guard_code"), *(e.get("previous_guard_codes") or [])]:
            if c and e.get("id") is not None:
                code_owner.setdefault(str(c), set()).add(e.get("id"))
    rows, skipped_same_code, merged_same_name, kept_namesakes = r.dedupe(raw_rows, code_owner, current_codes)
    if kept_namesakes:
        print(f"KEPT APART {len(kept_namesakes)} same-name group(s): their codes are held by different employees, so no row was merged "
              f"(each row updates its own employee):")
        for k in kept_namesakes:
            print(f"   - codes={','.join(k['codes'])} sheet rows={','.join(str(n) for n in k['rows'])} employees={k['employees']}")
            for h in k["held_back"]:
                print(f"     HELD BACK ({h['reason']}, not sent): {r.who(h['code'], h['row'])}")

    # SAFETY GUARD (2026-08-12): a CODELESS row duplicating a person the sheet ALSO
    # lists under a guard code is an older stint Glide never retired. dedupe() leaves
    # both rows standing (its same-name merge needs 2+ CODED rows), so the codeless one
    # name-matches onto the same employee and overwrites the coded row's employment
    # dates — see drop_codeless_shadow_rows() for the reapplied-guard case. Runs BEFORE
    # the codeless-unmatched guard below: this drops shadows that DO name-match, that
    # one drops codeless rows that DON'T.
    shadow_codeless = r.drop_codeless_shadow_rows(rows)
    survivor_count = len(rows)  # the ship report's "After dedup" (#527): before the codeless-unmatched and name/code drops below

    # SAFETY GUARD (advisor-flagged): a CODELESS row that does not EXACTLY name-match
    # an existing employee would be INSERTed by the RPC — but the exact match is only
    # lower(trim(full_name)), which misses internal double-spaces and suffix-slot
    # variance (e.g. sheet "Bazupu Jr., Vobadi" vs DB "Bazupu, Vobadi Jr.";
    # sheet "Valdor, Kemin  B." vs DB "Valdor, Kemin B."). Both proved to be
    # EXISTING people → inserting them creates duplicates. With no guard_code there is
    # no identity key to safely insert on, so drop codeless-unmatched rows and report.
    # Paged through http_get_all: the previous loop ordered by NOTHING, so ties
    # resolved arbitrarily per page — names could repeat and others vanish while
    # the page count still looked right. A name missing from this set is not an
    # error here, it silently DROPS a codeless row as "unmatched", so a short
    # read costs a real person their update. It also stopped dead at 20,000 rows
    # with no complaint; http_get_all raises on a short read instead.
    # An OPEN DMC placeholder (is_placeholder with no guard code) is left out: the RPC's name step never matches one, so a row whose only namesake is an open
    # placeholder is skipped and reported here like any other unknown codeless row. A placeholder that has a guard code is a real guard and stays in.
    db_names = {
        (e["full_name"] or "").strip().lower()
        for e in employees
        if e.get("full_name") and not (e.get("is_placeholder") and not e.get("guard_code"))
    }
    skipped_codeless = [x for x in rows
                        if not x["guard_code"]
                        and not (x["name"] and x["name"].strip().lower() in db_names)]
    skip_ids = {id(x) for x in skipped_codeless}
    rows = [x for x in rows if id(x) not in skip_ids]
    if skipped_codeless:
        print(f"SKIPPED {len(skipped_codeless)} codeless row(s) with no exact name match "
              f"(would insert a duplicate of an existing employee):")
        for x in skipped_codeless:
            print(f"   - {r.who(None, x.get('_sheet_row'))} status={x['status']}")

    # OWNER DECISION (2026-07-03): net_worth=0 in the export is ambiguous
    # ("genuinely zero" vs "no fresh data this export"). To avoid zeroing real
    # positive declarations (33 rows this round, e.g. P53,757 -> 0), treat a
    # sheet net_worth of 0 as "no value" -> None, so the RPC's COALESCE keeps the
    # existing DB value. The reseed thus only ever FILLS/raises net_worth, never
    # zeroes it. No-op for the ~4,729 guards already at 0. Idempotent.
    nw_protected = 0
    for x in rows:
        if x.get("net_worth") is not None and float(x["net_worth"]) == 0:
            x["net_worth"] = None
            nw_protected += 1
    print(f"net_worth protection: {nw_protected} sheet-zero values treated as no-value "
          f"(existing DB value preserved; reseed never zeroes net_worth)")

    # SAFETY GUARD (2026-08-12): a guard code that resolves to a COMPLETELY DIFFERENT
    # person is a mistyped code, not a rename — and since the sheet is master, the row
    # would overwrite that employee's status / hire date / exit dates with another
    # guard's data. This is the reseed-side version of the adjacent-code
    # misfile. Report-and-skip, never raise: one bad row must not kill a chunk. Runs
    # BEFORE the exit-date guard so it never reasons about a wrongly-resolved employee.
    # Rule lives in scripts/reseed_name_code_guard.py (CARRY-FORWARD).
    # Chunk-aware (#1828): the run applies one transaction per chunk, so a code an earlier chunk of this
    # sheet creates or re-codes is judged as a holder for the later chunks (a dry run lists those too).
    sim_trace: list = []
    name_code_conflicts = r.drop_name_code_conflicts_from_db(
        rows, url, key, chunk_size=args.chunk, trace=sim_trace)

    # A sheet exit date older than the guard's current episode belongs to a prior
    # stint (guard returned via a movement; Glide still exports the old exit).
    # Writing it would violate `episodes_dates_sane` and abort the entire chunk —
    # which is exactly how the 2026-08-05 run died at batch 2 of 11.
    # SAFETY GUARD (2026-08-13): the misfiled-guards report reassigns a guard's home
    # in-app via a real Assignment Order; Glide never learns, so the sheet still names
    # the OLD store and `COALESCE(i.detachment_id, e.detachment_id)` would silently
    # revert every such reassignment each round. An AO filed AFTER the export wins.
    app_reassigns = r.suppress_app_reassigned_detachments(rows, url, key)
    det_name = {str(d.get("id")): d.get("name") for d in dets}
    # keyed like the RPC's kept sample (the matched employee's guard_code, else full_name), not by the sheet row's own code or name
    app_reassign_by_key = {
        (a.get("emp_guard_code") or a.get("emp_name")):
            {"sheet": det_name.get(a["sheet_detachment"]), "app": det_name.get(a["kept_detachment"]),
             "guard_code": a.get("emp_guard_code"), "name": a.get("emp_name"), "sheet_row": a.get("sheet_row")}
        for a in app_reassigns
    }

    stale_exits = r.suppress_stale_exit_dates(rows, url, key)

    # Guards a still-unconfirmed alias would move (detachment_aliases.UNCONFIRMED_ALIAS_KEYS):
    # listed here, before any chunk runs, so a dry run surfaces them for a placement check
    # instead of leaving them buried in the detach_moved count. AFTER the stale-exit sweep (it
    # can turn a stale "resigned" row active, and the listing reads the final status).
    # KEEP when editing this runner for a new round.
    unconfirmed_moves = r.list_unconfirmed_alias_moves(rows, dets, url, key)

    payload = [r._row_to_json(x) for x in rows]
    # A dry-run chunk cannot see an earlier dry-run chunk's rows, so a multi-chunk preview does not know the phone / civil-status figures and prints `unknown`. KEEP when editing this runner for a new round.
    preview_note = import_run.preview_detail_counts_note(args.apply, -(-len(payload) // args.chunk))

    mode = "APPLY (LIVE)" if args.apply else "DRY RUN"
    print(f"[{mode}] rows={len(payload)} chunk={args.chunk}  "
          f"detach: exact={resolver.matched_exact} strip={resolver.matched_strip} "
          f"alias={resolver.matched_alias} redirect={resolver.matched_redirect} "
          f"none={resolver.none_or_blank} unmatched={sum(resolver.unmatched.values())} "
          f"| dedup: skipped_same_code={len(skipped_same_code)} merged={len(merged_same_name)} kept_namesakes={len(kept_namesakes)} held_back={sum(len(k['held_back']) for k in kept_namesakes)}")

    # An apply against a database that still runs the old import (no app_status_kept in the result) would overwrite a status changed in the app after the
    # export day, and the first chunk would be committed before the report below could say so. Ask first, read-only (a dry run of the first chunk), and
    # refuse before the import run opens or any chunk is written. A dry run is not refused: its report prints the same warning. KEEP when editing this runner for a new round.
    if args.apply and payload:
        probe = r.call_rpc(url, key, payload[:args.chunk], False, export_day=EXPORT_DAY)
        if "app_status_kept" not in probe:
            print("!!! STATUS PROTECTION UNAVAILABLE - the database still runs the old import (no app_status_kept in the result): a status changed in the "
                  "app after the export day WOULD be overwritten. NOTHING WAS APPLIED: apply the import's migrations first, then run again.")
            return 1

    # A retry after an unfinished run can replace a phone / civil status a guard confirmed: list those guards BEFORE anything is opened (--accept-run,
    # or a preview while the newest run is unfinished or not ok). KEEP when editing this runner for a new round.
    try:
        retried_run = args.accept_run if args.apply else unfinished_newest_run(url, key)
        if retried_run is not None:
            candidates, unchecked = confirmed_candidates(rows, payload, url, key, args.chunk)
            print_would_replace(retried_run, would_replace(candidates, url, key), unchecked)
    except Exception as e:  # noqa: BLE001 - only the exception type is ever printed (a message can carry row values)
        why = f"could not build the list of confirmed details this import would replace ({type(e).__name__})"
        if args.apply:
            print(f"REFUSED: {why}; nothing was imported, try again", file=sys.stderr)
            return 2
        print(f"NOTE: {why}; the preview goes on")

    # Right before the run opens (apply only): the day window again with a fresh Manila today (the checks above may have crossed midnight), and
    # the "older than the last imported sheet" refusal the database raises only after the run is open.
    if args.apply:
        # the run-table read first: it can take a while, so the Manila day is read after it, as close to the run opening as possible
        problem = older_than_last_import_problem(EXPORT_DAY, url, key) or live_import_day_problem(EXPORT_DAY, import_run.today_pht())
        if problem:
            print(f"REFUSED: {problem}", file=sys.stderr)
            return 2

    # The earlier apply's list must be gone before anything is sent: one still there after this run would be read as this run's (#503). Until the run
    # is open it is still the last apply's, so here only its folder's permissions are checked; it is deleted once the run is open.
    earlier = held_back_path(report_file, True)
    if args.apply and earlier.exists() and not os.access(earlier.parent, os.W_OK | os.X_OK):
        print(f"REFUSED: cannot remove the earlier held-back list: {earlier} - nothing was imported; "
              "make its folder writable, then run again", file=sys.stderr)
        return 2

    # Record the import run around the writes (Deployment Statistics, Rev 3 F2): opened before the
    # first chunk, closed after the stale-leave sweep (so its writes sit inside the run) even when a
    # chunk raises. A dry run never opens one. KEEP THIS WITH-BLOCK when editing this runner for a new round:
    # scripts/reseed_round.py refuses a runner without it. A begin error other than "not deployed yet"
    # raises ImportRunError here, before any chunk is applied (handled under __main__ below).
    lic_mismatch = False
    code_components = build_code_components(payload)  # #2956: one key per guard in the kept / licence lists below
    with import_run.tracked_import_run(url, key, args.apply, export_day=EXPORT_DAY, accept_run_id=args.accept_run) as run_id:
        if args.apply:
            try:
                earlier.unlink(missing_ok=True)
            except OSError as e:  # closes the run as not ok, before the first chunk
                raise import_run.ImportRunError(f"the earlier held-back list could not be deleted ({type(e).__name__}): {earlier}") from None
        match = defaultdict(int)
        changes = defaultdict(int)
        code_supp = 0
        trans = defaultdict(int)  # (from,to) -> n
        movements = defaultdict(int)  # 20260812153000: RPC files movement rows on out-status changes
        post = None
        # expired-licence duty block (20261227100100): every chunk lists the people it put on duty with an expired / missing licence
        # One entry per person across the whole run (#2533): a chunk lists a guard once even when two sheet rows match them, and a guard the sheet
        # repeats in two chunks is kept once here (keyed by guard code, else name).
        lic_blocked: list = []
        lic_seen: dict = {}  # key -> the entries listed for it so far (see merge_chunk_entries)
        # confirmed-details protection: a guard's contact number / civil status the sheet would have replaced
        prot: dict = defaultdict(int)
        conflicts = 0
        prot_codes: list = []
        # guards kept as the app has them (20270117110500): the RPC returns every one of a chunk; one entry per guard across the run (keyed by guard code,
        # else name); .get() below so an older RPC still prints, and app_kept_missing tells that apart from "no guard kept"
        app_kept_rows: list = []
        app_kept_seen: dict = {}
        app_kept_ever: set = set()  # raw keys of every kept entry ever listed, also those a later chunk replaced (#2956)
        app_kept_missing = False
        day_missing = False

        n = len(payload)
        for i in range(0, n, args.chunk):
            batch = payload[i:i + args.chunk]
            if args.apply and i > 0:
                # #1828 layer 2: the earlier chunks are committed, so re-read the employees and judge THIS chunk
                # against them (the first chunk is covered by the pre-run pass). A chunk emptied by drops is skipped.
                batch = recheck_batch(rows[i:i + args.chunk], i // args.chunk + 1, url, key,
                                      sim_trace[i // args.chunk - 1] if i // args.chunk - 1 < len(sim_trace) else None,
                                      name_code_conflicts)
                if not batch:
                    print(f"  batch {i//args.chunk + 1:>2} rows {i+1}-{min(i+args.chunk,n):<5} "
                          f"skipped: every row dropped by the re-check")
                    continue
            # KEEP export_day=EXPORT_DAY, import_run_id=run_id when editing this runner for a new round: an apply without them is refused by the RPC (and reseed_round.py refuses the runner)
            res = r.call_rpc(url, key, batch, args.apply, export_day=EXPORT_DAY, import_run_id=run_id)
            if args.apply:
                # The chunk is committed (call_rpc raises otherwise): stamp the run's last activity, so a run
                # closed as stale ends where its work ended (PR 3 D5 / R3 / F4). Retried, never fatal, and a
                # no-op without a run id. A dry run writes nothing and never touches. KEEP when editing this runner for a new round.
                import_run.touch_roster_import_run(url, key, run_id)
            mb = res.get("match", {})
            for k in ("direct", "prev_code", "name", "inserted"):
                match[k] += mb.get(k, 0)
            for k, v in (res.get("changes") or {}).items():
                if isinstance(v, int):
                    changes[k] += v
            code_supp += res.get("name_code_suppressed", 0)
            chunk_trans = res.get("status_transitions", [])
            for t in chunk_trans:
                trans[(t.get("from"), t.get("to"))] += t.get("n", 0)
            if res.get("post"):
                post = res["post"]  # last non-null wins (apply only)
            # .get() with defaults so an older RPC without the keys still prints
            chunk_lic = res.get("licence_blocked_on_duty") or []
            if len(chunk_lic) != int(res.get("licence_blocked_total") or 0):
                # a lost or truncated list would hide people: fail loud (non-zero exit), per chunk
                print(f"!!! LICENCE LIST MISMATCH in a chunk: collected {len(chunk_lic)} but it reported {res.get('licence_blocked_total')}. Do NOT trust the list.")
                lic_mismatch = True
            lic_blocked = merge_chunk_entries(chunk_lic, lic_seen, code_components, args.apply)
            # confirmed-details protection (20261231300000): .get() so an older RPC still prints
            for k, v in (res.get("protected_by_confirmation") or {}).items():
                if isinstance(v, int):
                    prot[k] += v
            conflicts += int((res.get("old_site_conflicts") or {}).get("employees") or 0)
            prot_codes.extend(p.get("guard_code") for p in ((res.get("samples") or {}).get("protected") or []) if p.get("guard_code"))
            if "app_status_kept" not in res:
                app_kept_missing = True
            app_kept_rows = merge_chunk_entries((res.get("samples") or {}).get("app_status_kept") or [], app_kept_seen, code_components, args.apply, app_kept_ever)
            if res.get("export_day_missing"):
                day_missing = True
            for k, v in (res.get("movements") or {}).items():
                if isinstance(v, int):
                    movements[k] += v
            # markers = prior-code marker episodes minted for this chunk (prospective
            # on a dry run, actual on apply). Non-zero is normal and healthy — it is
            # the reseed keeping previous_guard_codes derivable instead of drifting.
            # mv = movement rows the root-cause fix files for out-status changes
            # (would_file on a dry run, filed on apply).
            # .get() so an older RPC without the key still prints.
            mv = res.get("movements") or {}
            print(f"  batch {i//args.chunk + 1:>2} rows {i+1}-{min(i+len(batch),n):<5} "
                  f"direct={mb.get('direct',0)} name={mb.get('name',0)} ins={mb.get('inserted',0)} "
                  f"markers={res.get('prior_code_markers','-')} "
                  f"mv={mv.get('filed' if args.apply else 'would_file', '-')}")

        # The ship report is written later, by gen_ship_report.py, and only this run knows what it held back (#503): names in the file, never here.
        try:
            saved = write_held_back(report_file, r.XLSX_PATH, digest, args.apply, name_code_conflicts,
                                    survivor_count, merged_same_name, kept_namesakes)
            print(f"\nheld-back rows saved ({len(name_code_conflicts)}): {saved}")
        except Exception as e:  # noqa: BLE001 - the chunks are already sent: report it, never stop the import; only our own words or the type are printed
            why = str(e) if isinstance(e, SheetChanged) else type(e).__name__
            print(f"\n⚠ HELD-BACK LIST NOT SAVED ({why}): gen_ship_report.py will refuse until an --apply of this sheet saves it")

        print("\n=== MATCH CASCADE ===")
        for k in ("direct", "prev_code", "name", "inserted"):
            print(f"  {k:10} {match[k]}")
        print(f"  guard_code rewrites suppressed (invariant #16): {code_supp}")
        print(f"  stale offboardings suppressed (exit date predates current episode): "
              f"{len(stale_exits)}")
        shared_prev = sum(d.get("matched_by") == "prev_code_shared" for d in name_code_conflicts)
        print(f"  name/code conflicts dropped (code belongs to a different person): "
              f"{len(name_code_conflicts) - shared_prev}")
        chained = sum(d.get("matched_by") == "prev_code_shared" and bool(d.get("from_held_row")) for d in name_code_conflicts)
        print(f"  rows held back (same previous code as another row of the sheet): {shared_prev - chained}")
        if chained:
            print(f"  rows held back (previous code given by a held-back row): {chained}")
        print(f"  app reassignments protected (AO newer than the export): "
              f"{len(app_reassigns)}")
        print(f"  moves through UNCONFIRMED aliases (confirm placement before apply; listed above): "
              f"{len(unconfirmed_moves)}")

        print("\n=== WOULD CHANGE (sheet differs from DB, matched rows) ===")
        order = ["matched", "status", "detachment", "detach_newly_set", "detach_moved",
                 "gender", "civil_status", "religion", "birth_date", "educational_attainment",
                 "contact_number", "email", "sss_number", "bir_tin", "philhealth_prn",
                 "atm_number", "net_worth", "start_date", "height"]
        for k in order:
            if k in changes:
                print(f"  {k:24} {'unknown' if preview_note and k in ('civil_status', 'contact_number') else changes[k]}")
        if preview_note:
            print(f"  {preview_note}")

        # EVERY transition, largest first (ties by name, so the order is stable): the round's ship
        # report copies this table, and a top-N cut lost 12 single-guard transitions in round 22.
        # KEEP the full list when editing this runner for a new round (pinned by scripts/__tests__/reseed-apply-path.test.ts).
        print("\n=== STATUS TRANSITIONS (old -> new, all) ===")
        for (frm, to), nn in sorted(trans.items(), key=lambda kv: (-kv[1], str(kv[0][0]), str(kv[0][1]))):
            print(f"  {str(frm):22} -> {str(to):20} {nn}")
        print(f"  (distinct transitions: {len(trans)}; total guards changing status: {sum(trans.values())})")
        # Since migration 20261126100000 the RPC returns EVERY (from, to) pair of a chunk (it used to cut at the 40 largest,
        # smallest dropped). Safety net, kept: reconcile the table with the RPC's own status count. Both come from the same
        # join + predicate and every missing pair has n >= 1, so a count mismatch is exactly "the table is short".
        # KEEP when editing this runner for a new round (pinned by scripts/__tests__/reseed-apply-path.test.ts).
        listed, status_total = sum(trans.values()), changes.get("status", 0)
        table_short = listed != status_total
        if table_short:
            # After --apply the statuses already match the sheet, so a later dry run lists nothing.
            # The RPC returns every pair since migration 20261126100000, so a mismatch means production runs the capped
            # function (that migration is not applied yet, or it was rolled back) or a bug in the RPC / this reconcile.
            # Against a capped function a dry run with a smaller --chunk still lists the missing pairs.
            recover = ("the pre-apply dry run's table (or the database) holds the missing pairs: a dry run now "
                       "lists nothing" if args.apply else "a dry run with a smaller --chunk lists the missing pairs")
            print(f"  ⚠ TRANSITION TABLE INCOMPLETE: lists {listed} of {status_total} status changes "
                  f"({status_total - listed} missing); the RPC returns every pair since migration 20261126100000, "
                  f"so production runs the capped function (that migration is not applied yet, or was rolled back) "
                  f"or this is a bug — {recover}")

        # offboard transitions specifically (trigger: episode lifecycle + account revoke)
        OFFBOARD = {'dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'}
        into_off = sum(n for (f, t), n in trans.items() if t in OFFBOARD and f not in OFFBOARD)
        outof_off = sum(n for (f, t), n in trans.items() if f in OFFBOARD and t not in OFFBOARD)
        # Summed from the same table: when it is short these are lower bounds, so say so.
        at_least = "at least " if table_short else ""
        print(f"\n  -> into offboard status:  {at_least}{into_off}")
        print(f"  -> out of offboard status: {at_least}{outof_off}")

        # Movement rows filed by the RPC for guards moving ONTO an out-guard status
        # (root-cause fix 20260812153000, movement-backfill design §6). would_file
        # is the dry-run prospective count; filed is the actual apply count.
        # Non-zero skipped_no_detachment = guards who changed to an out status but
        # have no detachment anywhere → they stay status-only; file them by hand
        # via the tracker's ?missing=1 worklist.
        key_mv = "filed" if args.apply else "would_file"
        print(f"\n=== MOVEMENT ROWS ({'FILED' if args.apply else 'WOULD FILE (dry-run)'}) ===")
        print(f"  {key_mv:24} {movements.get(key_mv, 0)}")
        print(f"  {'skipped_no_detachment':24} {movements.get('skipped_no_detachment', 0)}")
        print(f"  {'skipped_duplicate':24} {movements.get('skipped_duplicate', 0)}")
        # 20261103140100: AWOL out-status movements dated by the sheet's AWOL Date
        # (when trustworthy) instead of the run day. Subset of would_file / filed.
        # Missing on an older RPC -> 0, so the print never breaks.
        key_awol = "awol_dated" if args.apply else "would_awol_date"
        print(f"  {key_awol:24} {movements.get(key_awol, 0)}")
        # Deployment Statistics PR 3 (D1 / X3): the RPC also files the "returned to duty" movement of each guard
        # it puts back on duty from an out status (assignment_order, or on_duty_borrowed). Dry run:
        # returns_would_file; apply: returns_filed. returns_skipped_no_detachment = returns with no detachment
        # anywhere: the status flips, the return stays unfiled. A return is not leftover work, so
        # scripts/reseed_round.py's residue parser ignores both lines. Missing on an older RPC -> 0.
        key_ret = "returns_filed" if args.apply else "returns_would_file"
        print(f"  returns {'filed' if args.apply else 'would file'} {movements.get(key_ret, 0)} "
              f"(no detachment {movements.get('returns_skipped_no_detachment', 0)})")

        print("\n=== PROTECTED BY GUARD CONFIRMATION ===")
        if day_missing:
            print("!!! EXPORT DAY MISSING - nothing protected")
        if app_kept_missing:
            print("!!! STATUS PROTECTION UNAVAILABLE - the database still runs the old import (no app_status_kept in the result): a status changed in the app after the export day WOULD be overwritten")
        # guards = guard-rows: a guard repeated across chunks counts once per chunk
        print("  protected by guard confirmation: " + " · ".join(f"{label} {'unknown' if preview_note else prot.get(k, 0)}" for k, label in r.PROTECTED_COUNTS)
              + " (a guard repeated across chunks counts once per chunk)")
        print(f"  old-site conflicts (duplicate rows whose raw cells differ): {conflicts}"
              + ("" if args.apply else " (a pair split across chunks is counted on apply only)"))
        if prot_codes and not preview_note:
            print(f"  e.g. {', '.join(prot_codes[:12])}")
        if preview_note:
            print(f"  {preview_note}")

        # 20270117110500 (owner ruling 2026-12-02): a status the app changed AFTER the sheet's export day stays; the sheet never overwrites it.
        print("\n=== CHANGED IN THE APP AFTER THE SHEET WAS EXPORTED — KEPT AS THE APP HAS IT ===")
        print(f"  {len(app_kept_rows)} guard(s) keep the app's status, end date and detachment" + (" (not checked: see above)" if app_kept_missing else ""))
        # raw keys of the entries printed below; app_kept_ever also holds keys of entries a later chunk replaced or skipped
        kept_listed: set = set()
        for p in app_kept_rows:
            kept_listed.add(p.get('guard_code') or p.get('name'))
            ao = app_reassign_by_key.get(p.get('guard_code') or p.get('name')) or {}
            print(f"  {p.get('guard_code') or (('employee ' + str(p['employee_id'])) if p.get('employee_id') else '-'):12} {'row ' + str(ao.get('sheet_row')) if ao.get('sheet_row') else '-':10} sheet {p.get('sheet_status') or '-':20} app {p.get('app_status') or '-':20} changed {p.get('changed_on') or '-'}")
            # 20270120100500 (#2945): a transfer the app made after the export day is kept too; show the two stores when they differ.
            # An Assignment-Order move had its sheet store blanked by suppress_app_reassigned_detachments above (the RPC then sees none), so the sheet's
            # store comes from that list (ids -> names via dets); with no store from either side there is nothing to show.
            sheet_store = p.get('sheet_detachment') or ao.get('sheet')
            # the RPC always returns app_detachment: null there means the app cleared the store, so the preflight store is used only when the key is absent (an older function)
            app_store = p['app_detachment'] if 'app_detachment' in p else ao.get('app')
            if sheet_store and sheet_store != app_store:
                print(f"  {'':12} store: sheet {sheet_store} · app {app_store or '-'} (kept)")
        # An Assignment-Order move with the status and end date unchanged is not in the RPC's list at all (the sheet store was blanked above): show it here with both stores.
        # A key some chunk reported that is not the raw key of a printed entry (the entry was replaced by a later chunk's code, or a namesake was skipped) still
        # shows its stores: the printed entry has no store line, its sheet store having been blanked above.
        for emp_key, ao in app_reassign_by_key.items():
            if emp_key not in kept_listed:
                why = ("an entry with this name is listed above under another code" if emp_key in app_kept_ever else "the RPC did not list this guard")
                print(f"  {ao.get('guard_code') or '-':12} {'row ' + str(ao.get('sheet_row')) if ao.get('sheet_row') else '-':10} store: sheet {ao.get('sheet') or '-'} · app at preflight {ao.get('app') or '-'} (Assignment Order after the export; {why})")

        print("\n=== BLOCKED LICENCE PUT ON DUTY ===")
        print(f"  {len(lic_blocked)} person(s) expired / no licence date, on a posted status (the reseed never skips them; HR must fix the date)")
        for p, label in zip(lic_blocked, r.licence_entry_labels(lic_blocked, rows)):
            print(f"  {label:12} {p.get('employee_type') or '-':10} {p.get('state') or '-':8} licence expired / no date")

        if post:
            print("\n=== POST-IMPORT DB STATE ===")
            for k, v in post.items():
                print(f"  {k:18} {v}")

        # Final step: close stale leave returns for guards this (or any prior)
        # import flipped back to on_duty. Dry-run on dry-run, apply on apply.
        run_stale_leave_sweep(url, key, args.apply)

    if not args.apply:
        if preview_note:
            print(f"\n{preview_note}")
        print("\nDRY RUN only — no rows modified.")
    return 2 if lic_mismatch else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except import_run.ImportRunError as e:
        sys.exit(f"ABORTED before any chunk was applied — nothing was written: {e}")
