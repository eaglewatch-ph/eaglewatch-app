import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AUDIT_ACTIONS } from '../../audit-log'
import { RECLASSIFY_RPC_ARG_KEYS } from '../reclassify-pure'

// #1808: reclassify_employee's 10-arg overload writes the audit_log rows INSIDE the database transaction, so two things can
// drift silently with green CI: an action string typed twice (SQL vs AUDIT_ACTIONS) and an argument name (PostgREST answers
// PGRST202 for every prod call when the keys the app sends differ from the function's parameter names). These tests read the
// migration text and the app source and pin both, and a caller guard pins that every call site sends p_audit.

const ROOT = process.cwd()
const MIGRATION = 'supabase/migrations/20261113100000_reclassify_employee_audit_in_txn.sql'
const sql = fs.readFileSync(path.join(ROOT, MIGRATION), 'utf8')
const sqlNoComments = sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')

/** The text between the first `open` at or after `from` and its matching `close`, or null. */
function balanced(text: string, from: number, open: string, close: string): string | null {
  const start = text.indexOf(open, from)
  if (start < 0) return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++
    else if (text[i] === close && --depth === 0) return text.slice(start + 1, i)
  }
  return null
}

/** Top-level `key:` names of an object-literal body (nested braces / brackets / parens skipped). */
function topLevelKeys(body: string): string[] {
  const keys: string[] = []
  let depth = 0
  let word = ''
  let atKeyStart = true
  for (const ch of body) {
    if ('{[('.includes(ch)) { depth++; continue }
    if ('}])'.includes(ch)) { depth--; continue }
    if (depth > 0) continue
    if (ch === ',') { word = ''; atKeyStart = true }
    else if (ch === ':' && atKeyStart && word) { keys.push(word); word = ''; atKeyStart = false }
    else if (atKeyStart && /[A-Za-z0-9_$]/.test(ch)) word += ch
    else if (!/\s/.test(ch)) { word = ''; atKeyStart = false }
  }
  return keys
}

describe('20261113100000 audit rows match AUDIT_ACTIONS', () => {
  it('writes the three actions, in order, with exactly the strings the app defines', () => {
    // INSERT INTO public.audit_log (...) ... clock_timestamp(), p_changed_by, v_actor_email, v_actor_role, '<action>', ...
    const actions = [...sqlNoComments.matchAll(/clock_timestamp\(\),\s*p_changed_by,\s*v_actor_email,\s*v_actor_role,\s*'([^']+)'/g)]
      .map((m) => m[1])
    expect(actions).toEqual([
      AUDIT_ACTIONS.employee.reclassify,
      AUDIT_ACTIONS.user.role.grant,
      AUDIT_ACTIONS.user.role.revoke,
    ])
  })
})

describe('the reclassify_employee 10-arg overload and the keys the app sends', () => {
  const header = /CREATE OR REPLACE FUNCTION public\.reclassify_employee\(/.exec(sqlNoComments)
  const params = header
    ? (balanced(sqlNoComments, header.index + header[0].length - 1, '(', ')') ?? '')
        .split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean)
    : []

  it('finds the overload and its ten parameters', () => {
    expect(header).not.toBeNull()
    expect(params).toHaveLength(10)
    expect(params.at(-1)).toBe('p_audit')
  })

  it('RECLASSIFY_RPC_ARG_KEYS equals the parameter names, in order', () => {
    expect([...RECLASSIFY_RPC_ARG_KEYS]).toEqual(params)
  })

  it('the argument object reclassifyCore builds (read from its source) has exactly those keys', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/employees/reclassify.ts'), 'utf8')
    const decl = /const rpcArgs[^=]*=\s*\{/.exec(src)
    expect(decl, 'const rpcArgs = { … } in reclassifyCore').not.toBeNull()
    const body = balanced(src, decl!.index + decl![0].length - 1, '{', '}')
    expect(topLevelKeys(body!)).toEqual(params)
    // and the call passes that object, not a literal that could drift from it
    expect(src).toMatch(/\.rpc\('reclassify_employee', rpcArgs\)/)
  })
})

describe('every reclassify_employee call site sends p_audit', () => {
  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '.next' && e.name !== '__tests__') sourceFiles(rel, out)
      } else if (/\.(ts|tsx|mjs|js)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(rel)
    }
    return out
  }

  const CALL = /\.rpc\(\s*(['"`])reclassify_employee\1\s*,\s*/g
  const sites = [...sourceFiles('app'), ...sourceFiles('lib')].flatMap((file) => {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
    return [...src.matchAll(CALL)].map((m) => ({ file, src, at: m.index! + m[0].length }))
  })

  it('finds the call site(s) (a scan that matches nothing proves nothing)', () => {
    expect(sites.length).toBeGreaterThanOrEqual(1)
  })

  it.each(sites.map((s) => [s.file, s] as const))('%s passes an argument object containing p_audit', (_file, site) => {
    let argText: string | null
    if (site.src[site.at] === '{') {
      argText = balanced(site.src, site.at, '{', '}')
    } else {
      const ident = /^[A-Za-z_$][\w$]*/.exec(site.src.slice(site.at))?.[0]
      expect(ident, 'the rpc argument must be an object literal or a const declared in the same file').toBeTruthy()
      const decl = new RegExp(`const ${ident}\\b[^=]*=\\s*\\{`).exec(site.src)
      expect(decl, `const ${ident} = { … } in the same file`).not.toBeNull()
      argText = balanced(site.src, decl!.index + decl![0].length - 1, '{', '}')
    }
    expect(argText).not.toBeNull()
    expect(topLevelKeys(argText!)).toContain('p_audit')
  })
})
