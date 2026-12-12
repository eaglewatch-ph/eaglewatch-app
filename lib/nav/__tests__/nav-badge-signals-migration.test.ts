// Drift guard between the SQL status set in the nav_badge_signals migration and the TypeScript constant the
// out-guards badge COUNT is computed from (lib/employee-statuses.ts). If they diverge, the trigger either
// misses a flip that changes the count (a frozen badge) or signals on a status the count ignores.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'

const DIR = join(process.cwd(), 'supabase', 'migrations')
const files = readdirSync(DIR).filter((f) => f.endsWith('_nav_badge_signals.sql'))
const sql = readFileSync(join(DIR, files[0] ?? ''), 'utf8')

/** The string literals inside the first `array[ … ]` of the named function's body. */
function statusListOf(fn: string): string[] {
  const start = sql.indexOf(`function public.${fn}(`)
  expect(start, `${fn} must be defined in the migration`).toBeGreaterThan(-1)
  const body = sql.slice(start, sql.indexOf('$$;', sql.indexOf('$$', start) + 2))
  const arr = /array\s*\[([^\]]*)\]/i.exec(body)
  expect(arr, `${fn} must contain an array[...] literal`).not.toBeNull()
  return [...arr![1].matchAll(/'([^']+)'/g)].map((m) => m[1])
}

describe('nav_badge_signals migration', () => {
  it('exists exactly once', () => {
    expect(files).toHaveLength(1)
  })

  it('is_out_guard_status() lists exactly EMPLOYEE_OUT_GUARD_TRACKER_STATUSES', () => {
    const inSql = statusListOf('is_out_guard_status')
    expect(new Set(inSql).size).toBe(inSql.length) // no duplicates
    expect([...inSql].sort()).toEqual([...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES].sort())
  })

  it('has exactly the six signal triggers its header tells the owner to drop for a database rollback', () => {
    const created = [...sql.matchAll(/^create trigger (nav_badge_signals_\w+)\s+after (insert|update|delete) on public\.(profiles|employees)/gim)]
      .map((m) => `${m[1]} on public.${m[3]}`)
    const dropped = [...sql.matchAll(/^--\s+drop trigger if exists (nav_badge_signals_\w+)\s+on public\.(profiles|employees);/gim)]
      .map((m) => `${m[1]} on public.${m[2]}`)
    expect(created).toHaveLength(6)
    expect([...dropped].sort()).toEqual([...created].sort())
  })

  it('leaves profiles in the supabase_realtime publication (the drop is a separate later migration)', () => {
    expect(sql).not.toMatch(/alter publication supabase_realtime\s+drop\s+table\s+public\.profiles/i)
    expect(sql).toMatch(/alter publication supabase_realtime add table public\.nav_badge_signals/i)
  })

  it('keys the feed with the same two keys the badge subscribes to', () => {
    expect(sql).toMatch(/check \(key in \('pendingUsers', 'outGuards'\)\)/)
  })
})
