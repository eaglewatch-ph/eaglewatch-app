// scripts/__tests__/admin-tier-contract.test.ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { ADMIN_TIER_HELPERS, contractProblems, bodyFingerprint, FINGERPRINT_SQL } from '../lib/admin-tier-contract.mjs'
import { extractFunctionDefinitions } from '../lib/admin-tier-matchers.mjs'

const MIGRATION = readFileSync('supabase/migrations/20261012200000_admin_tier_helpers.sql', 'utf8')
// The inactive-admin sweep (#2069) replaced is_admin_tier() and is_admin_or_supervisor() with versions that require status = 'active'.
const SWEEP = readFileSync('supabase/migrations/20261128090000_rls_inactive_sweep_a_helpers.sql', 'utf8')
const bodyOf = (h: { signature: string }) => h.signature.replace(/^public\./, '').replace(/\(.*$/, '')

describe('migration postcondition ⇔ contract lockstep', () => {
  it('the postcondition VALUES list names exactly the contract', () => {
    const rows = [...MIGRATION.matchAll(/\('(public\.[a-z_]+\([a-z\[\]]*\))',\s*'([is])',\s*(true|false),\s*(NULL|'[a-z_]+'),\s*'([0-9a-f]{32})'\)/g)]
      .map((m) => ({ signature: m[1], volatility: m[2], securityDefiner: m[3] === 'true', mustCall: m[4] === 'NULL' ? null : m[4].slice(1, -1), bodyMd5: m[5] }))
    // the frozen migration keeps its original fingerprints; a helper changed later carries initialBodyMd5
    expect(rows).toEqual(ADMIN_TIER_HELPERS.map(({ initialBodyMd5, ...h }: any) => ({ ...h, bodyMd5: initialBodyMd5 ?? h.bodyMd5 })))
  })
  it('the migration bodies hash to the contract fingerprints', () => {
    const defs = new Map(extractFunctionDefinitions(MIGRATION).map((d) => [d.name, d.body]))
    for (const h of ADMIN_TIER_HELPERS) {
      const name = bodyOf(h)
      expect(bodyFingerprint(defs.get(name)), h.signature).toBe((h as any).initialBodyMd5 ?? h.bodyMd5)
    }
  })
  it('the sweep migration bodies hash to the current contract fingerprints (only the helpers it changes)', () => {
    const defs = new Map(extractFunctionDefinitions(SWEEP).map((d) => [d.name, d.body]))
    for (const h of ADMIN_TIER_HELPERS.filter((x: any) => x.initialBodyMd5)) {
      expect(bodyFingerprint(defs.get(bodyOf(h))), h.signature).toBe(h.bodyMd5)
    }
    expect(ADMIN_TIER_HELPERS.filter((x: any) => x.initialBodyMd5).map((x) => x.signature)).toEqual(['public.is_admin_tier()', 'public.is_admin_or_supervisor()'])
  })
  it('the sweep keeps both helpers STABLE SECURITY DEFINER with an empty search_path and requires an active profile', () => {
    for (const name of ['is_admin_tier', 'is_admin_or_supervisor']) {
      const re = new RegExp(`FUNCTION public\\.${name}\\(\\)[\\s\\S]*?STABLE\\s+SECURITY DEFINER\\s+SET search_path = ''\\s+AS`)
      expect(SWEEP).toMatch(re)
    }
    expect(extractFunctionDefinitions(SWEEP).map((d) => d.body).join('\n').match(/p\.status = 'active'/g)?.length).toBe(2)
  })
  it('the postcondition hashes prosrc with exactly FINGERPRINT_SQL (collapse first, then btrim)', () => {
    // Anchored to the live IF so a comment (or a dead string) cannot satisfy it.
    expect(MIGRATION).toContain(`IF ${FINGERPRINT_SQL('p.prosrc')} IS DISTINCT FROM spec.body_md5 THEN`)
    expect(MIGRATION).not.toMatch(/regexp_replace\(\s*btrim\(/)
  })
})

describe('bodyFingerprint', () => {
  it('collapses tabs, newlines, CR, VT and FF, then trims', () => {
    expect(bodyFingerprint('\n\t SELECT\t\t1\r\n\v\f')).toBe(bodyFingerprint('SELECT 1'))
  })
  it('does not treat a non-breaking space as whitespace (bodies must be ASCII)', () => {
    expect(bodyFingerprint('SELECT 1')).not.toBe(bodyFingerprint('SELECT 1'))
  })
})

describe('contractProblems', () => {
  const defs = new Map([...extractFunctionDefinitions(MIGRATION), ...extractFunctionDefinitions(SWEEP)].map((d) => [d.name, d.body]))
  const good = ADMIN_TIER_HELPERS.map((h) => ({
    sig: h.signature, found: true, volatility: h.volatility, security_definer: h.securityDefiner, owner: 'postgres',
    proconfig: ['search_path=""'], prosrc: defs.get(h.signature.replace(/^public\./, '').replace(/\(.*$/, '')),
    authenticated_exec: true, anon_exec: false, public_exec: false,
  }))
  it('passes the contract', () => expect(contractProblems(good)).toEqual([]))
  it.each([
    ['volatility', { volatility: 'i' }, /volatility/],
    ['owner', { owner: 'intruder' }, /owner/],
    ['anon', { anon_exec: true }, /anon/],
    ['public', { public_exec: true }, /PUBLIC/],
    ['search_path', { proconfig: ['search_path=public'] }, /search_path/],
    ['body', { prosrc: `select exists (select 1 from profiles where roles @> array['admin'])` }, /no longer calls/],
    // M8: the remaining mutations contractProblems claims to catch
    ['security definer', { security_definer: false }, /security definer is false/],
    ['authenticated exec', { authenticated_exec: false }, /not executable by authenticated/],
    // a word-bounded lookalike must not satisfy mustCall (JS side has \b; the SQL spelling in 20261012200000 lacks it: ruling, migration frozen)
    ['lookalike callee', { prosrc: `select public.not_has_admin_tier_role(p.roles) from profiles p` }, /no longer calls/],
  ])('flags %s on is_admin_tier()', (_n, patch, re) => {
    const rows = good.map((r) => (r.sig === 'public.is_admin_tier()' ? { ...r, ...patch } : r))
    expect(contractProblems(rows).join('\n')).toMatch(re)
  })
  it('flags has_admin_tier_role(text[]) turned STABLE (M8: the pure leaf must stay IMMUTABLE)', () => {
    const rows = good.map((r) => (r.sig === 'public.has_admin_tier_role(text[])' ? { ...r, volatility: 's' } : r))
    expect(contractProblems(rows).join('\n')).toMatch(/has_admin_tier_role\(text\[\]\) volatility is s, expected i/)
  })
  it('flags a missing helper', () => expect(contractProblems(good.slice(1))).toEqual(['public.has_admin_tier_role(text[]) missing']))
  it('flags an always-true tier body with metadata and grants untouched', () => {
    const rows = good.map((r) => (r.sig === 'public.has_admin_tier_role(text[])' ? { ...r, prosrc: ' SELECT true ' } : r))
    expect(contractProblems(rows).join('\n')).toMatch(/has_admin_tier_role\(text\[\]\) body differs/)
  })
  it('flags a caller lookup replaced by a fixed actor', () => {
    const fixed = `SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = '00000000-0000-4000-8000-000000000001'), false)`
    const rows = good.map((r) => (r.sig === 'public.is_admin_tier()' ? { ...r, prosrc: fixed } : r))
    expect(contractProblems(rows).join('\n')).toMatch(/is_admin_tier\(\) body differs/)
  })
  it('ignores whitespace-only differences, tabs and newlines included (how prosrc and the migration text are compared)', () => {
    const rows = good.map((r) => ({ ...r, prosrc: `\n\t\n   ${r.prosrc!.replace(/\s+/g, '\n\t  ')}  \r\n` }))
    expect(contractProblems(rows)).toEqual([])
  })
  it('flags a non-ASCII body', () => {
    const rows = good.map((r) => (r.sig === 'public.is_admin()' ? { ...r, prosrc: r.prosrc!.replace(' ', ' ') } : r))
    expect(contractProblems(rows).join('\n')).toMatch(/is_admin\(\) body holds non-ASCII/)
  })
})
