"""Curated skip-list of junk/test rows that live in the Glide export.

Some records in the source `guards-profiling` export are test/QA artifacts
(e.g. "Test Last Name, Test data") that must never be seeded into
`public.employees`. Deleting them from the DB is whack-a-mole — the reseed
re-inserts them every round because they persist in the Glide source. This
module is the durable guard: the reseed `load_rows` step drops any row that
matches, so a junk record can never re-enter even if it stays in Glide.

Fix at the source too: the owner should delete these rows from Glide. This
list is the belt-and-suspenders backstop.

CARRY-FORWARD: like `detachment_aliases.py`, the reseed parser (reseed_employees_from_xls.py)
embeds the loader, so every edit of it MUST keep `from reseed_junk_codes import
is_junk_row` + the skip branch in `load_rows()`.
"""
from __future__ import annotations

# Exact guard_codes known to be junk/test artifacts.
JUNK_CODES: set[str] = {
    "298397268",   # "Test Last Name, Test data" — QA stub; deleted 07-10 (#638), re-inserted 07-20; guarded here 07-20.
}

# Defensive name-substring match (normalised lowercase) — catches a junk row
# even if its code changes between exports.
JUNK_NAME_SUBSTRINGS: tuple[str, ...] = (
    "test last name",
    "test data",
)


def is_junk_row(code: str | None, name: str | None) -> bool:
    """True when a source row is a known junk/test artifact to skip on load."""
    if code and str(code).strip() in JUNK_CODES:
        return True
    if name:
        n = " ".join(str(name).lower().split())
        if any(sub in n for sub in JUNK_NAME_SUBSTRINGS):
            return True
    return False


if __name__ == "__main__":  # tiny self-test
    assert is_junk_row("298397268", None)
    assert is_junk_row("999", "Test Last Name, Test data")
    assert is_junk_row(None, "test data")
    assert not is_junk_row("12372", "Zutise, Ceka Alvin M.")
    assert not is_junk_row(None, "Valdor, Kemin  B.")
    print("reseed_junk_codes self-test OK")
