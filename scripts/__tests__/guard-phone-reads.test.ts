import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { extractSelects } from '../lib/postgrest-embeds.mjs'

// Guard phone columns are closed to column SELECT for `authenticated` (migration F2). A session-client read or a
// `.select()` that returns a phone (explicit, `*`, or an argument-free RETURNING *) on the three tables would 42501.
// Phones are read ONLY through lib/manpower/guard-phones.ts (the gated RPCs).

const TABLES = new Set(['branch_guard_slots', 'temp_out_guards', 'guard_slot_history'])
const PHONE = /guard_phone|old_guard_phone|new_guard_phone/
const MUTATORS = new Set(['insert', 'update', 'delete', 'upsert'])
// PostgREST filter builders: a phone column named in one is a WHERE on a closed column (42501, exactly like a SELECT of one).
const FILTERS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'or', 'and', 'not', 'match', 'filter', 'contains', 'order'])
const TABLE_NAMES = 'branch_guard_slots|temp_out_guards|guard_slot_history'
// `branch_guard_slots(…)`, `alias:temp_out_guards!fk(…)`, `guard_slot_history!inner(…)` inside ANY select string: an embed hands back the child's columns.
const EMBED = new RegExp(`\\b(?:${TABLE_NAMES})\\s*(?:![\\w.]+\\s*)*\\(`)
// A phone column of one of the three tables named from ANOTHER table's chain (an embedded filter such as 'temp_out_guards.guard_phone').
const QUALIFIED_PHONE = new RegExp(`\\b(?:${TABLE_NAMES})\\.(?:old_|new_)?guard_phone\\b`)

interface Hit { line: number; why: string }

/** Every call chain rooted at `.from('<phone table>')`: reports phone/`*` selects, argument-free selects and upserts. */
export function scanSource(text: string, fileName = 'x.ts'): Hit[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const hits: Hit[] = []
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const argText = node.arguments.map((a) => a.getText(sf)).join(' ')
      // (a) an embed of a phone table inside any .select() string, whatever table the chain starts at
      if (method === 'select' && node.arguments[0] && EMBED.test(node.arguments[0].getText(sf))) {
        hits.push({ line: lineOf(node), why: `embed of a phone table in a select string: ${node.arguments[0].getText(sf).slice(0, 60)}` })
      }
      // (b) a table-qualified phone column in any filter / order call
      if (FILTERS.has(method) && QUALIFIED_PHONE.test(argText)) {
        hits.push({ line: lineOf(node), why: `table-qualified phone column in .${method}(): ${argText.slice(0, 60)}` })
      }
      // (d) a realtime subscription delivers whole rows, phones included, whatever the column grants say
      if (method === 'on' && /postgres_changes/.test(argText) && new RegExp(TABLE_NAMES).test(argText)) {
        hits.push({ line: lineOf(node), why: `postgres_changes subscription on a phone table: ${argText.slice(0, 60)}` })
      }
      // walk DOWN the receiver chain collecting method names until `.from('<t>')`
      const methods: { name: string; call: ts.CallExpression }[] = []
      let cur: ts.Expression = node
      let table: string | null = null
      for (;;) {
        while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression
        if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) break
        const name = cur.expression.name.text
        methods.push({ name, call: cur })
        if (name === 'from') {
          const a = cur.arguments[0]
          if (a && ts.isStringLiteralLike(a)) table = a.text
          break
        }
        cur = cur.expression.expression
      }
      // only inspect from the OUTERMOST call of a chain (the visit reaches inner calls too; dedupe by line+why below)
      if (table && TABLES.has(table)) {
        const ordered = methods.reverse() // from(...) first
        let mutated = false
        for (const m of ordered) {
          if (MUTATORS.has(m.name)) mutated = true
          if (FILTERS.has(m.name) && PHONE.test(m.call.arguments.map((a) => a.getText(sf)).join(' '))) {
            hits.push({ line: lineOf(m.call), why: `phone column in .${m.name}() on ${table}: ${m.call.arguments.map((a) => a.getText(sf)).join(' ').slice(0, 60)}` })
          }
          if (m.name === 'upsert') hits.push({ line: lineOf(m.call), why: `upsert on ${table}` })
          if (m.name === 'select') {
            const arg = m.call.arguments[0]
            if (!arg) hits.push({ line: lineOf(m.call), why: `argument-free select() on ${table}${mutated ? ' (implicit RETURNING *)' : ''}` })
            else if (ts.isStringLiteralLike(arg) && (PHONE.test(arg.text) || /(^|,)\s*\*\s*(,|$)/.test(arg.text))) {
              hits.push({ line: lineOf(m.call), why: `select of a phone column or * on ${table}: ${arg.text.slice(0, 60)}` })
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  const seen = new Set<string>()
  return hits.filter((h) => { const k = `${h.line}:${h.why}`; if (seen.has(k)) return false; seen.add(k); return true })
}

describe('unresolved-chain negative fixtures (rule c)', () => {
  it('the extractor reports a variable table, and a non-literal select on a phone table', () => {
    expect(extractSelects(`sb.from(t).select('id')`).unresolved).toHaveLength(1)
    expect(extractSelects(`sb.from('temp_out_guards').select(cols)`).unresolved).toMatchObject([{ table: 'temp_out_guards' }])
    expect(extractSelects(`sb.from('detachments').select('id')`).unresolved).toHaveLength(0)
  })
})

describe('scanSource negative fixtures (the scan must catch these)', () => {
  const bad = (src: string) => scanSource(src).length > 0
  it('reports an implicit RETURNING * and an argument-free read', () => {
    expect(bad(`sb.from('branch_guard_slots').insert(x).select()`)).toBe(true)
    expect(bad(`sb.from('temp_out_guards').update(x).eq('id', 1).select()`)).toBe(true)
    expect(bad(`sb.from('guard_slot_history').delete().eq('id', 1).select()`)).toBe(true)
    expect(bad(`sb.from('branch_guard_slots').select()`)).toBe(true)
  })
  it('reports a phone / star select and an upsert', () => {
    expect(bad(`sb.from('temp_out_guards').select('id, guard_phone')`)).toBe(true)
    expect(bad(`sb.from('temp_out_guards').select('*, detachments(name)')`)).toBe(true)
    expect(bad(`sb.from('guard_slot_history').select('id, old_guard_phone')`)).toBe(true)
    expect(bad(`sb.from('branch_guard_slots').upsert(x)`)).toBe(true)
  })
  it('(a) reports an embed of a phone table in a select string from ANY table (plain, aliased, hinted, inner, template)', () => {
    expect(bad(`sb.from('detachments').select('id, branch_guard_slots(guard_name)')`)).toBe(true)
    expect(bad(`sb.from('detachments').select('id, slots:branch_guard_slots!detachment_id(slot_number)')`)).toBe(true)
    expect(bad(`sb.from('employees').select('id, temp_out_guards!inner(id)')`)).toBe(true)
    expect(bad('sb.from(t).select(`id, guard_slot_history(${cols})`)')).toBe(true)
    expect(bad(`sb.from('detachments').select('id, name')`)).toBe(false)
  })
  it('(b) reports a phone column in a filter / order call on a phone table, or table-qualified on another chain', () => {
    expect(bad(`sb.from('branch_guard_slots').select('id').eq('guard_phone', x)`)).toBe(true)
    expect(bad(`sb.from('temp_out_guards').select('id').or('guard_phone.ilike.%1%,guard_name.eq.a')`)).toBe(true)
    expect(bad(`sb.from('guard_slot_history').select('id').in('old_guard_phone', xs)`)).toBe(true)
    expect(bad(`sb.from('temp_out_guards').select('id').match({ guard_phone: x })`)).toBe(true)
    expect(bad(`sb.from('temp_out_guards').select('id').order('new_guard_phone')`)).toBe(true)
    expect(bad(`sb.from('detachments').select('id').eq('branch_guard_slots.guard_phone', x)`)).toBe(true)
    expect(bad(`sb.from('branch_guard_slots').select('id').eq('guard_name', x)`)).toBe(false)
  })
  it('(d) reports a postgres_changes subscription on a phone table', () => {
    expect(bad(`ch.on('postgres_changes', { event: '*', schema: 'public', table: 'branch_guard_slots' }, cb)`)).toBe(true)
    expect(bad(`ch.on('postgres_changes', { event: '*', schema: 'public', table: 'guard_soundoffs' }, cb)`)).toBe(false)
  })
  it('does not report a bare delete, an id select, or another table', () => {
    expect(bad(`sb.from('temp_out_guards').delete().eq('id', 1)`)).toBe(false)
    expect(bad(`sb.from('temp_out_guards').update(x).eq('id', 1).select('id')`)).toBe(false)
    expect(bad(`sb.from('employees').select('*')`)).toBe(false)
    expect(bad(`sb.from('branch_guard_slots').select('detachment_id, slot_number, guard_name, employee_id')`)).toBe(false)
  })
})

// These cases walk every source file under app/lib/components/hooks (case (c) runs the
// extractor on all of them): ~3 s locally, 13-18 s on GitHub-hosted runners, so the
// default 15 s limit flaked (#2577). The time grows with the tree, not with a bug.
describe('app / lib / components / hooks never read a guard phone column from the three tables', { timeout: 60_000 }, () => {
  const files = execFileSync('git', ['ls-files', 'app', 'lib', 'components', 'hooks'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(ts|tsx)$/.test(f) && !/(__tests__|\.test\.|\.spec\.)/.test(f))

  it('census: the scan sees a plausible number of sources and the known phone-table chains', () => {
    expect(files.length).toBeGreaterThan(500)
    const withTables = files.filter((f) => /from\('(branch_guard_slots|temp_out_guards|guard_slot_history)'\)/.test(readFileSync(f, 'utf8')))
    expect(withTables.length).toBeGreaterThanOrEqual(10)
  })

  it('no phone-column / star / argument-free select, and no upsert, on branch_guard_slots, temp_out_guards, guard_slot_history', () => {
    const problems: string[] = []
    for (const f of files) {
      const text = readFileSync(f, 'utf8')
      if (!/branch_guard_slots|temp_out_guards|guard_slot_history/.test(text)) continue
      for (const h of scanSource(text, f)) problems.push(`${f}:${h.line} ${h.why}`)
      // literal selects through the repo's own extractor (embeds included)
      for (const s of extractSelects(text, f).found as { table: string; select: string; line: number }[]) {
        if (TABLES.has(s.table) && (PHONE.test(s.select) || /(^|,)\s*\*\s*(,|$)/.test(s.select))) problems.push(`${f}:${s.line} extractor: ${s.table} select ${s.select.slice(0, 50)}`)
      }
    }
    expect(Array.from(new Set(problems))).toEqual([])
  })

  it('(c) no chain the extractor cannot resolve could name a phone table: no non-literal select on one, no non-literal .from(x) in a file that mentions one', () => {
    const problems: string[] = []
    for (const f of files) {
      const text = readFileSync(f, 'utf8')
      const mentions = new RegExp(TABLE_NAMES).test(text)
      for (const u of extractSelects(text, f).unresolved as { table: string | null; line: number; reason: string }[]) {
        if ((u.table && TABLES.has(u.table)) || (u.table === null && mentions)) problems.push(`${f}:${u.line} unresolved: ${u.table ?? '.from(<variable>)'} (${u.reason})`)
      }
    }
    expect(problems).toEqual([])
  })
})
