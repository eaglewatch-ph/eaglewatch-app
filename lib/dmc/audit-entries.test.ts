import { describe, expect, it } from 'vitest'
import { toDmcAuditEntries } from './audit-entries'

describe('toDmcAuditEntries', () => {
  it('shows the recorded actor email as the drawer actor name; blank or missing becomes null', () => {
    const out = toDmcAuditEntries([
      { id: 'a', action: 'dmc.generate', created_at: '2026-10-01T00:00:00Z', actor_email: 'ops@example.test', metadata: { n: 1 } },
      { id: 'b', action: 'dmc.void', created_at: '2026-10-02T00:00:00Z', actor_email: '  ', metadata: null },
      { id: 'c', action: 'dmc.sign', created_at: '2026-10-03T00:00:00Z', actor_email: null, metadata: null },
    ])
    expect(out.map((e) => e.actor_name)).toEqual(['ops@example.test', null, null])
    expect(out[0]).toEqual({ id: 'a', action: 'dmc.generate', created_at: '2026-10-01T00:00:00Z', actor_name: 'ops@example.test', metadata: { n: 1 } })
  })

  it('tolerates a null result', () => {
    expect(toDmcAuditEntries(null)).toEqual([])
  })
})
