import { describe, expect, it } from 'vitest'
import { commitReleaseDetachmentIds, revertReleaseDetachmentIds } from '../release'
import type { ExistingStore, ImportPlan } from '../types'
import type { StoreBefore } from '../revert'

const ex = (id: string, detachment_id: string | null): ExistingStore => ({ id, detachment_id } as ExistingStore)
const plan = (over: Partial<ImportPlan>): ImportPlan => ({
  newRows: [], changedClean: [], changedConflict: [], reopened: [], closed: [], ...over,
} as unknown as ImportPlan)
const changed = (id: string, field: string, reopen = false) =>
  ({ key: id, id, row: {}, reopen, changes: [{ field, from: 'a', to: 'b' }] })

describe('commitReleaseDetachmentIds', () => {
  const existing = [ex('s1', 'd-1'), ex('s2', 'd-2'), ex('s3', null), ex('s4', 'd-4')]

  it('closures and reopenings release the linked detachment; unlinked stores are skipped', () => {
    const p = plan({ closed: [{ id: 's1' }, { id: 's3' }] as never, reopened: [{ id: 's2' }] as never })
    expect(commitReleaseDetachmentIds(p, existing, []).sort()).toEqual(['d-1', 'd-2'])
  })

  it('region / PC / RGM / name changes count; contact-only changes do not', () => {
    const p = plan({ changedClean: [changed('s1', 'rgm_email'), changed('s2', 'om_email'), changed('s4', 'region')] as never })
    expect(commitReleaseDetachmentIds(p, existing, []).sort()).toEqual(['d-1', 'd-4'])
  })

  it('a conflict counts only when the file value is taken (or the store reopens)', () => {
    const p = plan({ changedConflict: [changed('s1', 'pc'), changed('s2', 'pc')] as never })
    expect(commitReleaseDetachmentIds(p, existing, [{ key: 's2', take: 'file' }])).toEqual(['d-2'])
  })

  it('a recode releases the recoded store’s detachment (store_code is part of the send hash, #2133)', () => {
    const recoded = (id: string) => ({ key: id, id, row: {}, reopen: false, changes: [], recode: { from: 'A1', to: 'B1' } })
    const p = plan({ changedClean: [recoded('s1')] as never, changedConflict: [recoded('s2')] as never, reopened: [recoded('s4')] as never })
    // a conflict's recode is written for BOTH choices, so keep-mine releases too
    expect(commitReleaseDetachmentIds(p, existing, [{ key: 's2', take: 'mine' }]).sort()).toEqual(['d-1', 'd-2', 'd-4'])
  })

  it('nothing release-relevant → empty', () => {
    expect(commitReleaseDetachmentIds(plan({ changedClean: [changed('s1', 'oc_phone')] as never }), existing, [])).toEqual([])
  })
})

describe('revertReleaseDetachmentIds', () => {
  const before = (over: Partial<StoreBefore>): StoreBefore => ({
    id: 's1', store_code: 'C', store_name: 'N', region: 'R', pc: 'P', om_name: null, om_phone: null, om_email: null,
    oc_name: null, oc_phone: null, oc_email: null, rgm_name: null, rgm_contact: null, rgm_email: null,
    closed_at: null, manually_edited: false, source_quarter: null, last_imported_at: null, updated_at: null, ...over,
  })
  const cur = (over: Record<string, unknown>) => ({ ...before({}), detachment_id: 'd-1', ...over }) as never

  it('only rows whose release-relevant values differ from the pre-image', () => {
    const pre = [before({ id: 's1' }), before({ id: 's2' }), before({ id: 's3' })]
    const current = [
      cur({ id: 's1', closed_at: '2026-11-01' }),                  // closed by the import
      cur({ id: 's2', detachment_id: 'd-2', om_name: 'x' }),       // contact only
      cur({ id: 's3', detachment_id: null, rgm_email: 'e' }),      // changed but unlinked
    ]
    expect(revertReleaseDetachmentIds(current, pre)).toEqual(['d-1'])
  })

  it('a store_code the revert rewinds releases the linked detachment (#2133)', () => {
    const pre = [before({ id: 's1', store_code: 'OLD' }), before({ id: 's2', store_code: 'SAME' })]
    const current = [cur({ id: 's1', store_code: 'NEW' }), cur({ id: 's2', detachment_id: 'd-2', store_code: 'SAME' })]
    expect(revertReleaseDetachmentIds(current, pre)).toEqual(['d-1'])
  })
})
