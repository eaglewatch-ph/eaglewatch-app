import { describe, expect, it } from 'vitest'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { STORE_CLOSED_UNASSIGNED_AUDIT_ACTION } from './bulk-undo-rows'

// The helper keeps a literal (so partial audit-log mocks elsewhere still load it); this pins it to the central registry.
describe('store_closed_unassigned audit action', () => {
  it('equals the AUDIT_ACTIONS registry entry', () => {
    expect(STORE_CLOSED_UNASSIGNED_AUDIT_ACTION).toBe(AUDIT_ACTIONS.movement.store_closed_unassigned)
  })
})
