import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Structural guard (head-SA spec): SA payroll and allowances never consult head scope.
describe('payroll never consults head-SA scope', () => {
  for (const rel of ['lib/sa-payroll/roster.ts', 'lib/allowance/compute.ts']) {
    it(`${rel} does not reference head scope`, () => {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      expect(src).not.toMatch(/sa-scope\/head|sa_head_client_ids|sa_client_heads/)
    })
  }
})
