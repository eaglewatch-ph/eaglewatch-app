// Guard Movements supports "select all matching" (store-shift follow-ups 3). Every filter-mode run must go through
// the server resolver — a bare `bulkSelectionIds(selection) ?? []` would silently act on nothing.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bulkSelectionIds } from '@/components/admin/queue-page/bulk-selection'

describe('Guard Movements bulk selection contract', () => {
  const src = readFileSync(join(process.cwd(), 'app/dashboard/admin/deployment/guard-movement/GuardMovementClient.tsx'), 'utf8')
  it('declares selectAllMatching', () => { expect(src).toMatch(/selectAllMatching/) })
  it('no onBulk falls back to an empty id list', () => { expect(src).not.toMatch(/bulkSelectionIds\(selection\)\s*\?\?\s*\[\]/) })
  it('a filter-mode selection still resolves to null in the ids-only helper', () => {
    expect(bulkSelectionIds({ mode: 'filter', filter: {}, excludedIds: [] })).toBeNull()
  })
})
