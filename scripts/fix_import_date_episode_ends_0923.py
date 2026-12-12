#!/usr/bin/env python3
"""Export the 2026-09-18 Glide sheet's exit dates as JSON for
fix_import_date_episode_ends_0923.mjs, through the reseed's OWN parser
(load_rows) so the column mapping — including the shifted exit block — is
exactly the one the reseed uses.

    /usr/bin/python3 scripts/fix_import_date_episode_ends_0923.py --sheet PATH > /tmp/sheet-exits.json

--sheet PATH (or $RESEED_SHEET) is the fresh Glide export (recomputed .xlsx), kept outside the repo.

Output: {"by_code": {code: [row, …]}, "by_name": {lower-cased name: [row, …]}, "by_name_any": {…}},
row = {"status": …, "exits": {"resigned": "YYYY-MM-DD" | null, "dismissed": …,
"backout": …, "awol_permanent": …}}. by_name holds CODELESS rows only;
by_name_any holds every row — a guard codeless in the app can sit in the
sheet under a code the sheet gives to two people ([code removed] [name removed]/[name removed]).
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location(
    "reseed0918", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_09_18.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

import argparse  # noqa: E402
from reseed_sheet_args import add_sheet_args, require_sheet  # noqa: E402

_ap = argparse.ArgumentParser(description="Export the sheet's exit dates as JSON on stdout.")
add_sheet_args(_ap, report=False)
r.XLSX_PATH = require_sheet(_ap.parse_args().sheet)

# Episode exit_reason -> the sheet column that dates it.
EXIT_FIELD = {
    "resigned": "date_resigned",
    "dismissed": "date_dismissed",
    "backout": "date_backed_out",
    "awol_permanent": "awol_date",
}

with contextlib.redirect_stdout(io.StringIO()):  # load_rows prints progress
    rows = r.load_rows(r.DetachmentResolver([]))

out: dict[str, dict[str, list]] = {"by_code": {}, "by_name": {}, "by_name_any": {}}
for x in rows:
    row = {
        "status": x.get("status"),
        "exits": {k: (x.get(f).isoformat() if x.get(f) else None) for k, f in EXIT_FIELD.items()},
    }
    out["by_name_any"].setdefault(" ".join(x["name"].lower().split()), []).append(row)
    if x.get("guard_code"):
        out["by_code"].setdefault(x["guard_code"], []).append(row)
    else:
        out["by_name"].setdefault(" ".join(x["name"].lower().split()), []).append(row)

json.dump(out, sys.stdout)
