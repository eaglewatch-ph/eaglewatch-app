#!/usr/bin/env python3
"""Read-only diagnostic for the 2026-07-03 reseed dry-run.

Replicates the RPC's match cascade + the terminal detachment carve-out
client-side so we can report the TRUE apply effects (the RPC's `changes`
counters are naive: detach_newly_set ignores the terminal carve-out, so it
over-counts terminated guards whose last detachment is never re-pinned).
"""
from __future__ import annotations
import importlib.util, json, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("reseed", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_07_03.py"))
r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)

TERMINAL = {'resigned','dismissed','backout','awol_permanent','deceased'}

env = r.load_env()
url = env["NEXT_PUBLIC_SUPABASE_URL"]; key = env["SUPABASE_SERVICE_ROLE_KEY"]

dets = r.http_get(url, key, "detachments?select=id,name,status&limit=5000")
resolver = r.DetachmentResolver(dets)
rows, _, _ = r.dedupe(r.load_rows(resolver))
# codeless safety guard (same as runner)
db_names = set()
for off in range(0, 20000, 1000):
    pg = r.http_get(url, key, f"employees?select=full_name&limit=1000&offset={off}")
    db_names |= {(e["full_name"] or "").strip().lower() for e in pg if e.get("full_name")}
    if len(pg) < 1000: break
rows = [x for x in rows if x["guard_code"] or (x["name"] and x["name"].strip().lower() in db_names)]

# fetch all employees
emps = []
for off in range(0, 20000, 1000):
    pg = r.http_get(url, key, f"employees?select=id,guard_code,full_name,status,detachment_id,net_worth,created_at&limit=1000&offset={off}")
    emps += pg
    if len(pg) < 1000: break
by_code = {e["guard_code"]: e for e in emps if e["guard_code"]}
by_name = {}
for e in emps:
    if e["full_name"]:
        by_name.setdefault(e["full_name"].strip().lower(), []).append(e)

def match(row):
    c = row["guard_code"]
    if c and c in by_code: return by_code[c], 'direct'
    if c and c not in by_code:
        cands = [by_code[p] for p in row["prev_codes"] if p in by_code]
        if cands:
            return max(cands, key=lambda e: (e["guard_code"] or "")), 'prev_code'
    nm = (row["name"] or "").strip().lower()
    if nm and (not c or c not in by_code) and nm in by_name:
        return sorted(by_name[nm], key=lambda e: e["created_at"])[0], 'name'
    return None, None

det_newly, det_moved, det_phantom_terminal = 0, 0, 0
nw_change, nw_zero_pos, inserts = 0, [], []
nw_zero_samples = []
for row in rows:
    e, via = match(row)
    if e is None:
        inserts.append(row); continue
    res_status = row["status"] or e["status"]
    # detachment carve-out
    if res_status in TERMINAL:
        res_det = e["detachment_id"]
        if row["detachment_id"] and e["detachment_id"] is None:
            det_phantom_terminal += 1
    else:
        res_det = row["detachment_id"] if row["detachment_id"] else e["detachment_id"]
    if res_det != e["detachment_id"]:
        if e["detachment_id"] is None: det_newly += 1
        else: det_moved += 1
    # net_worth
    iw = row["net_worth"]
    ew = e["net_worth"]
    if iw is not None and (ew is None or float(iw) != float(ew)):
        nw_change += 1
        if float(iw) == 0 and ew is not None and float(ew) > 0:
            nw_zero_pos.append((e["guard_code"], e["full_name"], ew))

print("=== TRUE detachment effect (carve-out applied) ===")
print(f"  newly set (active guard, was null): {det_newly}")
print(f"  moved (active guard, different):    {det_moved}")
print(f"  PHANTOM (terminal guard, sheet has det but apply keeps NULL): {det_phantom_terminal}")
print(f"  => real detachment writes: {det_newly + det_moved}")
print(f"\n=== net_worth ===")
print(f"  total changes: {nw_change}")
print(f"  would ZERO a positive value: {len(nw_zero_pos)}")
for gc, nm, old in sorted(nw_zero_pos, key=lambda x: -float(x[2]))[:15]:
    print(f"     code={gc} {nm}  {old} -> 0")
print(f"\n=== inserts (no match) = {len(inserts)} ===")
coded = [x for x in inserts if x["guard_code"]]
codeless = [x for x in inserts if not x["guard_code"]]
print(f"  with code: {len(coded)}  | codeless(name-only): {len(codeless)}")
codes = sorted([int(x['guard_code']) for x in coded if x['guard_code'].isdigit()])
print(f"  code range: {codes[0] if codes else '-'} .. {codes[-1] if codes else '-'}")
print("  sample inserts:")
for x in inserts[:60]:
    print(f"     code={x['guard_code']!r} status={x['status']!r} name={x['name']!r} det={'Y' if x['detachment_id'] else '-'}")
