// scripts/lib/admin-tier-contract.mjs
//
// The admin-tier helper contract as data. The 20261012200000 migration postcondition checks the same
// facts in SQL; scripts/__tests__/admin-tier-contract.test.ts keeps the two in lockstep. The catalog
// audit (scripts/audit-rls-admin-tier.mjs) applies it after the full replay and weekly on prod, so a
// LATER migration that makes a helper IMMUTABLE, changes its owner or re-grants it to anon fails CI
// even though no policy text changed.
import { createHash } from 'node:crypto'

// bodyMd5 pins the REVIEWED body (fingerprint of the text between $fn$ … $fn$ in 20261012200000: whitespace
// runs collapsed, then trimmed). Metadata and grants alone cannot catch a body swapped for "SELECT true" or a
// caller lookup replaced by a fixed actor; the fingerprint does, on prod too. Changing a body on purpose
// means a new migration plus new fingerprints here; scripts/__tests__/admin-tier-contract.test.ts keeps
// the migration, its postcondition and this list in lockstep.
// bodyMd5 is the CURRENT reviewed body. A helper changed by a later migration also carries initialBodyMd5, the
// fingerprint of its body in 20261012200000 (frozen: that file and its postcondition keep the original text).
// 20261128090000 (inactive-admin sweep, #2069) added the status = 'active' requirement to is_admin_tier() and
// is_admin_or_supervisor(); is_admin() calls is_admin_tier(), so its body did not change.
export const ADMIN_TIER_HELPERS = [
  { signature: 'public.has_admin_tier_role(text[])', volatility: 'i', securityDefiner: false, mustCall: null, bodyMd5: 'ec29ea03f2b31188bd7818281ba901c2' },
  { signature: 'public.is_admin_tier()', volatility: 's', securityDefiner: true, mustCall: 'has_admin_tier_role', bodyMd5: '88a5cd5ef2ed9b42c6e92790d6bd2177', initialBodyMd5: '89138df9085c1f10cfc9b4da4a0ec885' },
  { signature: 'public.is_admin()', volatility: 's', securityDefiner: true, mustCall: 'is_admin_tier', bodyMd5: 'ba8f21072a6fb06411b9c84747805b41' },
  { signature: 'public.is_admin_or_supervisor()', volatility: 's', securityDefiner: true, mustCall: 'is_admin_tier', bodyMd5: '1e9355913413f98c1713117a080ef627', initialBodyMd5: '9e7202824314a54241e8f607b1f51a3e' },
]
export const HELPER_OWNER = 'postgres'
export const HELPER_SEARCH_PATH = 'search_path=""'
// ONE normalisation, two spellings. Collapse every ASCII whitespace run to one space FIRST, then trim the
// single space left at either end. Order matters in SQL: btrim() with no second argument strips only
// spaces, so "btrim, then collapse" leaves a leading newline as a space and every hash differs from JS
// (all four helper bodies start with a newline). The JS class is spelled out ASCII-only on purpose: JS \s
// also matches Unicode spaces, and Postgres' \s depends on the locale, so helper bodies are required to be
// ASCII (contractProblems and the migration postcondition both check). The sql-arm "fingerprint parity"
// compares the two spellings in a real database, with the old order as its negative control.
export const bodyFingerprint = (prosrc) =>
  createHash('md5').update(String(prosrc ?? '').replace(/[ \t\n\v\f\r]+/g, ' ').replace(/^ | $/g, '')).digest('hex')
export const FINGERPRINT_SQL = (expr) => `md5(btrim(regexp_replace(${expr}, '\\s+', ' ', 'g')))`

export function helperFactsSql() {
  const sigs = ADMIN_TIER_HELPERS.map((h) => `'${h.signature}'`).join(', ')
  return `SELECT h.sig, p.oid IS NOT NULL AS found, p.provolatile::text AS volatility,
  p.prosecdef AS security_definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.prosrc,
  CASE WHEN p.oid IS NULL THEN NULL ELSE has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_exec,
  CASE WHEN p.oid IS NULL THEN NULL ELSE has_function_privilege('anon', p.oid, 'EXECUTE') END AS anon_exec,
  CASE WHEN p.oid IS NULL THEN NULL ELSE (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)) END AS public_exec
FROM unnest(ARRAY[${sigs}]) AS h(sig)
LEFT JOIN pg_proc p ON p.oid = to_regprocedure(h.sig)`
}

export function contractProblems(rows) {
  const problems = []
  for (const h of ADMIN_TIER_HELPERS) {
    const r = rows.find((x) => x.sig === h.signature)
    if (!r || !r.found) { problems.push(`${h.signature} missing`); continue }
    if (r.volatility !== h.volatility) problems.push(`${h.signature} volatility is ${r.volatility}, expected ${h.volatility}`)
    if (r.security_definer !== h.securityDefiner) problems.push(`${h.signature} security definer is ${r.security_definer}, expected ${h.securityDefiner}`)
    if (r.owner !== HELPER_OWNER) problems.push(`${h.signature} owner is ${r.owner}`)
    if (!(r.proconfig ?? []).includes(HELPER_SEARCH_PATH)) problems.push(`${h.signature} search_path is not pinned to '' (proconfig ${JSON.stringify(r.proconfig)})`)
    if (r.authenticated_exec !== true) problems.push(`${h.signature} not executable by authenticated`)
    if (r.anon_exec !== false) problems.push(`${h.signature} executable by anon`)
    if (r.public_exec !== false) problems.push(`${h.signature} executable by PUBLIC`)
    if (/[^\x00-\x7f]/.test(r.prosrc ?? '')) problems.push(`${h.signature} body holds non-ASCII characters (the fingerprint is defined over ASCII only)`)
    if (bodyFingerprint(r.prosrc) !== h.bodyMd5) problems.push(`${h.signature} body differs from the reviewed definition (fingerprint ${bodyFingerprint(r.prosrc)}, expected ${h.bodyMd5})`)
    if (h.mustCall && !new RegExp(`\\b${h.mustCall}\\s*\\(`).test(r.prosrc ?? '')) problems.push(`${h.signature} body no longer calls ${h.mustCall}()`)
    if (h.mustCall && /'admin'/.test(r.prosrc ?? '')) problems.push(`${h.signature} body checks the 'admin' literal`)
  }
  return problems
}
