import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../../..')
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
// Comments may MENTION the forbidden things; only code counts.
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const DIR = 'lib/sa-payroll/corrections'
const CLIENT_SAFE = ['request-state.ts', 'request-input.ts', 'request-messages.ts', 'sa-wording.ts', 'revalidate-paths.ts', 'reviewer-change.ts', 'sa-preview.ts', 'waiting-signal.ts'].map((f) => `${DIR}/${f}`)
const SERVER_ONLY = [`${DIR}/pending.ts`, `${DIR}/applied-counts.ts`, `${DIR}/dmc-fixes.ts`]
const FORBIDDEN: [string, RegExp][] = [
  ['node:crypto', /node:crypto|from\s+['"]crypto['"]/],
  ['server-only', /server-only/],
  ['@/lib/supabase', /from\s+['"]@\/lib\/supabase/],
  ['./pending', /from\s+['"]\.\/pending['"]/],
  ['./notify', /from\s+['"]\.\/notify['"]/],
]

describe('4b client-safe modules', () => {
  it('the detectors see what they claim to (self-test)', () => {
    expect(FORBIDDEN[0][1].test("import { createHash } from 'node:crypto'")).toBe(true)
    expect(FORBIDDEN[1][1].test("import 'server-only'")).toBe(true)
    expect(FORBIDDEN[2][1].test("import { createAdminClient } from '@/lib/supabase/admin'")).toBe(true)
    expect(FORBIDDEN[3][1].test("import { loadPendingRequests } from './pending'")).toBe(true)
    expect(FORBIDDEN[4][1].test("import { x } from './notify'")).toBe(true)
    expect(FORBIDDEN[3][1].test("import { x } from './request-state'")).toBe(false)
  })
  for (const rel of CLIENT_SAFE) {
    it(`${rel} imports nothing server-side`, () => {
      const src = code(read(rel))
      for (const [name, re] of FORBIDDEN) expect(re.test(src), `${rel} must not mention ${name}`).toBe(false)
    })
  }
  for (const rel of SERVER_ONLY) {
    it(`${rel} starts with import 'server-only'`, () => {
      expect(read(rel)).toMatch(/^(\/\/[^\n]*\n)*import\s+['"]server-only['"]/)
    })
  }
  // notify.ts is created in a later task of this PR; the ratchet applies as soon as it exists.
  it.runIf(fs.existsSync(path.join(ROOT, `${DIR}/notify.ts`)))('notify.ts starts with import \'server-only\'', () => {
    expect(read(`${DIR}/notify.ts`)).toMatch(/^(\/\/[^\n]*\n)*import\s+['"]server-only['"]/)
  })
})
