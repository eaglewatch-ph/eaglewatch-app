// Hosted Supabase preloads pg_safeupdate for PostgREST sessions (role `authenticator`: session_preload_libraries = 'supautils, safeupdate'),
// so an UPDATE or DELETE with no WHERE clause fails with SQLSTATE 21000 "UPDATE requires a WHERE clause", INCLUDING inside plpgsql and
// SECURITY DEFINER functions reached through rpc(). A stock local stack does not preload it, so such a statement passes pgTAP and only fails
// on the hosted project (found by the live test-form proof: mcdo_send_finish_attempt failed with 21000, so no send outcome was ever recorded).
//
// WHY STATIC. `supabase test db` runs as `postgres`, which is not allowed to `load 'safeupdate'` ("access to library is not allowed"), so a
// pgTAP test cannot switch the library on. This guard reads the migrations of the UIR -> McDo sending change (the five of 20261119 and the 20261202 hardening one) and fails on any UPDATE or
// DELETE statement (plain SQL, function bodies, and the format strings of dynamic SQL) with no top-level WHERE. A deliberate whole-table write
// must say so with `where true`. Singleton tables (mcdo_form_settings, id boolean primary key check (id)) are written with `where id`.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const MIGRATIONS_DIR = path.join(process.cwd(), 'supabase', 'migrations')
// The five migrations of the sending change, plus the hardening migration that re-creates mcdo_send_finish_attempt and adds an UPDATE on mcdo_form_settings.
const PR_MIGRATION = /^(?:20261119100[0-4]00|20261202100000)_.*\.sql$/

type Bare = { line: number; text: string }

/** Every UPDATE / DELETE FROM statement in `sql` that has no WHERE at parenthesis depth 0. */
function bareWrites(sql: string): Bare[] {
  // Blank comments with spaces so line numbers survive.
  const clean = sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length))
  // A write starts after a statement boundary (`;`, `then`, `else`, `begin`, `loop`, a $tag$ delimiter, `(` of a CTE, or the quote of dynamic
  // SQL). That leaves out `for update`, `on update`, `do update set`, `grant update on`, `before update or delete on` and the like.
  const start = /(?:^|;|\bthen\b|\belse\b|\bbegin\b|\bloop\b|\$[A-Za-z_]*\$|\(|')\s*(update\s+(?!on\b|or\b|of\b|set\b|skip\b)(?:only\s+)?[\w."]+|delete\s+from\s+[\w."]+)/gi
  const out: Bare[] = []
  let m: RegExpExecArray | null
  while ((m = start.exec(clean))) {
    const at = m.index + m[0].length - m[1].length
    // Dynamic SQL: the statement sits inside a string literal ('' is an escaped quote); anywhere else, string literals are skipped.
    const dynamic = /'\s*$/.test(clean.slice(Math.max(0, at - 20), at))
    let depth = 0
    let hasWhere = false
    let end = clean.length
    for (let i = at; i < clean.length; i++) {
      const c = clean[i]
      if (c === "'") {
        if (dynamic) { if (clean[i + 1] === "'") { i++; continue } end = i; break }
        for (i++; i < clean.length && !(clean[i] === "'" && clean[i + 1] !== "'"); i++) if (clean[i] === "'") i++
        continue
      }
      if (c === '(') depth++
      else if (c === ')') { if (depth === 0) { end = i; break } depth-- }
      else if (c === ';' && depth === 0) { end = i; break }
      else if (c === '$' && depth === 0 && /^\$[A-Za-z_]*\$/.test(clean.slice(i))) { end = i; break }
      else if (depth === 0 && /^where\b/i.test(clean.slice(i)) && /\W/.test(clean[i - 1] ?? ' ')) { hasWhere = true; break }
    }
    if (!hasWhere) out.push({ line: clean.slice(0, at).split('\n').length, text: clean.slice(at, end).replace(/\s+/g, ' ').trim().slice(0, 100) })
    start.lastIndex = Math.max(start.lastIndex, at + 6)
  }
  return out
}

describe('bareWrites (the scanner)', () => {
  it('flags a bare update and a bare delete, also inside a function body', () => {
    const sql = `create function f() returns void language plpgsql as $fn$\nbegin\n  update public.t set a = 1;\n  delete from public.t;\nend $fn$;`
    expect(bareWrites(sql).map((b) => b.line)).toEqual([3, 4])
  })
  it('passes statements with a WHERE (also after a subquery), triggers, grants and row locks', () => {
    const sql = [
      `update public.t set a = (select max(b) from public.u where u.x = 1) where id;`,
      `delete from public.t where id = 1;`,
      `create trigger g before update or delete on public.t for each row execute function public.f();`,
      `grant select, update on public.t to service_role;`,
      `insert into public.t (id) values (1) on conflict (id) do update set a = excluded.a;`,
      `select 1 from public.t where id for update skip locked;`,
    ].join('\n')
    expect(bareWrites(sql)).toEqual([])
  })
  it('flags dynamic SQL without a WHERE and accepts one with it', () => {
    expect(bareWrites(`select format('update public.t set a = %L', 1);`)).toHaveLength(1)
    expect(bareWrites(`select format('update public.t set a = %L where id = %L', 1, 2);`)).toEqual([])
  })
})

describe('UIR -> McDo sending migrations are safe under pg_safeupdate', () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => PR_MIGRATION.test(f)).sort()

  it('finds the six migrations', () => {
    expect(files).toHaveLength(6)
  })

  for (const f of files) {
    it(`${f}: every UPDATE / DELETE has a WHERE`, () => {
      const bare = bareWrites(readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'))
      expect(bare.map((b) => `${f}:${b.line}: ${b.text}`)).toEqual([])
    })
  }
})
