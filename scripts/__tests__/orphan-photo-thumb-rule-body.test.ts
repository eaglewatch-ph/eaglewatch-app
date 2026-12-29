import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseReferencedPairs, countArms } from '../lib/orphan-photo-ref-invariant.mjs'

// PR #1533 part B. 20261019122000 restates get_orphan_storage_paths with ONE intended change (the thumbnail rule: a
// `<k>.thumb.jpg` is referenced iff `<k>` is). The cleanup deletes, so "nothing else moved" is proved against the previous
// migration's text: undo the two edits and the function must equal 20261019121500's byte for byte.
const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const PREV = readFileSync(p('../../supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'), 'utf8')
const NEXT = readFileSync(p('../../supabase/migrations/20261019122000_photo_thumbnails.sql'), 'utf8')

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

const JOIN_EDIT = `  -- 20261019122000 (part B): a thumbnail \`<k>.thumb.jpg\` is referenced iff its original \`<k>\` is (storage_refs_among carries the same rule).
  LEFT JOIN referenced rt ON o.name LIKE '%.thumb.jpg' AND rt.path = left(o.name, -10)
`
const WHERE_EDIT = '    AND rt.path IS NULL\n'

describe('get_orphan_storage_paths restated in 20261019122000', () => {
  it('is byte-identical to 20261019121500 once the thumbnail edits are undone', () => {
    const undone = NEXT_FN.split(JOIN_EDIT).join('').split(WHERE_EDIT).join('')
    expect(undone).toBe(PREV_FN)
  })

  it('the two edits each happen exactly once (the comparison above is not vacuous)', () => {
    expect(NEXT_FN.split(JOIN_EDIT)).toHaveLength(2)
    expect(NEXT_FN.split(WHERE_EDIT)).toHaveLength(2)
    expect(NEXT_FN).not.toBe(PREV_FN)
  })

  it('keeps signature, SECURITY DEFINER, pinned search_path, 8-day grace, the decode and the raw-name join', () => {
    expect(NEXT_FN).toContain('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000)')
    expect(NEXT_FN).toContain('SECURITY DEFINER')
    expect(NEXT_FN).toContain("SET search_path TO 'public', 'pg_temp'")
    expect(NEXT_FN).toContain("o.created_at < now() - INTERVAL '8 days'")
    expect(NEXT_FN).toContain('LEFT JOIN referenced r ON r.path = o.name')
    expect(NEXT_FN).toContain('public.url_percent_decode(path)')
  })

  it('still reads exactly the 46 columns, in the same arms (invariant parser agrees)', () => {
    const after = parseReferencedPairs(NEXT_FN)
    expect(after).toHaveLength(46)
    expect(after).toEqual(parseReferencedPairs(PREV_FN))
    const { seen, parsed } = countArms(NEXT_FN)
    expect(seen).toBe(parsed)
  })

  it('restates the grants after the function', () => {
    expect(NEXT).toContain('REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;')
    expect(NEXT).toContain('GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;')
  })
})

// 20270314100000 restates it once more, adding the app link form and the query / fragment cut to the referenced paths only. Same proof: an arm altered on the way through
// would make the clean-up delete photos in use.
const LINK_NEXT_FN = fnOf(readFileSync(p('../../supabase/migrations/20270314100000_media_link_cleanup.sql'), 'utf8'))
const LINK_EDIT = /    -- 20270314100000: [^\n]*\n    UNION SELECT regexp_replace\(path, [\s\S]*?FROM referenced_cut WHERE position\('%' IN cut\) > 0\n/
const CUT_CTE = /  -- 20270314100000: [^\n]*\n  referenced_cut AS \(\n[\s\S]*?\n  \),\n/

describe('get_orphan_storage_paths restated in 20270314100000', () => {
  it('is byte-identical to 20261019122000 once the added link paths are undone', () => {
    expect(LINK_NEXT_FN).toMatch(LINK_EDIT)
    expect(LINK_NEXT_FN).toMatch(CUT_CTE)
    expect(LINK_NEXT_FN.replace(LINK_EDIT, '').replace(CUT_CTE, '')).toBe(NEXT_FN)
  })
})
