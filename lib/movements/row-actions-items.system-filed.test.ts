import { describe, it, expect } from 'vitest'
import { getMovementRowActionItems, type MovementRowActionContext } from './row-actions-items'

// A return the roster import filed already moved the guard: the menu must not offer anything that
// would revert or re-apply that move (transitions, withdraw, cancel, delete). Copy stays.

const keys = (ctx: MovementRowActionContext) => getMovementRowActionItems(ctx).map((i) => i.key)

describe('getMovementRowActionItems — roster-import return', () => {
  const base: MovementRowActionContext = {
    tab: 'queue', reviewStatus: 'acknowledged', movementType: 'assignment_order', isSuperAdmin: true,
  }

  it('control: a normal acknowledged AO offers flag, undo, cancel and delete', () => {
    expect(keys(base)).toEqual(expect.arrayContaining(['flag', 'back_to_pending', 'cancel', 'delete', 'copy']))
  })

  it('drops flag / undo / withdraw / cancel / delete, keeps copy', () => {
    // Edit record (notes, effective date) stays on an import return, now in the Queue menu too.
    expect(keys({ ...base, systemFiledImportReturn: true })).toEqual(['edit', 'copy'])
  })

  it('also for a deployed AO and a super admin on the records tab', () => {
    expect(keys({ ...base, reviewStatus: 'deployed', systemFiledImportReturn: true })).toEqual(['edit', 'copy'])
    // Records now carries Edit record in its menu (the standalone Edit button is gone); the import's move stays untouchable.
    expect(keys({ ...base, tab: 'records', systemFiledImportReturn: true })).toEqual(['edit', 'copy'])
  })

  it('keeps the tracker quick-file shortcuts', () => {
    // Edit (notes, effective date) stays on an import return; the transitions do not.
    expect(keys({ ...base, tab: 'out-guards', canQuickFile: true, systemFiledImportReturn: true }))
      .toEqual(['edit', 'file_movement', 'file_request', 'copy'])
  })

  it('a read-only Deployment viewer loses File movement on an import return but keeps File request', () => {
    const viewer: MovementRowActionContext = {
      ...base, tab: 'out-guards', canQuickFile: true, systemFiledImportReturn: true, canEdit: false, isSuperAdmin: false,
    }
    expect(keys(viewer)).toEqual(['file_request', 'copy'])
    expect(keys({ ...viewer, canEdit: true })).toEqual(['edit', 'file_movement', 'file_request', 'copy'])
  })

  it('a supervisor (viewerIsAdmin:false) keeps both quick-file items on an import return', () => {
    expect(keys({ ...base, tab: 'out-guards', canQuickFile: true, systemFiledImportReturn: true, canEdit: false, viewerIsAdmin: false }))
      .toEqual(['file_movement', 'file_request', 'copy'])
  })
})
