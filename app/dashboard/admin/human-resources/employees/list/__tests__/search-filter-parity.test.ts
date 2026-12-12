// The list page, the bulk "Select all N matching" resolver and the CSV export
// must agree on who matches a search. They do so by sharing ONE helper; this
// guards against one of them growing its own name/code predicate again.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(__dirname, '..', '..')
const files = {
  list: join(root, 'list', 'page.tsx'),
  bulk: join(root, 'list', 'bulk-actions.ts'),
  exportLoader: join(root, 'export-loader.ts'),
}

describe('employee search membership parity', () => {
  for (const [name, path] of Object.entries(files)) {
    const src = readFileSync(path, 'utf8')
    it(`${name} uses the shared candidate filter and no hand-rolled name predicate`, () => {
      expect(src).toContain('applyEmployeeSearchFilter')
      expect(src).not.toMatch(/full_name\.ilike/)
      expect(src).not.toContain('tokenizeEmployeeSearch(')
    })
  }
  it('every server order on the list page ends in an id tiebreak', () => {
    const src = readFileSync(files.list, 'utf8')
    expect(src).toContain(".order('full_name').order('id')")
    expect(src).not.toMatch(/\.order\('full_name'\)(?!\.order\('id'\))/)
  })
})
