import { describe, expect, it } from 'vitest'
import { movementCoverageFields } from '../pool-coverage-row'
import type { CoverageFigures, CoverageEntry } from '@/lib/detachments/coverage'
import type { PoolFigures } from '@/lib/demand/relievers'

const relievers = { k: 4, cushion: 1, relieversNeeded: 2, status: 'LACKING', requiredRegularWeek: 8 } as unknown as PoolFigures
const pool: CoverageFigures = { authorized: 8, onDuty: 6, incoming: 0, relievers }

describe('movementCoverageFields', () => {
  it('is empty when there is no entry', () => {
    expect(movementCoverageFields(undefined)).toEqual({ coverage: null, relievers: null, pooledWith: null })
  })

  it('an own entry carries its own figures and no pool label', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'm', mainId: 'm', memberIds: ['m'], subIds: [], ...pool }
    expect(movementCoverageFields(e)).toEqual({ coverage: { authorized: 8, onDuty: 6 }, relievers, pooledWith: null })
  })

  it('a pooled (sub) entry carries the POOL figures labelled with the main name', () => {
    const e: CoverageEntry = {
      kind: 'pooled', detachmentId: 's', mainId: 'm', mainName: 'Main',
      own: { authorized: 2, onDuty: 1, incoming: 0 }, pool,
    }
    expect(movementCoverageFields(e)).toEqual({ coverage: { authorized: 8, onDuty: 6 }, relievers, pooledWith: 'Main' })
  })

  it('omits relievers when the figures have none', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'm', mainId: 'm', memberIds: ['m'], subIds: [], authorized: 1, onDuty: 1, incoming: 0 }
    expect(movementCoverageFields(e).relievers).toBeNull()
  })
})
