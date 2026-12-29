import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #2295 (R1-F1). The scan pre-filter of 20261215100000_storage_claim_hardening.sql skips a reference row unless it holds a percent sign or shares its last
// path segment with a looked-up name. That is safe only while public.storage_ref_candidates(text, text) maps a reference without a percent sign to exactly one
// name that is a suffix of it (start of string or right after a slash). 20270314100000_media_link_cleanup.sql redefined it (the app link form) and restates
// that proof for its own body, together with the three scans that carry the pre-filter. If a later migration redefines any of them, an object that is still referenced can look unreferenced and the orphan /
// retention claim deletes it. The migration pins the live body by md5 (guard + postcondition); this test fails earlier, in CI, when any later migration
// touches one of them at all.
const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const FIRST = '20261019121900_storage_retirements.sql'
const FIRST_MD5 = '77a06ad4f08bcb045e64285401a56540'
const DEFINING = '20270314100000_media_link_cleanup.sql'
const PINNED_MD5 = 'f16a15dd093e26f4ce2619f3b3c1188e'
// The scans that skip a reference before storage_ref_candidates sees it: md5 of the body DEFINING writes, and how often it lets ? and # through.
const SCANS = [
  { fn: 'storage_refs_among', md5: 'a7003d149947bb8f8a8d8bb63956bb2c', marks: ["position(''?'' IN s.ref) > 0 OR position(''#'' IN s.ref) > 0", 1] },
  { fn: 'selfie_retention_eligible', md5: '3686b7e5043a80818434431225400007', marks: ["position('?' IN u.photo_url) > 0 OR position('#' IN u.photo_url) > 0", 1] },
  { fn: 'selfie_retention_mark', md5: 'a8d46fb9d32fbd72c6bbcdb7563acc71', marks: ["position('?' IN t.photo_url) > 0 OR position('#' IN t.photo_url) > 0", 3] },
] as const
const HARDENING = '20261215100000_storage_claim_hardening.sql'
const PREFILTER = '20270128100300_selfie_retention_mark_prefilter.sql'
const touches = (fn: string) => new RegExp(`\\b(?:CREATE(?:\\s+OR\\s+REPLACE)?|DROP|ALTER)\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?(?:public\\.)?"?${fn}"?\\s*\\(`, 'i')
const TOUCH = touches('storage_ref_candidates')

const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const read = (f: string) => readFileSync(DIR + f, 'utf8')
const bodyOf = (f: string, fn = 'storage_ref_candidates') => {
  const sql = read(f)
  const start = sql.search(touches(fn))
  expect(start).toBeGreaterThanOrEqual(0)
  const open = sql.indexOf('$function$', start) + '$function$'.length
  return sql.slice(open, sql.indexOf('$function$', open))
}
const md5 = (text: string) => createHash('md5').update(text).digest('hex')
const times = (f: string, needle: string) => read(f).split(needle).length - 1

describe('public.storage_ref_candidates stays the body the scan pre-filter was proved for', () => {
  it('no migration but 20270314100000 creates, replaces, alters or drops it after 20261019121900', () => {
    const touching = files.filter((f) => f > FIRST && f !== DEFINING && TOUCH.test(read(f)))
    expect(
      touching,
      `${touching.join(', ')} change(s) public.storage_ref_candidates. The scan pre-filter in ${HARDENING} is proved only for the body of ${DEFINING} (its header: "THE SCAN PRE-FILTER PROOF"): re-prove the pre-filter, then update the md5 guard and postcondition in your migration, before changing this function.`,
    ).toEqual([])
  })

  it('the defining migration pins the md5 of its own body in its guard and postcondition (the check above is not vacuous)', () => {
    expect(md5(bodyOf(DEFINING))).toBe(PINNED_MD5)
    expect(times(DEFINING, PINNED_MD5)).toBeGreaterThanOrEqual(2)
  })

  it('differs from the first body only by the three marked additions (the branches the proof rests on are untouched)', () => {
    const additions = [
      /  ELSIF p_ref ~ '\^\(\?:https\?:\/\/\[\^\/\]\+\)\?\/media\/[\s\S]*?    v_path := v_m\[2\];\n/,
      /    -- 20270314100000: a bare path of a videos column[^\n]*\n    IF p_default_bucket = 'videos' THEN\n[^\n]*\n    END IF;\n/,
      /  -- 20270314100000: the same object is served[^\n]*\n  IF position\('\?' IN v_path\)[\s\S]*?\n  END IF;\n(?=END;)/,
    ]
    let rest = bodyOf(DEFINING)
    for (const addition of additions) {
      expect(rest).toMatch(addition)
      rest = rest.replace(addition, '')
    }
    expect(rest).toBe(bodyOf(FIRST))
  })

  // Failure caught: a later migration restates a scan without the ? / # condition, so a row naming a photo with a query is never read.
  it.each(SCANS)('$fn keeps the widened pre-filter: no later migration touches it', ({ fn, md5: want, marks: [mark, count] }) => {
    expect(files.filter((f) => f > DEFINING && touches(fn).test(read(f)))).toEqual([])
    const body = bodyOf(DEFINING, fn)
    expect(md5(body)).toBe(want)
    expect(body.split(mark)).toHaveLength(count + 1)
    expect(times(DEFINING, want)).toBeGreaterThanOrEqual(2)
  })

  it('the two older pins still name the first body, which a replay has in place when they run', () => {
    expect(md5(bodyOf(FIRST))).toBe(FIRST_MD5)
    expect(times(HARDENING, FIRST_MD5)).toBeGreaterThanOrEqual(2)
    expect(times(PREFILTER, FIRST_MD5)).toBeGreaterThanOrEqual(1)
  })
})
