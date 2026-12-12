import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseReferencedPairs, countArms } from '../lib/orphan-photo-ref-invariant.mjs'

// Issue #1503. 20261019121500 restates get_orphan_storage_paths with ONE intended change (decode before compare). The
// cleanup deletes, so "nothing else moved" is proved here against the previous migration's text, not eyeballed: undo the
// two edits and the result must equal the previous function byte for byte.
const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const PREV = readFileSync(p('../../supabase/migrations/20261009103000_orphan_cleanup_grace_8_days.sql'), 'utf8')
const NEXT = readFileSync(p('../../supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'), 'utf8')

const fnOf = (sql: string) => {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths')
  const endMark = '$function$;'
  const end = sql.indexOf(endMark, start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + endMark.length)
}
const PREV_FN = fnOf(PREV)
const NEXT_FN = fnOf(NEXT)

const DECODE_CTE = `  ),
  -- The raw suffix is kept (a URL stored unencoded still matches its object) AND its percent-decoded form is added:
  -- getPublicUrl() writes encodeURI(key), storage.objects.name is the raw key. Only ever adds referenced paths.
  referenced AS (
    SELECT path FROM referenced_raw
    UNION SELECT public.url_percent_decode(path) FROM referenced_raw WHERE position('%' IN path) > 0
  )
  SELECT
    o.name,
`

describe('get_orphan_storage_paths restated in 20261019121500', () => {
  it('is byte-identical to 20261009103000 once the two decode edits are undone', () => {
    const undone = NEXT_FN
      .split(DECODE_CTE).join('  )\n  SELECT\n    o.name,\n')
      .split('  WITH referenced_raw AS (\n').join('  WITH referenced AS (\n')
    expect(undone).toBe(PREV_FN)
  })

  it('the two edits each happen exactly once (the comparison above is not vacuous)', () => {
    expect(NEXT_FN.split(DECODE_CTE)).toHaveLength(2)
    expect(NEXT_FN.split('  WITH referenced_raw AS (\n')).toHaveLength(2)
    expect(NEXT_FN).not.toBe(PREV_FN)
  })

  it('keeps signature, SECURITY DEFINER, pinned search_path, 8-day grace and the join on the raw name', () => {
    expect(NEXT_FN).toContain('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000)')
    expect(NEXT_FN).toContain('SECURITY DEFINER')
    expect(NEXT_FN).toContain("SET search_path TO 'public', 'pg_temp'")
    expect(NEXT_FN).toContain("o.created_at < now() - INTERVAL '8 days'")
    expect(NEXT_FN).toContain('LEFT JOIN referenced r ON r.path = o.name')
  })

  it('still reads exactly the 46 columns the previous body read, in the same arms (invariant parser agrees)', () => {
    const before = parseReferencedPairs(PREV_FN)
    const after = parseReferencedPairs(NEXT_FN)
    expect(after).toHaveLength(46)
    expect(after).toEqual(before)
    const { seen, parsed } = countArms(NEXT_FN)
    expect(seen).toBe(parsed)
  })

  it('restates the grants after the function', () => {
    expect(NEXT).toContain('REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;')
    expect(NEXT).toContain('GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;')
  })

  it('the corrective UPDATE only clears photo_lost_at (never sets it) and only for a decoded match', () => {
    const updates = NEXT.slice(NEXT.indexOf('UPDATE public.guard_soundoffs g'))
    expect(updates.match(/SET photo_lost_at = NULL/g)).toHaveLength(2)
    expect(updates).not.toMatch(/photo_lost_at = now\(\)/)
    expect(updates.match(/public\.url_percent_decode\(regexp_replace\(/g)).toHaveLength(2)
  })
})
