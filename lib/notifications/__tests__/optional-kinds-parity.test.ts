import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'

const DIR = join(process.cwd(), 'supabase', 'migrations')

function latestSqlList(): string[] {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.sql') && readFileSync(join(DIR, f), 'utf8').includes('FUNCTION public.optional_notification_kinds')).sort()
  expect(files.length).toBeGreaterThan(0)
  const sql = readFileSync(join(DIR, files[files.length - 1]), 'utf8')
  const body = sql.match(/optional_notification_kinds\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/)
  expect(body, 'ARRAY[...]::text[] body not found').toBeTruthy()
  return [...body![1].matchAll(/'([^']+)'/g)].map((m) => m[1])
}

describe('public.optional_notification_kinds() parity', () => {
  it('equals OPTIONAL_NOTIFICATIONS exactly (no kind missing, none extra, no duplicates)', () => {
    const sql = latestSqlList()
    expect(new Set(sql).size).toBe(sql.length)
    expect([...sql].sort()).toEqual([...OPTIONAL_NOTIFICATIONS].sort())
  })
})
