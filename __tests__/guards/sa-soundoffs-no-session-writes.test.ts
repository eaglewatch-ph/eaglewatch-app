// Static guard (sound-off guards PR, migration D-b): NO session-client `.update(` / `.delete(` on `sa_soundoffs` may exist in app/ or lib/.
// D-b revokes UPDATE/DELETE on the table from `authenticated`, and every sa_soundoffs write must go through a locked, service-role path
// (the edit / retag / own-Trash RPCs, the 4a RPCs, admin-client writes after the app's own gates). A session-client write would (after D-b)
// fail with a permission error at best, and before D-b it would bypass the per-SA lock and the duty-engine check.
// Allowed: the admin client (any receiver whose name contains "admin", e.g. `admin`, `(admin as any)`, `createAdminClient()`) and RPC calls.
// The scanner reads the call CHAIN after `.from('sa_soundoffs')` (balanced parentheses), so `.select(...).eq(...)` chains and multi-line
// chains are handled; dynamic `.from(table)` writes in a file that names sa_soundoffs are flagged unless the receiver is an admin client.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', '.worktrees', 'dist', 'coverage'])
const TEST_FILE = /\.(test|spec)\.(ts|tsx)$/

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
}

/** The method names chained after the `)` that closes `.from(...)` (start = index just after that `)`). */
function chainMethods(src: string, start: number): string[] {
  const out: string[] = []
  let i = start
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i++
    if (src[i] !== '.') return out
    i++
    while (i < src.length && /\s/.test(src[i])) i++
    const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))
    if (!m) return out
    out.push(m[0])
    i += m[0].length
    while (i < src.length && /\s/.test(src[i])) i++
    if (src[i] !== '(') continue
    let depth = 0
    let quote: string | null = null
    for (; i < src.length; i++) {
      const c = src[i]
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue }
      if (c === '"' || c === "'" || c === '`') quote = c
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) { i++; break }
    }
  }
}

export type Hit = { receiver: string; methods: string[] }

/** Every session-client (non-admin) write chain on sa_soundoffs in `source`. */
export function sessionWritesOnSaSoundoffs(source: string): Hit[] {
  const src = stripComments(source)
  const hits: Hit[] = []
  const names = src.includes('sa_soundoffs')
  // literal table, or (in a file that names sa_soundoffs) a dynamic one such as .from(table) / .from(cfg.table)
  const re = /(\([^()]*\)|[\w$]+(?:\([^()]*\))?)\s*\.from\(\s*(?:(['"`])sa_soundoffs\2|([A-Za-z_$][\w$.]*))\s*\)/g
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m[3] && !names) continue
    const methods = chainMethods(src, m.index + m[0].length)
    if (!methods.some((x) => x === 'update' || x === 'delete')) continue
    if (/admin/i.test(m[1])) continue
    hits.push({ receiver: m[1], methods })
  }
  return hits
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out) }
    else if (/\.(ts|tsx)$/.test(e.name) && !TEST_FILE.test(e.name) && !e.name.endsWith('.d.ts')) out.push(path.join(dir, e.name))
  }
  return out
}

describe('the scanner itself (it must bite)', () => {
  it('flags a session-client update, in every spelling', () => {
    expect(sessionWritesOnSaSoundoffs(`await supabase.from('sa_soundoffs').update({ type: 'end' }).eq('id', id)`)).toHaveLength(1)
    expect(sessionWritesOnSaSoundoffs(`await supabase\n  .from("sa_soundoffs")\n  .update({\n    status: 'x',\n  } as never)\n  .eq('id', id)`)).toHaveLength(1)
    expect(sessionWritesOnSaSoundoffs("const { error } = await (supabase as any).from(`sa_soundoffs`).update(p).in('id', ids)")).toHaveLength(1)
    expect(sessionWritesOnSaSoundoffs(`await sb.from('sa_soundoffs').select('id').eq('id', 1)\n await sb.from('sa_soundoffs').delete().eq('id', 1)`)).toHaveLength(1)
  })

  it('flags a dynamic table write in a file that names sa_soundoffs, but not in one that never does', () => {
    expect(sessionWritesOnSaSoundoffs(`const table = 'sa_soundoffs'\nawait (supabase as any).from(table).update({}).eq('id', 1)`)).toHaveLength(1)
    expect(sessionWritesOnSaSoundoffs(`await supabase.from(table).update({}).eq('id', 1)`)).toHaveLength(0)
  })

  it('allows reads, RPC calls, other tables and admin-client writes', () => {
    expect(sessionWritesOnSaSoundoffs(`await supabase.from('sa_soundoffs').select('id, type').eq('id', id).maybeSingle()`)).toEqual([])
    expect(sessionWritesOnSaSoundoffs(`await supabase.rpc('edit_sa_soundoff_guarded', {})`)).toEqual([])
    expect(sessionWritesOnSaSoundoffs(`await supabase.from('guard_soundoffs').update({ type: 'start' }).eq('id', id)`)).toEqual([])
    expect(sessionWritesOnSaSoundoffs(`await (admin as any).from('sa_soundoffs').update(patch).in('id', c)`)).toEqual([])
    expect(sessionWritesOnSaSoundoffs(`await createAdminClient().from('sa_soundoffs').delete().not('deleted_at', 'is', null)`)).toEqual([])
    expect(sessionWritesOnSaSoundoffs(`await adminClient\n .from('sa_soundoffs').update({}).eq('id', 1)`)).toEqual([])
  })

  it('ignores a write that only appears in a comment', () => {
    expect(sessionWritesOnSaSoundoffs(`// supabase.from('sa_soundoffs').update({}) was removed\n/* supabase.from('sa_soundoffs').delete() */`)).toEqual([])
  })
})

describe('app/ and lib/ have no session-client write on sa_soundoffs', () => {
  const files = [...walk(path.join(ROOT, 'app')), ...walk(path.join(ROOT, 'lib'))]

  it('scans a real tree (sanity: the glob did not silently match nothing)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files.some((f) => f.endsWith(path.join('soundoff', 'actions.ts')))).toBe(true)
  })

  it('finds no violation', () => {
    const bad = files.flatMap((f) => sessionWritesOnSaSoundoffs(fs.readFileSync(f, 'utf8')).map((h) => `${path.relative(ROOT, f)}: ${h.receiver}.from(sa_soundoffs).${h.methods.join('.')}`))
    expect(bad).toEqual([])
  })
})
