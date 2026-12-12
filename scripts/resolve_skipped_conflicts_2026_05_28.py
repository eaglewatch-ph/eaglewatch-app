#!/usr/bin/env python3
# RETIRED - DO NOT RE-RUN. The names in this file (TYPO_PAIRS below) are synthetic placeholders
# that replaced real people's names on 2026-10-12, so the lookups would match nothing. The file is
# kept only as a record of its 2026-05-28 production run, and it refuses to run (see _retired()).
"""
Follow-up to the May 28 roster reseed: process the 45 rows that the main
import skipped (same guard_code under 2+ different names in xls).

Strategy: send those rows back through the existing
public._reseed_employees_run RPC, but with guard_code stripped to NULL,
so the cascade falls through to the name-match step (step 3) and updates
the existing DB rows that share each name.

Typo-pair person_group_id linking (3 known pairs) is applied at the end
via a direct SQL update through PostgREST.
"""
from __future__ import annotations
import datetime as dt
import json
import sys
import urllib.request
import urllib.error
from collections import defaultdict
from pathlib import Path

RETIRED_MSG = (
    "RETIRED: the names in this file are synthetic placeholders that replaced real people's names on "
    "2026-10-12; this script is kept only as a record of its 2026-05-28 production run and must not be re-run."
)


def _retired() -> None:
    print(RETIRED_MSG, file=sys.stderr)
    raise SystemExit(2)


# Refuse BEFORE the reseed module below is loaded (loading it reads the sheet/env).
if __name__ == "__main__":
    _retired()

# Reuse the parsing helpers + env loader from the main script
sys.path.insert(0, str(Path(__file__).resolve().parent))
import importlib.util
spec = importlib.util.spec_from_file_location(
    "reseed_main",
    Path(__file__).resolve().parent / "reseed_employees_from_xls_2026_05_28.py",
)
main_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_mod)


# --- typo pairs: (loser_name_lower, winner_name_lower) ---
TYPO_PAIRS = [
    ("nokase, sele",              "cedika, sele"),
    ("guzudi  iii, pupuba o.", "zudino, pupuba"),
    ("bavoba, yacezu jose",         "bazu, tizuya jose p."),
]


def main() -> int:
    _retired()  # also refuse when main() is called from another module
    env = main_mod.load_env()
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("Missing supabase env in .env.local", file=sys.stderr)
        return 1

    print("Loading xls ...")
    rows = main_mod.load_rows()

    # Re-find the same-code-different-name groups (mirrors dedupe() logic)
    by_code: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        if r["guard_code"]:
            by_code[r["guard_code"]].append(r)

    skip_codes: set[str] = set()
    skipped: list[dict] = []
    for code, group in by_code.items():
        distinct_names = {(r["name"] or "").lower() for r in group}
        if len(distinct_names) > 1:
            skip_codes.add(code)
            skipped.extend(group)

    print(f"Identified {len(skip_codes)} conflict codes / {len(skipped)} rows")

    # Strip the code so the RPC falls through to name-match
    payload = []
    for r in skipped:
        rj = main_mod._row_to_json(r)
        rj["guard_code"] = ""           # NULL out the code -> forces name match
        rj["prev_codes"] = []
        payload.append(rj)

    print(f"Calling RPC with {len(payload)} code-stripped rows ...")
    result = main_mod.call_rpc(url, key, payload)
    match = result.get("match", {})
    print(f"  direct:    {match.get('direct')}")
    print(f"  prev_code: {match.get('prev_code')}")
    print(f"  name:      {match.get('name')}")
    print(f"  inserted:  {match.get('inserted')}")

    # --- link the 3 typo-pairs via person_group_id ---
    print("\nLinking typo-pairs via person_group_id ...")
    for loser_name, winner_name in TYPO_PAIRS:
        sql = (
            "UPDATE public.employees AS loser SET person_group_id = winner.person_group_id "
            "FROM public.employees AS winner "
            "WHERE lower(trim(loser.full_name)) = $loser$ "
            "AND lower(trim(winner.full_name)) = $winner$ "
            "AND winner.guard_code IS NOT NULL "
            "AND winner.person_group_id IS NOT NULL "
            "RETURNING loser.id"
        )
        # PostgREST has no direct "exec sql" -- use rpc.exec via a one-off function
        # call instead.  Easier: post the literal lower-cased names + use rpc.
        post_pair(url, key, loser_name, winner_name)

    print("\nDone.")
    return 0


def post_pair(url: str, key: str, loser_name: str, winner_name: str) -> None:
    """Call rpc.link_typo_pair, returning the count of rows updated."""
    body = json.dumps({"loser_name": loser_name, "winner_name": winner_name}).encode()
    req = urllib.request.Request(
        f"{url}/rest/v1/rpc/_link_typo_pair",
        data=body, method="POST",
        headers={
            "Content-Type": "application/json",
            "apikey": key,
            "Authorization": f"Bearer {key}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            print(f"  {loser_name!r} <- {winner_name!r}: {data}")
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        print(f"  ERR {loser_name!r}: HTTP {e.code} {err}")


if __name__ == "__main__":
    sys.exit(main())
