#!/usr/bin/env python3
"""Offboard account blast-radius for the 2026-07-03 reseed.
Lists guards transitioning into a terminal status and whether they hold a
login account that trg_revoke_account_on_offboard would set inactive."""
from __future__ import annotations
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("reseed", str(ROOT / "scripts" / "reseed_employees_from_xls_2026_07_03.py"))
r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)
TERMINAL = {'resigned','dismissed','backout','awol_permanent','deceased'}

env = r.load_env(); url = env["NEXT_PUBLIC_SUPABASE_URL"]; key = env["SUPABASE_SERVICE_ROLE_KEY"]
resolver = r.DetachmentResolver(r.http_get(url, key, "detachments?select=id,name,status&limit=5000"))
rows, _, _ = r.dedupe(r.load_rows(resolver))
db_names = set()
for off in range(0, 20000, 1000):
    pg = r.http_get(url, key, f"employees?select=full_name&limit=1000&offset={off}")
    db_names |= {(e["full_name"] or "").strip().lower() for e in pg if e.get("full_name")}
    if len(pg) < 1000: break
rows = [x for x in rows if x["guard_code"] or (x["name"] and x["name"].strip().lower() in db_names)]

emps = []
for off in range(0, 20000, 1000):
    pg = r.http_get(url, key, f"employees?select=id,guard_code,full_name,status,user_id,linked_user_ids&limit=1000&offset={off}")
    emps += pg
    if len(pg) < 1000: break
by_code = {e["guard_code"]: e for e in emps if e["guard_code"]}
by_name = {}
for e in emps:
    if e["full_name"]: by_name.setdefault(e["full_name"].strip().lower(), []).append(e)

def match(row):
    c = row["guard_code"]
    if c and c in by_code: return by_code[c]
    if c and c not in by_code:
        cands = [by_code[p] for p in row["prev_codes"] if p in by_code]
        if cands: return max(cands, key=lambda e: (e["guard_code"] or ""))
    nm = (row["name"] or "").strip().lower()
    if nm and (not c or c not in by_code) and nm in by_name:
        return sorted(by_name[nm], key=lambda e: e["id"])[0]
    return None

into_term = []
for row in rows:
    e = match(row)
    if e is None: continue
    if (row["status"] in TERMINAL) and (e["status"] not in TERMINAL):
        into_term.append((e, row["status"]))

print(f"into-terminal transitions: {len(into_term)}")
with_account = [(e, ns) for (e, ns) in into_term if e.get("user_id") or (e.get("linked_user_ids") or [])]
print(f"  of which hold a login account (user_id or linked_user_ids): {len(with_account)}")
for e, ns in with_account:
    print(f"     code={e['guard_code']} {e['full_name']}  {e['status']} -> {ns}  user_id={e.get('user_id')} linked={e.get('linked_user_ids')}")
print("\nall into-terminal (code, name, from -> to):")
for e, ns in sorted(into_term, key=lambda x: x[1]):
    print(f"   {str(e['guard_code'] or '-'):>7} {str(e['full_name'] or '')[:34]:34} {str(e['status'] or '-')} -> {ns}")
