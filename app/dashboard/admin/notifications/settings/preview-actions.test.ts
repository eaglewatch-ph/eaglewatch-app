// app/dashboard/admin/notifications/settings/preview-actions.test.ts
import { describe, it, expect } from 'vitest'
import { partitionAudience } from './audience-partition'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

const A = (t: AudienceTarget[]) => t

describe('partitionAudience', () => {
  it('splits role-based (resolvable now) from contextual (event-time) targets', () => {
    const p = partitionAudience(A([
      { t: 'owner' }, { t: 'class_admin', c: 'deployment' },
      { t: 'detachment_supervisor' }, { t: 'filer' },
    ]))
    expect(p.retain).toBe(false)
    expect(p.contextualLabels).toEqual(['Detachment supervisor', 'Filer'])
    expect(p.hasResolvable).toBe(true)
  })
  it('flags a retain audience', () => {
    expect(partitionAudience(A([{ t: 'retain' }])).retain).toBe(true)
  })
  it('reports no resolvable targets for a purely-contextual audience', () => {
    const p = partitionAudience(A([{ t: 'subject_guard' }]))
    expect(p.hasResolvable).toBe(false)
    expect(p.contextualLabels).toEqual(['Guard / requester'])
  })
})
