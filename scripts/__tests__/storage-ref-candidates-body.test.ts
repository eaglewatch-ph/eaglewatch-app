import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #2295 (R1-F1). The scan pre-filter of 20261215100000_storage_claim_hardening.sql skips a reference row unless it holds a percent sign or shares its last
// path segment with a looked-up name. That is safe only while public.storage_ref_candidates(text, text) maps a reference without a percent sign to exactly one
// name that is a suffix of it (start of string or right after a slash): the body of 20261019121900_storage_retirements.sql. If a later migration redefines
// the function, an object that is still referenced can look unreferenced and the orphan / retention claim deletes it. The migration pins the live body by md5
// (guard + postcondition); this test fails earlier, in CI, when any later migration touches the function at all.
const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url))
const DEFINING = '20261019121900_storage_retirements.sql'
const PINNED_MD5 = '77a06ad4f08bcb045e64285401a56540'
const HARDENING = '20261215100000_storage_claim_hardening.sql'
const TOUCH = /\b(?:CREATE(?:\s+OR\s+REPLACE)?|DROP|ALTER)\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?storage_ref_candidates"?\s*\(/i

const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
const read = (f: string) => readFileSync(DIR + f, 'utf8')

describe('public.storage_ref_candidates stays the body the scan pre-filter was proved for', () => {
  it('no migration after 20261019121900 creates, replaces, alters or drops it', () => {
    const touching = files.filter((f) => f > DEFINING && TOUCH.test(read(f)))
    expect(
      touching,
      `${touching.join(', ')} change(s) public.storage_ref_candidates. The scan pre-filter in ${HARDENING} (header: "THE PROOF HOLDS FOR THIS BODY") is proved only for the body of ${DEFINING}: re-prove the pre-filter, then update the md5 guard and postcondition in that file's successor, before changing this function.`,
    ).toEqual([])
  })

  it('the defining migration still defines it, and its body is the md5 the hardening migration pins (the check above is not vacuous)', () => {
    const sql = read(DEFINING)
    const start = sql.search(TOUCH)
    expect(start).toBeGreaterThanOrEqual(0)
    const open = sql.indexOf('$function$', start) + '$function$'.length
    const body = sql.slice(open, sql.indexOf('$function$', open))
    expect(createHash('md5').update(body).digest('hex')).toBe(PINNED_MD5)
    expect(read(HARDENING).split(PINNED_MD5).length - 1).toBeGreaterThanOrEqual(2)   // guard + postcondition
  })
})
