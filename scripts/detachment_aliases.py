"""Curated detachment-name aliases for the guard-roster reseed importer.

WHY THIS EXISTS
---------------
The reseed workbook (`guards-profiling-*.xls`, exported from Glide) names each
guard's "Current Detachment" with a slightly different spelling than the app's
`detachments.name`. The importer's `DetachmentResolver` matches strictly by
normalized name (exact, then with the trailing " (<Client>)" suffix stripped)
and refuses to guess when a name doesn't match — so these variant spellings
land in the "unmatched detachment names" report every round and the affected
guards keep their existing placement instead of being re-synced.

Investigation on 2026-07-09 (105 guards across 19 unmatched tokens) found that
**every active guard under those tokens is already correctly placed** at the
DB detachment below — the mismatch is purely cosmetic (spacing, punctuation,
"Hi-Way" vs "Highway", word order, "3" vs "Three", parentheses). This map lets
the resolver confirm those placements instead of reporting them as unresolved.

NOT EVERY ALIAS IS A CONFIRMED PLACEMENT. The four entries added 2026-11-05 (the
owner's OK, from round 21's unmatched list) were never checked against where the
guard sits today: the name looks like a spelling variant, but whether the guard
is already at the target is unproven. The same holds for "Planet Sports Mactan
Newton Cebu" (added 2026-11-13, round 22), which is expected to move its guard off
a terminated duplicate onto the open store. Their keys are listed in
`UNCONFIRMED_ALIAS_KEYS`. Because the sheet is master, such an alias can MOVE an
active guard on the next apply, and the dry run counts that only as +1 in
`detach_moved`; so the importer lists every move that resolved through one of
those keys ("Moves through unconfirmed aliases — confirm placement before apply")
in its output and its ship report. Remove a key from `UNCONFIRMED_ALIAS_KEYS`
only after checking the placement; drop the alias if it would move a guard wrongly.

Excluded on purpose (do NOT add here):
  * Augmentation / temporary-duty labels ("... Augmentation", "FGU Alabang
    National Election") — these ride only offboarded guards; there is no live
    site to confirm. Re-checked 2026-11-13 (round 22): UP-Technohub, Megaworld
    Uptown 4, Vertex One and Gateway 2 Augmentation plus FGU Alabang National
    Election = 33 guards, every one resigned or dismissed.
  * "Accenture Cybergate Three" — its DB twin "Accenture Cybergate 3" is
    `terminated`; alias it only if that contract reopens. (Round 22: 4 guards,
    all resigned.)
  * "Planet Sports Vermosa Imus cavite" — its one guard sits at the co-located
    "Foot Locker Vermosa Imus Cavite"; needs a human call on whether it is a
    distinct store before aliasing.

HOW IT INTEGRATES
-----------------
`DetachmentResolver.resolve()` computes `sp = _strip_last_paren(raw)` (client
suffix removed, normalized) and `n = _norm(raw)` (full token, normalized).
It calls `redirect_target(sp, n)` FIRST (retired duplicates — see below, those
keys still match a real row so they have to win over the name lookups), then
tries exact and strip, and only after both fail calls `alias_target(sp, n)`.
A non-None canonical name is looked up in `by_norm` exactly like any other name.
Keys in both maps are stored in the SAME normalized form (`_strip_last_paren`
output), so a token resolves regardless of its trailing client suffix.

The reseed parser must keep the one-line import + the alias branch
in `resolve()` (see `reseed_employees_from_xls.py`). Run this file directly to
verify every alias still points at exactly one ACTIVE detachment (needs the DB):

    /opt/homebrew/bin/python3.11 scripts/detachment_aliases.py

or run only the offline checks (key-set consistency + the unconfirmed-move listing):

    /usr/bin/python3 scripts/detachment_aliases.py --offline
"""

from __future__ import annotations

import re


def _norm(s) -> str:
    return re.sub(r"\s+", " ", str(s).lower().strip())


def _strip_last_paren(s) -> str:
    return _norm(re.sub(r"\s*\([^()]*\)\s*$", "", str(s)))


# key   = _strip_last_paren(<sheet "Current Detachment" token>)  (client suffix removed, normalized)
# value = canonical `detachments.name` the alias resolves to — the guards are placed under it
#         for every key NOT in UNCONFIRMED_ALIAS_KEYS (confirmed 2026-07-09); for the
#         unconfirmed keys that is the expected placement, not a checked one
# comment = original sheet token · active guards confirmed at the target on 2026-07-09
DETACHMENT_ALIASES: dict[str, str] = {
    "foot locker glorietta":              "Foot Locker Glorietta Makati",       # Foot Locker Glorietta (Planet Sports Inc.) · 3
    "mcdo friendship highway":            "McDo Friendship Hi-Way",             # Mcdo Friendship Highway (Mcdonald's) · 2
    "mcdo mulawin sjdm":                  "McDo SJDM Mulawin",                  # Mcdo Mulawin SJDM (Mcdonald's) · 4 (word order)
    "megaworld uptown 4 (cebu)":          "Megaworld Uptown 4 Cebu",            # Megaworld Uptown 4 (Cebu) (...) · 2 (parens)
    "foot locker robinsons place manila": "Footlocker Robinsons Place Manila",  # Foot Locker Robinsons Place Manila (...) · 3 (spacing)
    "mcdo north grove":                   "McDo Northgrove",                    # Mcdo North Grove (Mcdonald's) · North Grove->Northgrove
    "planet sports veranza gen. san.":    "Planet Sports Veranza Gen San",      # Planet Sports Veranza Gen. San. (...) · 1 (periods)
    "mcdo roving atherton / regalado":    "McDo Roving - Atherton / Regalado",  # McDo Roving Atherton / Regalado (...) · dash
    "mcdo meycauayan":                    "McDo Meycuayan",                     # Mcdo Meycauayan (Mcdonald's) · 2 (spelling)
    "planet sports naga city":            "Planet Sports Naga",                 # Planet Sports Naga City (...) · Naga City->Naga
    "mcdo bamban tarlac":                 "Mcdo Bamban",                        # Mcdo Bamban Tarlac (...) · +Tarlac
    "mcdo porac pampanga":                "Mcdo Porac",                         # Mcdo Porac Pampanga (Mcdonald's) · +Pampanga
    # Added 2026-11-05 on the owner's OK, from round 21's unmatched list · 1 active guard each.
    # Placement NOT confirmed against the target (see UNCONFIRMED_ALIAS_KEYS): the dry run
    # lists every guard these would move.
    "planet sports mactan outlet cebu":   "Planet Sports Mactan Outlet",        # Planet Sports Mactan Outlet Cebu (Planet Sports Inc.) · +Cebu
    "planet sports pavia iloilo":         "Planet Sports Robinsons Pavia Iloilo",  # Planet Sports Pavia Iloilo (Planet Sports Inc.) · +Robinsons
    "mcdo roving (ncr) - lagro, belfast": "McDo Roving - Lagro / Belast",       # Mcdo Roving (NCR) - Lagro, Belfast (Mcdonald's) · the app spells it Belast
    "mcdo roving (ncr) - regalado, atherton": "McDo Roving - Atherton / Regalado",  # Mcdo Roving (NCR) - Regalado, Atherton (Mcdonald's) · word order
    # Added 2026-11-13 on the owner's OK, from round 22's unmatched list.
    # Glide spells the store "Newton"; the app's OPEN store is "Newtown Cebu" (single_post). Its one
    # active guard sits today on the TERMINATED duplicate "Planet Sports Mactan Newton", so this alias
    # MOVES that guard onto the open store: unconfirmed until the placement is checked at the next dry run.
    "planet sports mactan newton cebu":   "Planet Sports Mactan Newtown Cebu",  # Planet Sports Mactan Newton Cebu (Planet Sports Inc.) · Newton->Newtown
    # Spelling only (an extra "(Planet Sports)" before the client suffix); it carries only an
    # offboarded guard, so no active guard can move: confirmed.
    "hollister - mall of asia (planet sports)": "Hollister - Mall of Asia",     # Hollister - Mall of Asia (Planet Sports) (Planet Sports Inc.) · 0 active
    # Added 2026-12-28 on the owner's OK, from round 27's unmatched list · 1 active guard each. Confirmed:
    # each target is the store that guard sounded off at on the export day.
    "abercrombie & fitch - mall of asia (planet sports)": "Abercrombie & Fitch - Mall of Asia",  # same extra "(Planet Sports)" as Hollister
    "planet sports nlex total gas station": "Planet Sports NLEX",                # +Total Gas Station
    "skechers robinsons place abucay tacloban": "Skechers North Abucay Tacloban",  # the duplicate merged away 2026-12-15 (#238), so no row is left to match
}


# Keys of DETACHMENT_ALIASES whose placement has NOT been confirmed (added 2026-11-05 on
# the owner's OK, 1 active guard each). A move that resolves through one of these is
# listed by `unconfirmed_alias_moves` so it cannot hide inside the `detach_moved` count.
UNCONFIRMED_ALIAS_KEYS: frozenset[str] = frozenset({
    "planet sports mactan outlet cebu",
    "planet sports pavia iloilo",
    "mcdo roving (ncr) - lagro, belfast",
    "mcdo roving (ncr) - regalado, atherton",
    # Added 2026-11-13 (round 22): moves its one active guard off a terminated duplicate.
    "planet sports mactan newton cebu",
})


# --------------------------------------------------------------------------
# Retired duplicates — a sheet token that still names a detachment the app has
# RETIRED as a duplicate of another site. Unlike DETACHMENT_ALIASES these keys
# DO still match a row in `detachments` (terminating a site does not delete it,
# and the resolver loads every detachment regardless of status), so the exact /
# strip match would happily re-pin the guard to the dead record every round.
# That is why `resolve()` consults this map FIRST, before its own name lookups.
#
# Only add a pair here once the duplicate has been confirmed by the SA/owner AND
# the losing detachment has been set `terminated` — the self-test enforces both.
# --------------------------------------------------------------------------
# key   = _strip_last_paren(<sheet "Current Detachment" token>)  (client suffix removed, normalized)
# value = canonical `detachments.name` the post actually is
RETIRED_DETACHMENT_REDIRECTS: dict[str, str] = {
    # "SLT - TRT (SLT Gasmart Corporation)" and "SLT1 (SLT Gasmart Corporation)"
    # are the SAME Shell station on SLEX in Putatan — byte-identical address, and
    # guard [code removed] [name removed] sounded off 50-70 m from SLT1's pin under both names.
    # SA confirmed "one station" 2026-09-02; SLT - TRT terminated the same day
    # and its 1 active guard + 3 sound-offs + 2 DTR cells repointed to SLT1.
    # Without this redirect the weekly reseed re-pins him every round, because
    # the sheet still says SLT - TRT until HR fixes it in Glide.
    "slt - trt": "SLT1",
    # "Planet Sports Mactan Newton" (terminated) IS "Planet Sports Mactan Newtown Cebu":
    # same store, spelled "Newton" in Glide; owner confirmed and approved this redirect
    # 2026-11-13 (round 22), added in round 23.
    "planet sports mactan newton": "Planet Sports Mactan Newtown Cebu",
    # "Planet Sports Tacloban" (terminated) IS "Robinsons Place Planet Sports Tacloban": owner confirmed
    # 2026-12-28 (round 27). Without this redirect the sheet moves its guard back to the closed record.
    "planet sports tacloban": "Robinsons Place Planet Sports Tacloban",
    # "Mcdo Blas Ople Malolos" (terminated) IS "McDo Blas Oples": same store entered twice, owner
    # confirmed 2026-12-29. Without this redirect the sheet keeps its guard on the closed record.
    "mcdo blas ople malolos": "McDo Blas Oples",
}


def redirect_target(stripped_norm: str, full_norm: str | None = None) -> str | None:
    """Return the surviving detachment name for a RETIRED duplicate token, or None.

    Same lookup shape as `alias_target`, but consulted BEFORE the resolver's own
    exact/strip matching — see `RETIRED_DETACHMENT_REDIRECTS`.
    """
    hit = RETIRED_DETACHMENT_REDIRECTS.get(stripped_norm)
    if hit is None and full_norm is not None:
        hit = RETIRED_DETACHMENT_REDIRECTS.get(full_norm)
    return hit


def alias_key(stripped_norm: str, full_norm: str | None = None) -> str | None:
    """Return the DETACHMENT_ALIASES key a normalized token matches, or None.

    Same lookup order as `alias_target` (stripped first, then full); the resolver
    records it so a move can be traced to the alias that caused it.
    """
    if stripped_norm in DETACHMENT_ALIASES:
        return stripped_norm
    if full_norm is not None and full_norm in DETACHMENT_ALIASES:
        return full_norm
    return None


def alias_target(stripped_norm: str, full_norm: str | None = None) -> str | None:
    """Return the canonical detachment name for a normalized token, or None.

    `stripped_norm` is `_strip_last_paren(raw)`; `full_norm` (optional) is
    `_norm(raw)` — checked as a fallback so a token that carries no trailing
    client suffix still resolves.
    """
    hit = DETACHMENT_ALIASES.get(stripped_norm)
    if hit is None and full_norm is not None:
        hit = DETACHMENT_ALIASES.get(full_norm)
    return hit


# A guard on one of these statuses has no live placement: the RPC clears the detachment
# on the way out, so an alias "move" for them changes nothing a human must confirm.
OUT_STATUSES = frozenset({"dismissed", "backout", "resigned", "awol_permanent", "deceased"})


def match_employee(row: dict, employees_by_code: dict, employees_by_name: dict) -> dict | None:
    """The employee the RPC would match a sheet row to, or None (the row is an insert).

    Same cascade as `reseed_roster` (supabase/migrations/20261108120100_reseed_stamps_after_lock.sql,
    the three UPDATE _roster_in steps) and invariant #16:
      1. guard_code = employees.guard_code                      ('direct')
      2. only if no employee holds the row's code: employees.guard_code IN the row's
         prev_codes, the HIGHEST guard_code winning              ('prev_code')
      3. only if still unmatched and no employee holds the row's code:
         lower(trim(full_name)), the OLDEST created_at winning   ('name')
    `employees_by_name` must already hold the oldest-created_at employee per name
    (`fetch_employee_index(..., rpc_order=True)` does that). Pure function: no I/O.
    """
    code = str(row.get("guard_code") or "").strip()
    if code:
        emp = employees_by_code.get(code)
        if emp:
            return emp
        prevs = [str(p).strip() for p in (row.get("prev_codes") or []) if str(p).strip()]
        held = [p for p in prevs if p in employees_by_code]
        if held:
            return employees_by_code[max(held)]
    name = (row.get("name") or "").strip().lower()
    return employees_by_name.get(name) if name else None


def unconfirmed_alias_moves(rows, employees_by_code: dict, employees_by_name: dict,
                            detachment_names: dict, unconfirmed_keys=None) -> list[dict]:
    """Active guards whose detachment would CHANGE (or be set) through an UNCONFIRMED alias.

    `rows` are the importer's parsed sheet rows AFTER every suppression that edits the payload
    (`suppress_app_reassigned_detachments`: a suppressed row has detachment_id None and is
    skipped; `suppress_stale_exit_dates`: it clears a stale terminal status, so the guard
    stays active and IS moved). A row qualifies when it carries `_alias_key` in
    `unconfirmed_keys` (default UNCONFIRMED_ALIAS_KEYS; set by `DetachmentResolver.resolve`),
    the resolved detachment differs from the employee's current one, and the guard is active
    (row status, else the DB status, is not in OUT_STATUSES). The employee is found by
    `match_employee` (the RPC's cascade). A row with no match is an insert: the RPC places
    the new guard at the target, so it is listed too (kind "new guard").

    `detachment_names` maps detachment id -> name. Returns one dict per guard:
    guard_code, name, status, alias_key, kind ("moved" | "newly set" | "new guard"),
    from_detachment, to_detachment. Pure function: no I/O.
    """
    keys = UNCONFIRMED_ALIAS_KEYS if unconfirmed_keys is None else frozenset(unconfirmed_keys)
    out: list[dict] = []
    for row in rows:
        akey = row.get("_alias_key")
        det_id = row.get("detachment_id")
        if akey not in keys or not det_id:
            continue
        code = str(row.get("guard_code") or "").strip()
        emp = match_employee(row, employees_by_code, employees_by_name)
        current = emp.get("detachment_id") if emp else None
        if current and str(current) == str(det_id):
            continue  # sheet agrees with the DB — the alias only confirms
        status = row.get("status") or (emp.get("status") if emp else None)
        if status in OUT_STATUSES:
            continue
        out.append({
            "guard_code": code or "—",
            "name": row.get("name"),
            "status": status,
            "alias_key": akey,
            "kind": "new guard" if not emp else ("moved" if current else "newly set"),
            "from_detachment": detachment_names.get(str(current), "?") if current else "(none)",
            "to_detachment": detachment_names.get(str(det_id), "?"),
        })
    return out


# --------------------------------------------------------------------------
# Self-test: verify every alias points at exactly one ACTIVE detachment.
# Run directly; exits non-zero on any drift so it can gate a reseed round.
# --------------------------------------------------------------------------

_ACTIVE_STATUSES = {"operational", "single_post"}


def _load_env(env_file) -> dict[str, str]:
    env: dict[str, str] = {}
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"')
    return env


def _check_unconfirmed_keys() -> int:
    """Offline: every UNCONFIRMED_ALIAS_KEYS entry must be a real alias key."""
    stale = sorted(k for k in UNCONFIRMED_ALIAS_KEYS if k not in DETACHMENT_ALIASES)
    for k in stale:
        print(f"  ✗ UNCONFIRMED_ALIAS_KEYS has {k!r}, which is not in DETACHMENT_ALIASES")
    return len(stale)


def _offline_self_test() -> int:
    """No DB: key-set consistency + the unconfirmed-move listing's rules.

    Fixtures use their own key set (passed as `unconfirmed_keys`), so confirming a real key
    in UNCONFIRMED_ALIAS_KEYS never breaks this test.
    """
    fails = _check_unconfirmed_keys()

    def check(label: str, cond: bool) -> None:
        nonlocal fails
        if not cond:
            fails += 1
            print(f"  ✗ {label}")

    uk = "test unconfirmed alias"
    ck = "test confirmed alias"  # an alias outside the unconfirmed set
    keys = {uk}
    check("alias_key finds a key by the stripped token",
          alias_key("mcdo friendship highway", "x") == "mcdo friendship highway")
    check("alias_key falls back to the full token",
          alias_key("nope", "mcdo friendship highway") == "mcdo friendship highway")
    check("alias_key is None for a non-alias", alias_key("nope", "nope too") is None)

    names = {"d-old": "Old Site", "d-new": "New Site"}

    def emp(eid, det="d-old", status="on_duty"):
        return {"id": eid, "detachment_id": det, "status": status}

    by_code = {"1001": emp("e1"), "1002": emp("e2", "d-new"), "1003": emp("e3", None),
               "1004": emp("e4", status="resigned"),
               "2001": emp("e6"), "2005": emp("e7"), "3001": emp("e8", "d-new")}
    by_name = {"zz test": emp("e5")}

    def row(code, key, name="Zz Test", status="on_duty", det="d-new", prev=None):
        return {"guard_code": code, "name": name, "status": status,
                "detachment_id": det, "_alias_key": key, "prev_codes": prev or []}

    def run(rows, bc=by_code, bn=by_name):
        return unconfirmed_alias_moves(rows, bc, bn, names, unconfirmed_keys=keys)

    rows = [
        row("1001", uk),                      # moved through an unconfirmed alias -> listed
        row("1002", uk),                      # already at target -> not listed
        row("1003", uk),                      # newly set -> listed
        row("1004", uk, status="resigned"),   # offboarded -> not listed
        row("1001", ck),                      # confirmed alias -> not listed
        row("1001", None),                    # no alias -> not listed
        row("1001", uk, det=None),            # suppressed (detachment_id None) -> not listed
        row(None, uk),                        # codeless, matches by name -> listed
    ]
    got = run(rows)
    check("listing has exactly the 3 qualifying guards", len(got) == 3)
    check("moved guard names both detachments",
          got and got[0]["kind"] == "moved" and got[0]["from_detachment"] == "Old Site"
          and got[0]["to_detachment"] == "New Site" and got[0]["guard_code"] == "1001")
    check("newly-set guard is labelled", len(got) > 1 and got[1]["kind"] == "newly set"
          and got[1]["from_detachment"] == "(none)")
    check("codeless guard is matched by name", len(got) > 2 and got[2]["guard_code"] == "—"
          and got[2]["kind"] == "moved")
    check("a key outside the passed set is never listed",
          run([row("1001", "mcdo friendship highway")]) == [])
    check("default key set is the live UNCONFIRMED_ALIAS_KEYS",
          unconfirmed_alias_moves([row("1001", uk)], by_code, by_name, names) == [])

    # R2-B1: the caller lists AFTER suppress_stale_exit_dates, which clears a stale terminal
    # status to None; the DB status is then active, so the guard is listed. Before it, he is skipped.
    check("stale-exit status suppressed (None) -> listed from the DB status",
          len(run([row("1001", uk, status=None)])) == 1)
    check("sheet status still resigned -> not listed", run([row("1001", uk, status="resigned")]) == [])
    check("status None on a DB-offboarded guard -> not listed", run([row("1004", uk, status=None)]) == [])

    # R2-B2: the RPC's cascade — code, then previous_guard_codes (highest code wins), then name (oldest).
    got = run([row("9000", uk, name="Changed Name", prev=["2001"])])
    check("a prev_codes match is found when code and name both differ",
          len(got) == 1 and got[0]["kind"] == "moved" and got[0]["from_detachment"] == "Old Site")
    bc = dict(by_code, **{"2001": emp("e6", "d-new"), "2005": emp("e7", "d-old")})
    got = run([row("9000", uk, name="Changed Name", prev=["2001", "2005"])], bc)
    check("prev_codes: the HIGHEST matching code wins (2005, at Old Site, not 2001 at the target)",
          len(got) == 1 and got[0]["from_detachment"] == "Old Site")
    got = run([row("1001", uk, name="Changed Name", prev=["3001"])])
    check("an existing guard_code match beats prev_codes", len(got) == 1 and got[0]["from_detachment"] == "Old Site")
    got = run([row("9000", uk, name="Zz Test", prev=["0000"])])
    check("no prev_codes hit falls through to the name match",
          len(got) == 1 and got[0]["kind"] == "moved")
    # name step: oldest created_at wins — fetch_employee_index(rpc_order=True) hands that one over
    # as by_name's value; the helper must use it as given, not look further.
    older, newer = emp("e9", "d-new"), emp("e10", "d-old")
    check("duplicate name: the oldest employee's placement decides (already at target -> not listed)",
          run([row(None, uk, name="Dup Name")], by_code, {"dup name": older}) == []
          and len(run([row(None, uk, name="Dup Name")], by_code, {"dup name": newer})) == 1)

    # R2-F3: no employee match -> an insert, which the RPC places at the target.
    got = run([row("9999", uk, name="Nobody Here")])
    check("insert through an unconfirmed alias is listed as a new guard from (none)",
          len(got) == 1 and got[0]["kind"] == "new guard" and got[0]["from_detachment"] == "(none)"
          and got[0]["to_detachment"] == "New Site" and got[0]["guard_code"] == "9999")
    check("an insert with an offboarded sheet status is not listed",
          run([row("9999", uk, name="Nobody Here", status="resigned")]) == [])
    print(f"offline self-test: {fails} failure(s).")
    return 1 if fails else 0


def _self_test() -> int:
    import json
    import sys
    import urllib.request
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    env = _load_env(root / ".env.local")
    url = env.get("NEXT_PUBLIC_SUPABASE_URL", "")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        print("FATAL: missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env.local",
              file=sys.stderr)
        return 2

    req = urllib.request.Request(
        f"{url}/rest/v1/detachments?select=name,status&limit=5000",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
    )
    dets = json.load(urllib.request.urlopen(req))
    by_norm: dict[str, list[dict]] = {}
    for d in dets:
        by_norm.setdefault(_norm(d["name"]), []).append(d)

    problems = _check_unconfirmed_keys()
    for src_key, canon in RETIRED_DETACHMENT_REDIRECTS.items():
        hits = by_norm.get(_norm(canon), [])
        if len(hits) != 1:
            problems += 1
            print(f"  ✗ redirect {src_key!r} -> {canon!r}: expected 1 detachment, found {len(hits)}")
            continue
        st = hits[0]["status"]
        if st not in _ACTIVE_STATUSES:
            problems += 1
            print(f"  ✗ redirect {src_key!r} -> {canon!r}: target is {st!r}, not active")
            continue
        # The losing side must be retired. If it is still live, this redirect
        # would silently divert a real site's guards to another site.
        losers = by_norm.get(src_key, [])
        live_losers = [d for d in losers if d["status"] in _ACTIVE_STATUSES]
        if live_losers:
            problems += 1
            print(f"  ✗ redirect {src_key!r}: source detachment is still "
                  f"{live_losers[0]['status']!r} — retire it or drop the redirect")
            continue
        print(f"  ✓ redirect {src_key!r} -> {canon!r} [{st}] "
              f"(source: {losers[0]['status'] if losers else 'absent'})")

    for src_key, canon in DETACHMENT_ALIASES.items():
        hits = by_norm.get(_norm(canon), [])
        if len(hits) != 1:
            problems += 1
            print(f"  ✗ {src_key!r} -> {canon!r}: expected 1 detachment, found {len(hits)}")
            continue
        st = hits[0]["status"]
        if st not in _ACTIVE_STATUSES:
            problems += 1
            print(f"  ✗ {src_key!r} -> {canon!r}: detachment is {st!r}, not active")
            continue
        # a redundant alias (the source key already resolves on its own) is a soft warning
        if src_key in by_norm and len(by_norm[src_key]) == 1:
            print(f"  ! {src_key!r}: now resolves on its own — alias is redundant, consider removing")
        print(f"  ✓ {src_key!r} -> {canon!r} [{st}]")

    print(f"\n{len(RETIRED_DETACHMENT_REDIRECTS)} redirect(s) + {len(DETACHMENT_ALIASES)} aliases "
          f"checked ({len(UNCONFIRMED_ALIAS_KEYS)} unconfirmed), {problems} problem(s).")
    return 1 if problems else 0


if __name__ == "__main__":
    import sys
    sys.exit(_offline_self_test() if "--offline" in sys.argv[1:] else _self_test())
