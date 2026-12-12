import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../../..')
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
// Comments may MENTION the forbidden things ("no node:crypto"); only code counts.
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
// Cheap ratchet. The real proofs are `import 'server-only'` and `npm run build` (Tasks 10-11); the shared
// __tests__/lib/sa-payroll/client-boundary.test.ts also registers these files.
const CLIENT_SAFE = ['types.ts', 'rules.ts', 'anomaly.ts', 'fix-options.ts', 'links.ts'].map((f) => `lib/sa-payroll/corrections/${f}`)
const FORBIDDEN: [string, RegExp][] = [
  ['node:crypto', /node:crypto|from\s+['"]crypto['"]/],
  ['server-only', /server-only/],
  ['./fingerprint', /from\s+['"]\.\/fingerprint['"]/],
  ['@/lib/supabase', /from\s+['"]@\/lib\/supabase/],
  ['ledger-fingerprint', /ledger-fingerprint/],
  ['the server readers (Task 8)', /from\s+['"]\.\/(canonical|target-state|preview|commit)['"]/],
]

describe('client-safe correction modules', () => {
  it('the detectors see what they claim to (self-test)', () => {
    expect(FORBIDDEN[0][1].test("import { createHash } from 'node:crypto'")).toBe(true)
    expect(FORBIDDEN[2][1].test("import { soundoffFingerprint } from './fingerprint'")).toBe(true)
    expect(FORBIDDEN[3][1].test("import { createAdminClient } from '@/lib/supabase/admin'")).toBe(true)
    expect(FORBIDDEN[5][1].test("import { previewCorrection } from './preview'")).toBe(true)
    expect(FORBIDDEN[5][1].test("import { x } from './rules'")).toBe(false)
  })
  it('the comment stripper removes line and block comments but keeps code', () => {
    expect(code("// no node:crypto here\n/* server-only */\nimport x from 'y'")).toBe("\n\nimport x from 'y'")
  })
  for (const rel of CLIENT_SAFE) {
    it(`${rel} imports nothing server-side`, () => {
      const src = code(read(rel))
      for (const [name, re] of FORBIDDEN) expect(re.test(src), `${rel} must not mention ${name}`).toBe(false)
    })
  }
  it('fingerprint.ts is server-only: it starts with `import \'server-only\'`', () => {
    expect(read('lib/sa-payroll/corrections/fingerprint.ts')).toMatch(/^(\/\/[^\n]*\n)*import\s+['"]server-only['"]/)
  })
})
