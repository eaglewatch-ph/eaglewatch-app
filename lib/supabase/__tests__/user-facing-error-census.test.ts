// Census of every custom SQLSTATE the migrations raise (ruling R1). `userFacingDbError` passes a message through
// only for P0001 and APP_CODE; a NEW custom `ERRCODE = 'XXXXX'` would otherwise be silently redacted (or, worse,
// assumed to pass through). Each custom code found in supabase/migrations must be either matched by APP_CODE
// (its text is meant for the user) or listed in REDACTED_CUSTOM_CODES with a comment saying why it is not.
import { describe, it, expect, vi } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))

import { APP_CODE, MAPPED_CUSTOM_CODES, REDACTED_CUSTOM_CODES } from '../user-facing-error'

const MIGRATIONS = join(process.cwd(), 'supabase', 'migrations')
// Standard SQLSTATE classes that start with a letter: F0 (config file), HV (FDW), P0 (PL/pgSQL), XX (internal).
const STANDARD_LETTER_CLASS = /^(F0|HV|P0|XX)/

// `USING ERRCODE = 'SG404'` in any letter case (`using errcode = …`, `ERRCODE := …`), and `RAISE SQLSTATE 'SG404'`.
const CODE_SPELLING = /(?:ERRCODE\s*:?=\s*|SQLSTATE\s+)'([A-Z0-9]{5})'/gi

/** The custom (app-defined) SQLSTATEs a chunk of migration SQL raises. */
export function customCodesIn(sql: string): string[] {
  const out: string[] = []
  for (const m of sql.matchAll(CODE_SPELLING)) {
    const code = m[1].toUpperCase()
    if (!/^[A-Z]/.test(code) || STANDARD_LETTER_CLASS.test(code)) continue
    out.push(code)
  }
  return out
}

function customCodesInMigrations(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
    const sql = readFileSync(join(MIGRATIONS, file), 'utf8')
    for (const code of customCodesIn(sql)) found.set(code, [...(found.get(code) ?? []), file])
  }
  return found
}

describe('customCodesIn — the spellings the census must see', () => {
  it('finds a code whatever the keyword case and with either assignment or SQLSTATE form', () => {
    const sql = [
      "RAISE EXCEPTION 'a' USING ERRCODE = 'SG111';",
      "raise exception 'b' using errcode = 'SG222';",
      "RAISE EXCEPTION 'c' USING errcode:='SG333';",
      "RAISE EXCEPTION 'd' USING ERRCODE := 'EWT44';",
      "RAISE SQLSTATE 'SG555' USING MESSAGE = 'e';",
      "raise sqlstate 'SG666';",
    ].join('\n')
    expect(customCodesIn(sql)).toEqual(['SG111', 'SG222', 'SG333', 'EWT44', 'SG555', 'SG666'])
  })
  it('still ignores standard codes in every spelling', () => {
    expect(customCodesIn("USING ERRCODE = '22023'; using errcode = 'P0002'; WHEN SQLSTATE '23505' THEN; raise sqlstate 'XX000'")).toEqual([])
  })
})

describe('custom SQLSTATE census', () => {
  const codes = customCodesInMigrations()

  it('finds the custom codes the app is known to raise (the scan is not blind)', () => {
    for (const known of ['EWT01', 'EWT02', 'EWT03', 'EWT04', 'SG404', 'SG409', 'SG422']) expect(codes.has(known)).toBe(true)
  })

  it('does not treat standard SQLSTATEs as custom', () => {
    for (const standard of ['22023', '42501', 'P0002', '40001', '23505', 'P0001']) expect(codes.has(standard)).toBe(false)
  })

  it('every custom ERRCODE in supabase/migrations is matched by APP_CODE or listed in REDACTED_CUSTOM_CODES / MAPPED_CUSTOM_CODES', () => {
    const unclassified = [...codes.entries()]
      .filter(([code]) => !APP_CODE.test(code) && !REDACTED_CUSTOM_CODES.has(code) && !MAPPED_CUSTOM_CODES.has(code))
      .map(([code, files]) => `${code} (${[...new Set(files)].join(', ')})`)
    expect(unclassified, 'classify each new custom code in lib/supabase/user-facing-error.ts').toEqual([])
  })

  it('a code listed in REDACTED_CUSTOM_CODES or MAPPED_CUSTOM_CODES is not also matched by APP_CODE (contradictory)', () => {
    for (const code of [...REDACTED_CUSTOM_CODES, ...MAPPED_CUSTOM_CODES]) expect(APP_CODE.test(code)).toBe(false)
  })
})
