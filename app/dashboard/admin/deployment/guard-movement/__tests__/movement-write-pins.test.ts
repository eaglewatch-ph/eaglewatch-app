import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { editablePatchColumns } from '@/lib/movements/edit-columns'

// #2900 PR 1: the movement edit / delete / extend writes are database functions. Two source pins keep that true.

const ROOT = path.resolve(__dirname, '../../../../../..')

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.') || e.name === '__tests__') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) sourceFiles(p, out)
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p)
  }
  return out
}

// A direct write to the table: `.from('guard_movement_reports')` straight into update / insert / delete / upsert.
const DIRECT_WRITE = /\.from\(\s*['"`]guard_movement_reports['"`]\s*\)\s*\.(update|insert|delete|upsert)\(/g

function directWriteSites(): string[] {
  const counts = new Map<string, number>()
  for (const dir of ['app', 'lib', 'components']) {
    for (const file of sourceFiles(path.join(ROOT, dir))) {
      const text = fs.readFileSync(file, 'utf8')
      for (const m of text.matchAll(DIRECT_WRITE)) {
        const key = `${path.relative(ROOT, file)} ${m[1]}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
  }
  return [...counts.entries()].map(([k, n]) => `${k} x${n}`).sort()
}

describe('direct writes to guard_movement_reports', () => {
  // Failure caught: a new direct table write added next to the database functions, which skips their Deployment-edit check, their column
  // allowlist and their locks; or a moved function that quietly kept its old write. Later PRs of #2900 move the rest and shrink this list.
  it('only the sites not yet moved remain, and none is in the five moved functions', () => {
    expect(directWriteSites()).toEqual([
      'lib/deployment-soundoff/sweep.ts update x4',
      'lib/ias/correction-actions.ts update x1',
    ])
    const actions = fs.readFileSync(path.join(ROOT, 'app/dashboard/admin/deployment/guard-movement/actions.ts'), 'utf8')
    expect(actions.match(DIRECT_WRITE)).toBeNull()
  })
})

describe('gm_edit_movement allowlist', () => {
  // Failure caught: a column the edit actions can send that the function's allowlist refuses (every edit of that form fails with a
  // refusal), or an allowlisted column the app never sends (an open door nobody uses). Both directions must be equal.
  it('equals the columns the edit actions can put in the patch', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20270122110400_gm_edit_movement_linked_order.sql'), 'utf8')
    const marker = sql.indexOf('-- gm_edit_movement allowlist:')
    expect(marker).toBeGreaterThanOrEqual(0)
    const array = /ARRAY\s*\[([^\]]*)\]/.exec(sql.slice(marker))
    expect(array).not.toBeNull()
    const inSql = [...array![1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort()
    expect(new Set(inSql).size).toBe(inSql.length)
    expect(inSql).toEqual(editablePatchColumns())
  })

  // Failure caught (silent data loss): a column added to the allowlist (the pin above forces it in) but not to the hand-written UPDATE: the key
  // passes the check, the reply lists it as changed, the action answers ok and audits it, and the editor's value is discarded.
  it('every allowlisted column is written by the UPDATE', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20270122110400_gm_edit_movement_linked_order.sql'), 'utf8')
    const from = sql.indexOf('UPDATE public.guard_movement_reports SET')
    const update = sql.slice(from, sql.indexOf('WHERE id = p_id', from))
    for (const col of editablePatchColumns()) {
      expect(update, col).toContain(`${col} = CASE WHEN v_patch ? '${col}'`)
    }
  })

  // Failure caught: the function's editable-type list drifting from the types the report editor offers (a type the app refuses, such as the
  // day-off types only a request creates, reachable by a direct call; or an offered type refused with type_not_editable).
  it('the editable movement types equal the report editor\'s ALL_MOVEMENT_TYPES', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20270122110400_gm_edit_movement_linked_order.sql'), 'utf8')
    const marker = sql.indexOf('c_types constant text[]')
    expect(marker).toBeGreaterThanOrEqual(0)
    const inSql = [...(/ARRAY\s*\[([^\]]*)\]/.exec(sql.slice(marker))![1]).matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort()
    const actions = fs.readFileSync(path.join(ROOT, 'app/dashboard/admin/deployment/guard-movement/actions.ts'), 'utf8')
    const decl = /const ALL_MOVEMENT_TYPES = \[([^\]]*)\]/.exec(actions)
    expect(decl).not.toBeNull()
    const inApp = [...decl![1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort()
    expect(inApp.length).toBeGreaterThan(10)
    expect(inSql).toEqual(inApp)
  })
})
