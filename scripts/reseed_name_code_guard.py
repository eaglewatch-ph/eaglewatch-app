"""Refuse to import a sheet row whose guard code points at a different person.

THE DEFECT (the movement-side version of this already corrupted one record)
---------------------------------------------------------------------------
The reseed resolves a sheet row to an employee by `guard_code` first, then by
`full_name` (invariant #16 — never the reverse, and never rewrite the code from
the sheet). That cascade trusts the code absolutely: if the sheet mistypes one
digit, the row lands on a REAL but WRONG employee and the reseed — where the
sheet is master — overwrites that person's status, hire date and exit dates with
another guard's data. Nothing in the pipeline compares the two names, even
though both are sitting right there.

The app hit exactly this shape on the movement side: an `on_sick_leave` filed
against a guard who had resigned years earlier, whose narrative named the guard
holding the adjacent code, one digit out. The importer now compares names (see
`compareSheetGuardName` in `lib/movements/import-match.ts`); this module is the
same rule for the reseed, and is a deliberate PORT of that TypeScript function
— the self-test below shares its cases so the two cannot silently diverge.

THE RULE
--------
Compare the sheet's name against the name of the employee its code resolved to:

  * 'match'           — surname agrees (allowing for suffix placement, accents,
                        compound surnames and single-character typos). Import.
  * 'surname_differs' — given name agrees, surname does not. IMPORTS ANYWAY: a
                        married name is exactly this shape, and the sheet is
                        master for names, so suppressing it would freeze a real
                        rename out of the DB forever.
  * 'unrelated'       — nothing in common. The row is DROPPED and reported.

Only 'unrelated' drops, and only for rows that matched BY CODE: the row's own
code, or — when no employee holds it — the employee holding the HIGHEST of its
Previous Guard Codes (the RPC's cascade, reused via `match_employee`; a code
bump whose old code now belongs to someone else is the same wrong-person trap).
This is deliberately narrow — same posture as `suppress_stale_exit_dates`: it fires only
when the sheet contradicts itself against the DB, and it is NOT a general
"DB wins over sheet".

Report-and-skip, not abort: the reseed applies one transaction per chunk, so
raising here would kill a whole batch over one bad row (the 2026-08-05 lesson).
The row is left out of the payload and printed for HR to fix at source in Glide.

CARRY-FORWARD: like `reseed_junk_codes.py` / `detachment_aliases.py`, every
edit of the reseed parser (reseed_employees_from_xls.py) MUST keep
`from reseed_name_code_guard import compare_sheet_guard_name` plus the
`drop_name_code_conflicts()` call in `main()` AND in the chunked runner. The chunked runner calls
`drop_chunked_name_code_conflicts()` (through the parser's `drop_name_code_conflicts_from_db(..., chunk_size=)`)
instead, plus the between-chunk re-check in its `apply_chunks()` (#1828): keep both.
"""
from __future__ import annotations

import unicodedata

from detachment_aliases import match_employee

# Suffixes the sheet and the DB place inconsistently ("Race Jr, Leguba S." vs
# "Race, Leguba S. Jr."). Never a required token.
_NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "v"}


def _norm_loose(s: str | None) -> str:
    """Lowercase, strip diacritics, collapse whitespace."""
    if not s:
        return ""
    folded = unicodedata.normalize("NFKD", str(s).strip().lower())
    folded = "".join(c for c in folded if not unicodedata.combining(c))
    return " ".join(folded.split())


def _sig_tokens(s: str) -> list[str]:
    """Significant tokens: punctuation stripped, suffixes and single chars dropped."""
    out: list[str] = []
    for raw in _norm_loose(s).replace(".", " ").replace(",", " ").split():
        tok = "".join(c for c in raw if c.isalnum() or c == "-")
        if len(tok) > 1 and tok not in _NAME_SUFFIXES:
            out.append(tok)
    return out


def _within_one_edit(a: str, b: str) -> bool:
    """Are `a` and `b` at most one insert/delete/substitution apart?"""
    short, long = (a, b) if len(a) <= len(b) else (b, a)
    if len(long) - len(short) > 1:
        return False
    i = j = edits = 0
    while i < len(short) and j < len(long):
        if short[i] == long[j]:
            i += 1
            j += 1
            continue
        edits += 1
        if edits > 1:
            return False
        if len(short) == len(long):
            i += 1
            j += 1
        else:
            j += 1
    return edits + (len(long) - j) + (len(short) - i) <= 1


def _token_akin(a: str, b: str) -> bool:
    """Same word, allowing stored abbreviations and single-character typos.

    Length-gated on purpose: short tokens ("dela", "san", "roa") collide far too
    easily in PH surnames to fuzzy-match.
    """
    if a == b:
        return True
    if len(a) >= 4 and len(b) >= 4 and (a in b or b in a):
        return True
    return len(a) >= 5 and len(b) >= 5 and _within_one_edit(a, b)


def _any_akin(a_list: list[str], b_list: list[str]) -> bool:
    return any(_token_akin(a, b) for a in a_list for b in b_list)


def _name_parts(name: str | None) -> tuple[list[str], list[str], bool]:
    """(surname_tokens, given_tokens, has_comma) for a "Last, First M." string."""
    folded = _norm_loose(name)
    if "," not in folded:
        return [], _sig_tokens(folded), False
    head, _, tail = folded.partition(",")
    return _sig_tokens(head), _sig_tokens(tail), True


def compare_sheet_guard_name(sheet_name: str | None, db_full_name: str | None) -> str:
    """'match' | 'surname_differs' | 'unrelated'.

    Biased hard towards 'match': a false conflict DROPS a legitimate row from the
    reseed, which is worse than importing a row a human should have eyeballed.
    """
    s_sur, s_giv, s_comma = _name_parts(sheet_name)
    d_sur, d_giv, d_comma = _name_parts(db_full_name)
    s_all = s_sur + s_giv
    d_all = d_sur + d_giv
    if not s_all or not d_all:
        return "match"                       # no signal — never cry wolf

    if not s_comma or not d_comma:
        # No reliable surname boundary on one side; any token hit is enough.
        return "match" if _any_akin(s_all, d_all) else "unrelated"

    if _any_akin(s_sur, d_sur):
        return "match"
    # Surname missed. Any other signal — including the cross pairings, which
    # catch a row that swapped the halves — keeps it a warning, not a drop.
    if _any_akin(s_giv, d_giv) or _any_akin(s_sur, d_giv) or _any_akin(s_giv, d_sur):
        return "surname_differs"
    return "unrelated"


def _drop_record(row: dict, emp: dict, matched_by: str) -> dict:
    """The report row for one sheet row that is not sent; `emp` is the employee it resolved to."""
    return {"guard_code": str(row.get("guard_code") or "").strip(), "sheet_name": row.get("name"),
            "db_name": emp["full_name"], "status": row.get("status"),
            "matched_code": emp["guard_code"], "matched_by": matched_by}


def _conflict_record(row: dict, employees_by_code: dict) -> dict | None:
    """The drop record for one sheet row, or None when it is kept (the shared matcher).

    Resolves the employee with the RPC's own cascade (`match_employee`) over `employees_by_code`
    and reports the row when that employee's name is 'unrelated' to the row's. `matched_by` is
    'direct' or 'prev_code'.
    """
    code = str(row.get("guard_code") or "").strip()
    emp = match_employee(row, employees_by_code, {}) if code else None
    db_name = emp["full_name"] if emp else None
    if db_name and compare_sheet_guard_name(row.get("name"), db_name) == "unrelated":
        return _drop_record(row, emp, "direct" if emp["guard_code"] == code else "prev_code")
    return None


def drop_name_code_conflicts(rows: list[dict], name_by_code: dict[str, str]) -> list[dict]:
    """Remove (in place) rows whose matched employee has an unrelated name.

    `name_by_code` maps a DB `guard_code` (stripped) to that employee's
    `full_name`; it must hold EVERY employee that has a code (name "" if none),
    because the RPC picks the highest held prev_code among all code holders.

    The employee a row would hit is resolved with the RPC's own cascade
    (`detachment_aliases.match_employee`): the row's own code, else the employee
    holding the HIGHEST of the row's Previous Guard Codes. Rows with no code, or
    neither the code nor a prev code known to the DB, can only match by name,
    where a conflict is impossible by construction (same name), so the name index
    is left empty. An employee with no name never conflicts.

    Returns the dropped rows for reporting: `guard_code`, `sheet_name`,
    `db_name`, `status`, plus `matched_code` (the DB code the row resolved to)
    and `matched_by` ('direct' | 'prev_code').
    """
    employees_by_code = {c: {"guard_code": c, "full_name": n} for c, n in name_by_code.items()}
    dropped: list[dict] = []
    keep: list[dict] = []
    for row in rows:
        rec = _conflict_record(row, employees_by_code)
        if rec:
            dropped.append(rec)
        else:
            keep.append(row)
    if dropped:
        rows[:] = keep
    return dropped


def _name_key(name: str | None) -> str:
    """The RPC's name key: lower(trim(full_name))."""
    return (name or "").strip().lower()


def drop_chunked_name_code_conflicts(rows: list[dict], name_by_code: dict[str, str],
                                     chunk_size: int, all_names=None,
                                     trace: list | None = None) -> list[dict]:
    """The wrong-person guard for a run applied in CHUNKS (#1828): simulate the run.

    `drop_name_code_conflicts` judges every row against one DB snapshot. But the roster
    import applies one transaction per chunk, and each chunk re-runs the RPC cascade
    against the table AS THE EARLIER CHUNKS LEFT IT. A code an earlier chunk creates or
    re-codes (row P) can capture a later row Q through Q's previous code, which the
    snapshot pass never sees (and a dry run, which commits nothing, never shows).

    So this walks the rows chunk by chunk, in payload order, keeping a simulated index
    that starts as the DB snapshot (`name_by_code`: code -> full_name of EVERY employee
    with a code; `all_names`: the name of EVERY employee, coded or not, default the names
    in `name_by_code`). For each chunk it (i) judges every row against the index AS IT
    STANDS BEFORE THE CHUNK (the RPC builds _roster_in and matches the whole chunk at
    once, 20261108120100_reseed_stamps_after_lock.sql:224-253), with the RPC's own cascade
    (direct code, then the highest held prev code in TEXT order, then name only when the
    row's code is unheld); (ii) drops a row matched through a code whose name is
    'unrelated' (the DB-pass rule; `matched_by` 'prev_code' when the holder is in the
    DB snapshot, 'prev_code_sheet' when the simulation created or re-coded it);
    (iii) drops EVERY row of the chunk that reaches an employee another row of the same
    chunk also reaches by previous code ('prev_code_shared', #487): the prev_code UPDATE
    would apply one of them and which one is unpredictable, so none is sent and the
    employee keeps its code; and (iv) applies the KEPT rows' effects. A dropped row is not
    sent, so it is neither judged later as a holder nor counted toward the chunk: chunks
    fill with KEPT rows, exactly as the runner slices the rebuilt payload. Chunk 1 is
    today's DB pass plus (iii).

    Effects, read from `reseed_roster`'s write statements (same file, apply block):
      * direct match (`UPDATE ... match_via = 'direct'`, :544-581): updates status, dates,
        contact fields and previous_guard_codes. It does NOT write guard_code or
        full_name, so the code index does not change.
      * prev_code match (:583-626): sets `guard_code = i.guard_code` and moves the old
        code into previous_guard_codes. The employee is re-coded to the row's code (the
        old code leaves the index); full_name is NOT written, so the holder keeps its name.
      * name match (:628-665): same column list as 'direct', no guard_code write (invariant
        #16, the canonical code is kept): no change to the code index.
      * no match (:667-688): INSERT with guard_code = i.guard_code, full_name = i.name: a
        new holder of the row's code (a codeless row inserts a codeless employee).
      * every other column (status, dates, detachment, email, previous_guard_codes, the
        terminal-detachment clear at :690, the episode/marker writes after it) does not
        touch a code's owner or its name, so it does not matter for this guard.
    Names never change (no statement writes full_name on a matched row), so the set of
    known names only grows, by inserts.

    The result is dropped IN PLACE like `drop_name_code_conflicts`; the report rows carry the
    same keys. `trace`, when given, receives a copy of the simulated code -> name index after
    each chunk, so the runner can compare it with the DB it re-reads between chunks.
    """
    index = {c: {"guard_code": c, "full_name": n} for c, n in name_by_code.items()}
    names = {_name_key(n) for n in (all_names if all_names is not None else name_by_code.values())}
    names.discard("")
    touched: set[str] = set()          # codes the simulation created or re-coded
    size = max(1, int(chunk_size))
    dropped: list[dict] = []
    keep: list[dict] = []
    pos = 0
    while pos < len(rows):
        chunk: list[tuple[dict, dict | None, bool]] = []  # (kept row, employee matched in the pre-chunk index, by prev code)
        shared: set[str] = set()       # codes two or more rows of this chunk reach by previous code
        while pos < len(rows) and len(chunk) < size:
            row = rows[pos]
            pos += 1
            rec = _conflict_record(row, index)
            if rec:
                if rec["matched_by"] == "prev_code" and rec["matched_code"] in touched:
                    rec["matched_by"] = "prev_code_sheet"
                dropped.append(rec)
                continue
            code = str(row.get("guard_code") or "").strip()
            emp = match_employee(row, index, {}) if code else None
            # Decided before the chunk's effects: an earlier row of this chunk may re-code `emp` (#478).
            by_prev = emp is not None and emp["guard_code"] != code
            if by_prev:
                twin = next((i for i, (_, e, p) in enumerate(chunk) if p and e is emp), None)
                if twin is not None:            # hold the earlier row back too: its slot is free again
                    shared.add(emp["guard_code"])
                    dropped.append(_drop_record(chunk.pop(twin)[0], emp, "prev_code_shared"))
                if emp["guard_code"] in shared:
                    dropped.append(_drop_record(row, emp, "prev_code_shared"))
                    continue
            chunk.append((row, emp, by_prev))
        # Effects, applied together: the whole chunk was judged against the pre-chunk state.
        inserted_names: set[str] = set()
        for row, emp, by_prev in chunk:
            keep.append(row)
            code = str(row.get("guard_code") or "").strip()
            if emp is not None:
                if by_prev and index.get(emp["guard_code"]) is emp:
                    del index[emp["guard_code"]]         # prev_code match: re-coded to the row's code
                    emp["guard_code"] = code
                    index[code] = emp
                    touched.add(code)
                continue                                  # direct: nothing changes
            key = _name_key(row.get("name"))
            if key and key in names:
                continue                                  # matched by name: canonical code kept
            if code:
                index[code] = {"guard_code": code, "full_name": row.get("name") or ""}
                touched.add(code)
            if key:
                inserted_names.add(key)
        names |= inserted_names
        if trace is not None:
            trace.append({c: e["full_name"] for c, e in index.items()})
    if dropped:
        rows[:] = keep
    return dropped


if __name__ == "__main__":  # self-test — mirrors lib/movements/import-match.ts
    c = compare_sheet_guard_name
    # The real incident: adjacent code, completely different person.
    assert c("MORVEL, BRISA P.", "Tavolo, Quenti V.") == "unrelated"
    # Ordinary matches.
    assert c("Tavolo, Quenti V.", "Tavolo, Quenti V.") == "match"
    assert c("TAVOLO, QUENTI", "Tavolo, Quenti V.") == "match"
    # Known sheet drift: suffix placement, accents, typo, compound surname.
    assert c("Race Jr, Leguba S.", "Race, Leguba S. Jr.") == "match"
    assert c("Ñetoba, Zélu", "Netoba, Zelu M.") == "match"
    assert c("Tavole, Quenti", "Tavolo, Quenti V.") == "match"
    assert c("Dela Cruz, Juan", "Delacruz, Juan P.") == "match"
    # Married name / shared first name — warn, never drop.
    assert c("Santos, Maria", "Dela Cruz, Maria L.") == "surname_differs"
    # No comma on the sheet side: any token hit is enough.
    assert c("Brisa Morvel", "Morvel, Brisa P.") == "match"
    assert c("Quenti Tavolo", "Morvel, Brisa P.") == "unrelated"
    # Nothing to compare.
    assert c("", "Tavolo, Quenti V.") == "match"
    assert c("Tavolo, Quenti V.", "") == "match"
    assert c("A B", "Tavolo, Quenti V.") == "match"
    # Short tokens are never fuzzy-matched into false agreement.
    assert c("Roa, Mark", "Rea, Jonas") == "unrelated"

    rows = [
        {"guard_code": "14600", "name": "MORVEL, BRISA P.", "status": "on_duty"},
        {"guard_code": "14601", "name": "Morvel, Brisa P.", "status": "on_duty"},
        {"guard_code": None, "name": "Nobody, Known", "status": "on_duty"},
        {"guard_code": "99999", "name": "Unknown Code, Person", "status": "on_duty"},
    ]
    dropped = drop_name_code_conflicts(
        rows, {"14600": "Tavolo, Quenti V.", "14601": "Morvel, Brisa P."}
    )
    assert len(dropped) == 1 and dropped[0]["guard_code"] == "14600", dropped
    assert len(rows) == 3 and all(r["guard_code"] != "14600" for r in rows)
    assert dropped[0]["matched_by"] == "direct" and dropped[0]["matched_code"] == "14600"
    # #1819: unknown new code, but its Previous Guard Code is someone else's.
    rows = [{"guard_code": "20001", "name": "Morvel, Brisa P.", "status": "on_duty",
             "prev_codes": ["14600"]}]
    dropped = drop_name_code_conflicts(rows, {"14600": "Tavolo, Quenti V."})
    assert len(dropped) == 1 and rows == [], dropped
    assert dropped[0]["matched_by"] == "prev_code" and dropped[0]["matched_code"] == "14600"
    assert dropped[0]["guard_code"] == "20001" and dropped[0]["db_name"] == "Tavolo, Quenti V."
    # ... and the same row is kept when that previous code is really its own.
    rows = [{"guard_code": "20001", "name": "Morvel, Brisa P.", "prev_codes": ["14600"]}]
    assert drop_name_code_conflicts(rows, {"14600": "Morvel, Brisa P."}) == [] and len(rows) == 1
    # #1828: a holder the SAME sheet creates in an earlier chunk (P: 14600 in chunk 1, Q: prev 14600 in chunk 2).
    p = {"guard_code": "14600", "name": "Tavolo, Quenti V.", "status": "on_duty", "prev_codes": []}
    q = {"guard_code": "20001", "name": "Morvel, Brisa P.", "status": "on_duty", "prev_codes": ["14600"]}
    rows = [dict(p), dict(q)]
    dropped = drop_chunked_name_code_conflicts(rows, {}, 1)
    assert [d["guard_code"] for d in dropped] == ["20001"] and len(rows) == 1, dropped
    assert dropped[0]["matched_by"] == "prev_code_sheet" and dropped[0]["matched_code"] == "14600"
    rows = [dict(p), dict(q)]                       # one chunk: the RPC matches against the pre-chunk state
    assert drop_chunked_name_code_conflicts(rows, {}, 2) == [] and len(rows) == 2
    rows = [dict(p), dict(q)]                       # P matched BY NAME (DB holds 11111): nobody holds 14600
    assert drop_chunked_name_code_conflicts(rows, {"11111": "Tavolo, Quenti V."}, 1) == []
    rows = [dict(p), dict(q, prev_codes=["90000", "14600"])]    # the DB-held 90000 wins (text order), same person
    assert drop_chunked_name_code_conflicts(rows, {"90000": "Morvel, Brisa P."}, 1) == []
    print("reseed_name_code_guard self-test OK")
