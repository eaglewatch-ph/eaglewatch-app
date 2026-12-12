"""
Shift-aware column resolution for the guard-roster master sheet.

THE DEFECT
----------
From the 2026-06-03 export onward, the Glide export writes the FIVE trailing
values of each row one physical column to the LEFT of their header. The header
row is unchanged, so reading by header name silently returns the neighbour's
value:

    header "Actual Location Category"  actually holds  Date Resigned
    header "Date Resigned"             actually holds  Date Dismissed
    header "Date Dismissed"            actually holds  Date Backed Out
    header "Date Backed Out"           actually holds  AWOL Date
    header "AWOL Date"                 actually holds  ATM Number
    header "ATM Number"                is EMPTY (its data ran off the left)

Verified against the aligned 2026-05-27 sheet over 10,675 guards present in
both: Date Resigned 100.0% (4,283 rows), Date Dismissed 100.0% (2,169),
Date Backed Out 100.0% (1,380), AWOL Date 99.2% (861), ATM Number 99.5%
(9,173). Columns 0-35 are correctly aligned; the defect is confined to this
tail block.

Consequences before this module existed:
  * `resigned` guards appeared to have NO exit date at all (their value sat
    under "Actual Location Category", which nothing read) — ~4,340 episodes
    fell back to the 2026-05-27 placeholder end_date.
  * ATM numbers silently stopped updating on 2026-06-03: the reader took the
    empty "ATM Number" column, so COALESCE always kept the stale value.

WHY DETECT RATHER THAN HARDCODE
-------------------------------
If the export is ever repaired upstream, a hardcoded -1 offset would corrupt a
correct sheet just as badly. resolve_exit_block() therefore probes the sheet
and only shifts when the evidence is unambiguous, and raises when it is not.
"""
from __future__ import annotations

import datetime as dt
import re

# Logical field -> header label, in physical left-to-right order.
EXIT_BLOCK: list[tuple[str, str]] = [
    ("date_resigned", "Date Resigned"),
    ("date_dismissed", "Date Dismissed"),
    ("date_backed_out", "Date Backed Out"),
    ("awol_date", "AWOL Date"),
    ("atm_number", "ATM Number"),
]

_MONTHS = {m.lower(): i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"], start=1)}


def looks_like_date(raw) -> bool:
    if raw is None or raw == "":
        return False
    if isinstance(raw, (dt.datetime, dt.date)):
        return True
    s = str(raw).strip()
    if not s:
        return False
    try:
        dt.date.fromisoformat(s[:10])
        return True
    except ValueError:
        pass
    m = re.match(r"([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$", s)
    return bool(m and _MONTHS.get(m.group(1).lower()))


class ExitBlockLayout:
    """Physical column index per logical field, plus whether a shift was found."""

    def __init__(self, mapping: dict[str, int], shifted: bool, evidence: str):
        self.mapping = mapping
        self.shifted = shifted
        self.evidence = evidence

    def get(self, row, field):
        i = self.mapping[field]
        return row[i] if i < len(row) else None

    def __repr__(self) -> str:
        return f"<ExitBlockLayout shifted={self.shifted} {self.evidence}>"


def resolve_exit_block(header: list, sample_rows: list) -> ExitBlockLayout:
    """Work out where the exit-date block physically lives.

    `header`      - the sheet's header row (list of cell values)
    `sample_rows` - rows to probe; pass every row, or a few hundred.

    Raises SystemExit when the evidence is contradictory, rather than guessing.
    """
    idx = {str(h).strip(): i for i, h in enumerate(header) if h is not None}
    missing = [lbl for _, lbl in EXIT_BLOCK if lbl not in idx]
    if missing:
        raise SystemExit(f"roster_sheet_columns: header(s) missing from sheet: {missing}")

    atm_i = idx["ATM Number"]
    first_i = idx["Date Resigned"]
    left_i = first_i - 1
    if left_i < 0:
        raise SystemExit("roster_sheet_columns: 'Date Resigned' is the first column; "
                         "cannot probe for a left shift")

    atm_filled = left_dates = date_resigned_filled = 0
    for r in sample_rows:
        if atm_i < len(r) and r[atm_i] not in (None, ""):
            atm_filled += 1
        if left_i < len(r) and looks_like_date(r[left_i]):
            left_dates += 1
        if first_i < len(r) and r[first_i] not in (None, ""):
            date_resigned_filled += 1

    # ALIGNED: the last column carries data and nothing date-like sits to the
    # left of the block.
    if atm_filled > 0 and left_dates == 0:
        return ExitBlockLayout({f: idx[l] for f, l in EXIT_BLOCK}, False,
                               f"aligned (ATM Number filled on {atm_filled} rows)")

    # SHIFTED: the last column is entirely empty AND dates sit one to the left.
    if atm_filled == 0 and left_dates > 0:
        return ExitBlockLayout({f: idx[l] - 1 for f, l in EXIT_BLOCK}, True,
                               f"shifted -1 (ATM Number empty; {left_dates} date-like "
                               f"values under {str(header[left_i]).strip()!r})")

    raise SystemExit(
        "roster_sheet_columns: cannot determine exit-block alignment — refusing to guess.\n"
        f"  'ATM Number' non-empty on {atm_filled} rows (expect 0 if shifted, >0 if aligned)\n"
        f"  {str(header[left_i]).strip()!r} date-like on {left_dates} rows "
        f"(expect >0 if shifted, 0 if aligned)\n"
        f"  'Date Resigned' non-empty on {date_resigned_filled} rows\n"
        "  The export layout changed again; re-verify against an aligned sheet "
        "before importing.")


if __name__ == "__main__":  # self-test
    # WHY THIS EXISTS: every export since 2026-06-03 has taken the SHIFTED
    # branch, so the ALIGNED branch has never once run against a real sheet.
    # The day Glide repairs the export upstream it fires for the first time,
    # on ~11,000 live rows, in the middle of a reseed. These cases pin both
    # branches plus the refuse-to-guess paths so that day is uneventful.
    HDR = ["Guard Code", "Actual Location Category", "Date Resigned",
           "Date Dismissed", "Date Backed Out", "AWOL Date", "ATM Number"]

    # ALIGNED — the repaired sheet we hope to receive: ATM Number carries data
    # and the column left of the block holds its own (non-date) value.
    aligned_row = ["12372", "Mall of Asia", "2025-01-02", "", "", "", "9876543210"]
    aligned = resolve_exit_block(HDR, [aligned_row])
    assert not aligned.shifted, aligned.evidence
    assert aligned.get(aligned_row, "date_resigned") == "2025-01-02"
    assert aligned.get(aligned_row, "atm_number") == "9876543210"

    # SHIFTED — every export from 2026-06-03 onward: the five values sit one
    # column left of their headers, so "ATM Number" is empty and a date sits
    # under "Actual Location Category".
    shifted_row = ["12372", "2025-01-02", "", "", "", "9876543210", ""]
    shifted = resolve_exit_block(HDR, [shifted_row])
    assert shifted.shifted, shifted.evidence
    assert shifted.get(shifted_row, "date_resigned") == "2025-01-02"
    assert shifted.get(shifted_row, "atm_number") == "9876543210"

    # REFUSE TO GUESS — both signals present (a half-repaired export).
    try:
        resolve_exit_block(HDR, [["12372", "2025-01-02", "", "", "", "", "9876543210"]])
    except SystemExit as e:
        assert "refusing to guess" in str(e)
    else:
        raise AssertionError("expected SystemExit when both signals are present")

    # REFUSE TO GUESS — neither signal present (an export with no exit data at
    # all). Guessing "aligned" here would silently import nothing.
    try:
        resolve_exit_block(HDR, [["12372", "Mall of Asia", "", "", "", "", ""]])
    except SystemExit as e:
        assert "refusing to guess" in str(e)
    else:
        raise AssertionError("expected SystemExit when neither signal is present")

    # A renamed/dropped header must fail loudly, not import the neighbour.
    try:
        resolve_exit_block([h for h in HDR if h != "ATM Number"], [["12372"]])
    except SystemExit as e:
        assert "missing from sheet" in str(e)
    else:
        raise AssertionError("expected SystemExit on a missing header")

    # Date detection covers both shapes the export emits, plus real datetimes.
    assert looks_like_date("2025-01-02")
    assert looks_like_date("August 16, 2017")
    assert looks_like_date("August 16 2017")
    assert looks_like_date(dt.date(2025, 1, 2))
    assert not looks_like_date("Mall of Asia")
    assert not looks_like_date("")
    assert not looks_like_date(None)
    assert not looks_like_date("9876543210")   # an ATM number is not a date

    print("roster_sheet_columns self-test OK")
