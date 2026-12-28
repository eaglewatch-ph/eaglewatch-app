import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #2295 (R1-F1). The scan pre-filter of 20261215100000_storage_claim_hardening.sql skips a reference row unless it holds a percent sign or shares its last
// path segment with a looked-up name. That is safe only while public.storage_ref_candidates(text, text) maps a reference without a percent sign to exactly one
// name that is a suffix of it (start of string or right after a slash). 20270314100000_media_link_cleanup.sql redefined it (the app link form) and restates
// that proof for its own body. If a later migration redefines the function, an object that is still referenced can look unreferenced and the orphan /
// retention claim deletes it. The migration pins the live body by md5 (guard + postcondition); this test fails earlier, in CI, when any later migration
// touches the function at all.
const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const FIRST = '20261019121900_storage_retirements.sql'
const FIRST_MD5 = '77a06ad4f08bcb045e64285401a56540'
const DEFINING = '20270314100000_media_link_cleanup.sql'
const PINNED_MD5 = 'f6f45fa9dc0c86ef574a08ccefd2f981'
const HARDENING = '20261215100000_storage_claim_hardening.sql'
const PREFILTER = '20270128100300_selfie_retention_mark_prefilter.sql'
const TOUCH = /\b(?:CREATE(?:\s+OR\s+REPLACE)?|DROP|ALTER)\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?storage_ref_candidates"?\s*\(/i

const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const read = (f: string) => readFileSync(DIR + f, 'utf8')
const bodyOf = (f: string) => {
  const sql = read(f)
  const start = sql.search(TOUCH)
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

  it('differs from the first body only by the app link branch (the other branches the proof rests on are untouched)', () => {
    const branch = /  ELSIF p_ref ~ '\^\(\?:https\?:\/\/\[\^\/\]\+\)\?\/media\/[\s\S]*?    v_path := v_m\[2\];\n/
    expect(bodyOf(DEFINING)).toMatch(branch)
    expect(bodyOf(DEFINING).replace(branch, '')).toBe(bodyOf(FIRST))
  })

  it('the two older pins still name the first body, which a replay has in place when they run', () => {
    expect(md5(bodyOf(FIRST))).toBe(FIRST_MD5)
    expect(times(HARDENING, FIRST_MD5)).toBeGreaterThanOrEqual(2)
    expect(times(PREFILTER, FIRST_MD5)).toBeGreaterThanOrEqual(1)
  })
})
