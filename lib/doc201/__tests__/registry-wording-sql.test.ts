// Owner 2026-11-11: no notification-settings text says "promise" any more ("Due date set" / "Past due date" wording). The app's own label maps
// are checked by due-date-wording.test.ts; THIS test checks what the DATABASE ends up with. The 201 hard-copy registry rows were seeded in
// 20261109150000 with the old wording and reworded by a data-only UPDATE in 20261111160000 (the applied seed is never edited), so the text a
// replayed database shows is the product of the whole migration history. A future seed or rename that brings "promise" back is caught here in CI.
//
// HOW. supabase/migrations/*.sql are replayed in filename order, in memory (fs only, no database), against a Map keyed by (source, key):
//   - INSERT INTO [public.]notification_registry (<cols>) VALUES (...),(...) ON CONFLICT (source, key) DO NOTHING (first insert wins) or
//     DO UPDATE SET col = EXCLUDED.col, ... (overwrite those columns);
//   - UPDATE ... SET label|description = <text> [, ...] WHERE <source|key|label|description> conditions, applied to the rows the WHERE matches
//     NOW (a guard such as AND description = '<old text>' only matches while the row still has that text, like in Postgres);
//   - DELETE FROM ... WHERE <same conditions, or (source, key) IN ((..),(..))>.
// A statement that writes label or description and cannot be parsed FAILS the test and names the file: nothing that touches the text is skipped.
// Statements that cannot change label or description (route flips, audience repairs, disabled_at backfills) are skipped by design; kind KEYS
// such as doc201.overdue_promises_digest keep their names, only label / description text is checked.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const MIGRATIONS_DIR = path.join(process.cwd(), 'supabase', 'migrations')
const SEED_FILE = '20261109150000_doc201_copy_tables.sql'
const NO_PROMISE = /promis/i

type Row = Record<string, string | null>
type Registry = Map<string, Row>
type MigrationFile = { name: string; sql: string }

// ---------- scanning helpers ----------

// Statements split on `;` outside comments, '...' strings and $tag$...$tag$ bodies; comments are dropped.
function splitStatements(sql: string): string[] {
  const out: string[] = []
  let cur = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (sql.startsWith('--', i)) { const e = sql.indexOf('\n', i); i = e < 0 ? n : e; continue }
    if (sql.startsWith('/*', i)) { const e = sql.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; cur += ' '; continue }
    if (c === "'") {
      let j = i + 1
      while (j < n) {
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue } break }
        j++
      }
      cur += sql.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))
      if (m) {
        const e = sql.indexOf(m[0], i + m[0].length)
        const j = e < 0 ? n : e + m[0].length
        cur += sql.slice(i, j)
        i = j
        continue
      }
    }
    if (c === ';') { out.push(cur.trim()); cur = ''; i++; continue }
    cur += c
    i++
  }
  if (cur.trim()) out.push(cur.trim())
  return out.filter(Boolean)
}

// Same length as the input, the inside of every '...' string replaced by underscores: keyword and paren searches can then ignore string text.
function mask(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    if (s[i] === "'") {
      let j = i + 1
      while (j < s.length) {
        if (s[j] === "'") { if (s[j + 1] === "'") { j += 2; continue } break }
        j++
      }
      out += "'" + '_'.repeat(Math.max(0, j - i - 1)) + (j < s.length ? "'" : '')
      i = j + 1
      continue
    }
    out += s[i]
    i++
  }
  return out
}

// Split `s` on `sep` where it sits outside strings, (), [] (a RegExp is matched sticky at each depth-0 position).
function splitTop(s: string, sep: string | RegExp): string[] {
  const m = mask(s)
  const parts: string[] = []
  let depth = 0
  let start = 0
  let i = 0
  while (i < m.length) {
    const c = m[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0) {
      let len = 0
      if (typeof sep === 'string') len = m.startsWith(sep, i) ? sep.length : 0
      else { const re = new RegExp(sep.source, 'iy'); re.lastIndex = i; const r = re.exec(m); len = r ? r[0].length : 0 }
      if (len > 0) { parts.push(s.slice(start, i)); i += len; start = i; continue }
    }
    i++
  }
  parts.push(s.slice(start))
  return parts.map((p) => p.trim())
}

// Index of the first depth-0 match of `word` (a keyword), or -1.
function findTop(s: string, word: RegExp): number {
  const m = mask(s)
  let depth = 0
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0) {
      const re = new RegExp(word.source, 'iy')
      re.lastIndex = i
      if (re.test(m) && (i === 0 || /\W/.test(m[i - 1]))) return i
    }
  }
  return -1
}

const unquote = (lit: string) => lit.slice(1, -1).replace(/''/g, "'")
const STRING_LITERAL = /^'(?:[^']|'')*'(?:\s*::\s*[a-z_]+)?$/i

// A VALUES / SET value: a string literal (with an optional cast) becomes its text, NULL becomes null, anything else stays raw text.
function parseValue(raw: string): string | null {
  const v = raw.trim()
  if (STRING_LITERAL.test(v)) return unquote(v.replace(/\s*::\s*[a-z_]+$/i, ''))
  if (/^null$/i.test(v)) return null
  return v
}

// The text a label / description assignment evaluates to: 'literal', trim(<text>), <text> || <text>, or a column reference to the row's current value.
function evalText(expr: string, row: Row | null, col: string, where: string): string {
  const e = expr.trim()
  const parts = splitTop(e, '||')
  if (parts.length > 1) return parts.map((p) => evalText(p, row, col, where)).join('')
  if (STRING_LITERAL.test(e)) return unquote(e.replace(/\s*::\s*[a-z_]+$/i, ''))
  const trim = /^trim\(([\s\S]*)\)$/i.exec(e)
  if (trim) return evalText(trim[1], row, col, where).trim()
  if (row && /^(label|description)$/i.test(e)) return row[e.toLowerCase()] ?? ''
  throw new Error(`${where}: cannot evaluate the ${col} expression ${e.slice(0, 80)}`)
}

const keyOf = (source: string, key: string) => `${source}\u0000${key}`
const TARGET = String.raw`(?:only\s+)?(?:public\.)?notification_registry`
const INSERT_HEAD = new RegExp(String.raw`^insert\s+into\s+${TARGET}\s*\(`, 'i')
const UPDATE_HEAD = new RegExp(String.raw`^update\s+${TARGET}(?:\s+(?:as\s+)?(?!set\b)\w+)?\s+set\s`, 'i')
const DELETE_HEAD = new RegExp(String.raw`^delete\s+from\s+${TARGET}\s+where\s`, 'i')
const ANY_WRITE = new RegExp(String.raw`\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+${TARGET}\b`, 'i')

// ---------- WHERE ----------

type Cond = (row: Row) => boolean

// SQL LIKE pattern (% and _) as a RegExp.
function likeToRegExp(pattern: string): RegExp {
  const body = pattern
    .split('')
    .map((ch) => (ch === '%' ? '[\\s\\S]*' : ch === '_' ? '[\\s\\S]' : ch.replace(/[.*+?^${}()|[\]\\]/, '\\$&')))
    .join('')
  return new RegExp(`^${body}$`)
}
const TEXT_COLUMNS = new Set(['source', 'key', 'label', 'description'])

function parseWhere(clause: string, where: string): Cond {
  const conds = splitTop(clause, /\s+and\s+/).map((raw): Cond => {
    const eq = /^(\w+)\s*=\s*('(?:[^']|'')*')$/i.exec(raw)
    if (eq && TEXT_COLUMNS.has(eq[1].toLowerCase())) { const c = eq[1].toLowerCase(); const v = unquote(eq[2]); return (r) => r[c] === v }
    const inList = /^(\w+)\s+in\s*\(([\s\S]*)\)$/i.exec(raw)
    if (inList && TEXT_COLUMNS.has(inList[1].toLowerCase())) {
      const c = inList[1].toLowerCase()
      const vals = splitTop(inList[2], ',').map((v) => { if (!/^'(?:[^']|'')*'$/.test(v)) throw new Error(`${where}: unparsed IN value ${v.slice(0, 60)}`); return unquote(v) })
      return (r) => vals.includes(r[c] ?? '')
    }
    const like = /^(\w+)\s+(not\s+)?like\s+('(?:[^']|'')*')$/i.exec(raw)
    if (like && TEXT_COLUMNS.has(like[1].toLowerCase())) {
      const c = like[1].toLowerCase()
      const negate = Boolean(like[2])
      const re = likeToRegExp(unquote(like[3]))
      return (r) => re.test(r[c] ?? '') !== negate
    }
    const pair = /^\(\s*source\s*,\s*key\s*\)\s+in\s*\(([\s\S]*)\)$/i.exec(raw)
    if (pair) {
      const wanted = splitTop(pair[1], ',').map((t) => {
        const cells = splitTop(t.replace(/^\(|\)$/g, ''), ',')
        if (cells.length !== 2 || !cells.every((c) => /^'(?:[^']|'')*'$/.test(c))) throw new Error(`${where}: unparsed (source, key) tuple ${t.slice(0, 60)}`)
        return keyOf(unquote(cells[0]), unquote(cells[1]))
      })
      return (r) => wanted.includes(keyOf(r.source ?? '', r.key ?? ''))
    }
    throw new Error(`${where}: unparsed WHERE condition ${raw.slice(0, 80)}`)
  })
  return (row) => conds.every((c) => c(row))
}

// ---------- statements ----------

function applyInsert(reg: Registry, st: string, where: string): void {
  const open = st.indexOf('(')
  const closeIdx = (() => { let d = 0; const m = mask(st); for (let i = open; i < m.length; i++) { if (m[i] === '(') d++; else if (m[i] === ')' && --d === 0) return i } return -1 })()
  const cols = st.slice(open + 1, closeIdx).split(',').map((c) => c.trim().toLowerCase())
  const rest = st.slice(closeIdx + 1).trim()
  const valuesM = /^values\b/i.exec(rest)
  if (!valuesM) throw new Error(`${where}: INSERT INTO notification_registry without a plain VALUES list`)
  const afterValues = rest.slice(valuesM[0].length)
  const conflictAt = findTop(afterValues, /on\s+conflict\b/)
  const tuples = splitTop(conflictAt < 0 ? afterValues : afterValues.slice(0, conflictAt), ',')
  const conflict = conflictAt < 0 ? '' : afterValues.slice(conflictAt).trim()

  let doUpdate: Array<[string, string]> | null = null
  if (conflict) {
    const m = /^on\s+conflict\s*\(\s*source\s*,\s*key\s*\)\s*do\s+(nothing|update\s+set\s+([\s\S]*))$/i.exec(conflict)
    if (!m) throw new Error(`${where}: unparsed ON CONFLICT clause ${conflict.slice(0, 80)}`)
    if (m[2] !== undefined) {
      if (findTop(m[2], /where\b/) >= 0) throw new Error(`${where}: ON CONFLICT DO UPDATE with a WHERE`)
      doUpdate = splitTop(m[2], ',').map((a): [string, string] => {
        const am = /^(\w+)\s*=\s*([\s\S]+)$/.exec(a)
        if (!am) throw new Error(`${where}: unparsed DO UPDATE assignment ${a.slice(0, 60)}`)
        return [am[1].toLowerCase(), am[2].trim()]
      })
    }
  }

  for (const t of tuples) {
    if (!t.startsWith('(') || !t.endsWith(')')) throw new Error(`${where}: unparsed VALUES tuple ${t.slice(0, 60)}`)
    const cells = splitTop(t.slice(1, -1), ',')
    if (cells.length !== cols.length) throw new Error(`${where}: VALUES tuple has ${cells.length} cells for ${cols.length} columns`)
    const row: Row = {}
    cols.forEach((c, i) => {
      if (c === 'label' || c === 'description') row[c] = evalText(cells[i], null, c, where)
      else row[c] = parseValue(cells[i])
    })
    if (!row.source || !row.key) throw new Error(`${where}: INSERT row without source and key`)
    const id = keyOf(row.source, row.key)
    const existing = reg.get(id)
    if (!existing) { reg.set(id, row); continue }
    if (!conflict) throw new Error(`${where}: duplicate registry row ${row.source}/${row.key} without ON CONFLICT`)
    if (!doUpdate) continue // DO NOTHING: the first insert wins
    for (const [col, expr] of doUpdate) {
      const ex = /^excluded\.(\w+)$/i.exec(expr)
      if (ex) existing[col] = row[ex[1].toLowerCase()] ?? null
      else if (col === 'label' || col === 'description') throw new Error(`${where}: DO UPDATE sets ${col} to a non-EXCLUDED expression`)
    }
  }
}

function applyUpdate(reg: Registry, st: string, where: string): void {
  const setAt = /\bset\s/i.exec(st)!.index + 4
  const whereAt = findTop(st.slice(setAt), /where\b/)
  const setClause = whereAt < 0 ? st.slice(setAt) : st.slice(setAt, setAt + whereAt)
  const assigns = splitTop(setClause, ',').map((a): [string, string] => {
    const am = /^(\w+)\s*=\s*([\s\S]+)$/.exec(a)
    if (!am) throw new Error(`${where}: unparsed SET assignment ${a.slice(0, 60)}`)
    return [am[1].toLowerCase(), am[2].trim()]
  })
  const textAssigns = assigns.filter(([c]) => c === 'label' || c === 'description')
  if (textAssigns.length === 0) return // route flips, audience repairs, disabled_at backfills ...: cannot change the text
  if (whereAt < 0) throw new Error(`${where}: UPDATE of label/description without a WHERE`)
  if (findTop(st.slice(setAt), /from\b/) >= 0) throw new Error(`${where}: UPDATE of label/description with FROM`)
  const cond = parseWhere(st.slice(setAt + whereAt).replace(/^where\s+/i, ''), where)
  // Validate every expression now, so an unparseable one fails even when no row exists yet to apply it to.
  for (const [col, expr] of textAssigns) evalText(expr, { label: '', description: '' }, col, where)
  for (const row of reg.values()) {
    if (!cond(row)) continue
    const before = { ...row }
    for (const [col, expr] of textAssigns) row[col] = evalText(expr, before, col, where)
  }
}

function applyDelete(reg: Registry, st: string, where: string): void {
  const cond = parseWhere(st.replace(DELETE_HEAD, ''), where)
  for (const [id, row] of [...reg]) if (cond(row)) reg.delete(id)
}

// Replay `files` (already in filename order) and return the registry.
function replay(files: MigrationFile[]): Registry {
  const reg: Registry = new Map()
  for (const { name, sql } of files) {
    if (!/notification_registry/i.test(sql)) continue
    for (const st of splitStatements(sql)) {
      if (!/notification_registry/i.test(st)) continue
      const here = `${name}`
      if (INSERT_HEAD.test(st)) applyInsert(reg, st, here)
      else if (UPDATE_HEAD.test(st)) applyUpdate(reg, st, here)
      else if (DELETE_HEAD.test(st)) applyDelete(reg, st, here)
      else if (ANY_WRITE.test(mask(st).replace(/\$[A-Za-z_]*\$/g, ' '))) {
        throw new Error(`${here}: a write to notification_registry this test cannot replay: ${st.replace(/\s+/g, ' ').slice(0, 100)}`)
      }
    }
  }
  return reg
}

function loadMigrations(): MigrationFile[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8') }))
}

const doc201Rows = (reg: Registry) => [...reg.values()].filter((r) => /^doc201[._]/.test(r.key ?? ''))
const row = (reg: Registry, source: string, key: string) => reg.get(keyOf(source, key))

// ---------- the tests ----------

describe('registry replay parser (synthetic migrations)', () => {
  const ins = (extra = '') => `INSERT INTO public.notification_registry (source, key, label, description) VALUES
    ('personal', 'a.b', 'Label ''one''', 'It''s; here') ${extra};`

  it('first insert wins on DO NOTHING; DO UPDATE overwrites the listed columns', () => {
    const reg = replay([
      { name: '1.sql', sql: ins('ON CONFLICT (source, key) DO NOTHING') },
      { name: '2.sql', sql: `insert into notification_registry (source,key,label,description) values ('personal','a.b','Other','Other') on conflict (source, key) do nothing;` },
    ])
    expect(row(reg, 'personal', 'a.b')).toMatchObject({ label: "Label 'one'", description: "It's; here" })
    const reg2 = replay([
      { name: '1.sql', sql: ins('ON CONFLICT (source, key) DO NOTHING') },
      { name: '2.sql', sql: `INSERT INTO public.notification_registry (source,key,label,description) VALUES ('personal','a.b','New','Newer') ON CONFLICT (source, key) DO UPDATE SET label = EXCLUDED.label;` },
    ])
    expect(row(reg2, 'personal', 'a.b')).toMatchObject({ label: 'New', description: "It's; here" })
  })

  it('applies an UPDATE only while its text guard matches, and DELETE removes the row', () => {
    const upd = (from: string) => `UPDATE public.notification_registry SET label = 'Changed' WHERE source = 'personal' AND key = 'a.b' AND label = '${from}';`
    const reg = replay([{ name: '1.sql', sql: ins() }, { name: '2.sql', sql: upd('Not the text') + upd("Label ''one''") }])
    expect(row(reg, 'personal', 'a.b')?.label).toBe('Changed')
    const gone = replay([{ name: '1.sql', sql: ins() }, { name: '2.sql', sql: `DELETE FROM public.notification_registry WHERE source = 'personal' AND key = 'a.b';` }])
    expect(row(gone, 'personal', 'a.b')).toBeUndefined()
  })

  it('evaluates a description appended with || and ignores updates that cannot change the text', () => {
    const reg = replay([
      { name: '1.sql', sql: ins() },
      { name: '2.sql', sql: `UPDATE notification_registry SET audience = '[]'::jsonb, description = description || ' More.' WHERE source = 'personal' AND key IN ('a.b', 'x');` },
      { name: '3.sql', sql: `UPDATE notification_registry SET route_via_registry = true WHERE source = 'personal' AND some_other_col > 3;` },
    ])
    expect(row(reg, 'personal', 'a.b')?.description).toBe("It's; here More.")
  })

  it('fails, naming the file, on a text write it cannot parse', () => {
    expect(() => replay([{ name: '9_bad.sql', sql: `UPDATE public.notification_registry SET label = upper(label) WHERE source = 'personal';` }])).toThrow(/9_bad\.sql/)
    expect(() => replay([{ name: '9_bad.sql', sql: `UPDATE public.notification_registry SET label = 'x' WHERE source = 'personal' AND key ~ 'doc201';` }])).toThrow(/9_bad\.sql/)
    expect(() => replay([{ name: '9_bad.sql', sql: `INSERT INTO public.notification_registry (source, key, label) SELECT 'a', 'b', 'c';` }])).toThrow(/9_bad\.sql/)
    expect(() => replay([{ name: '9_bad.sql', sql: `DO $$ BEGIN UPDATE public.notification_registry SET label = 'x' WHERE true; END $$;` }])).toThrow(/9_bad\.sql/)
  })
})

describe('doc201 notification settings text in the replayed migrations', () => {
  const files = loadMigrations()

  it('the final registry has no "promise" in any doc201 label or description', () => {
    const rows = doc201Rows(replay(files))
    expect(rows.length).toBeGreaterThanOrEqual(6)
    const offenders = rows.filter((r) => NO_PROMISE.test(r.label ?? '') || NO_PROMISE.test(r.description ?? '')).map((r) => `${r.source}/${r.key}`)
    expect(offenders).toEqual([])
  })

  it('the six hard-copy rows exist with the 20261111160000 wording', () => {
    const reg = replay(files)
    for (const [source, key] of [
      ['personal', 'doc201.hard_copy_due_soon'], ['personal', 'doc201.hard_copy_due'], ['supervisor', 'doc201.hard_copy_due_soon'],
      ['supervisor', 'doc201.hard_copy_due'], ['supervisor', 'doc201.hard_copy_overdue'], ['admin', 'doc201.overdue_promises_digest'],
    ]) {
      expect(row(reg, source, key), `${source}/${key}`).toBeDefined()
    }
    expect(row(reg, 'supervisor', 'doc201.hard_copy_overdue')?.label).toBe('A hard copy is past its due date')
    expect(row(reg, 'personal', 'doc201.hard_copy_due_soon')?.description).toBe(
      'Reminds a guard that the paper copy of their document is due to be handed in tomorrow. Sent by the daily due-date sweep.',
    )
    expect(row(reg, 'admin', 'doc201.overdue_promises_digest')?.description).toMatch(/^Monday 08:00 \(PHT\): how many hard copies are past their due date/)
    // the key keeps its name (identifiers are never renamed)
    expect(row(reg, 'admin', 'doc201.overdue_promises_digest')?.key).toBe('doc201.overdue_promises_digest')
  })

  it('self-check: replayed only up to the seed migration, the same rows DO say "promise" (the rename is what fixes it)', () => {
    const seedIdx = files.findIndex((f) => f.name === SEED_FILE)
    expect(seedIdx).toBeGreaterThan(-1)
    const atSeed = replay(files.slice(0, seedIdx + 1))
    const offenders = doc201Rows(atSeed)
      .filter((r) => NO_PROMISE.test(r.label ?? '') || NO_PROMISE.test(r.description ?? ''))
      .map((r) => `${r.source}/${r.key}`)
      .sort()
    expect(offenders).toEqual([
      'admin/doc201.overdue_promises_digest',
      'personal/doc201.hard_copy_due',
      'personal/doc201.hard_copy_due_soon',
      'supervisor/doc201.hard_copy_due_soon',
      'supervisor/doc201.hard_copy_overdue',
    ])
  })
})
