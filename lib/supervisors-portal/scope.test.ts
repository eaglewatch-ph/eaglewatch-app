import { describe, it, expect } from 'vitest'
import { resolvePortalScopeIds, resolveRosterScope, singleDetachmentDefault, type PortalAccessLike } from './scope'

const base: PortalAccessLike = {
  isAdmin: false,
  isSupervisor: true,
  detachmentIds: ['d1', 'd2'],
  supervisors: [],
}

describe('resolvePortalScopeIds', () => {
  it('non-admin supervisor with no params → all their detachments', () => {
    const r = resolvePortalScopeIds({}, base)
    expect(r).toEqual({ scopeIds: ['d1', 'd2'], mustPick: false })
  })

  it('valid ?det in scope → single detachment', () => {
    const r = resolvePortalScopeIds({ det: 'd2' }, base)
    expect(r).toEqual({ scopeIds: ['d2'], mustPick: false })
  })

  it('?det not in scope → empty (access denied)', () => {
    const r = resolvePortalScopeIds({ det: 'zzz' }, base)
    expect(r).toEqual({ scopeIds: [], mustPick: false })
  })

  it('admin with no selection → mustPick', () => {
    const r = resolvePortalScopeIds({}, { ...base, isAdmin: true, detachmentIds: ['a', 'b', 'c'] })
    expect(r).toEqual({ scopeIds: [], mustPick: true })
  })

  it("admin selecting a supervisor → that supervisor's in-scope detachments", () => {
    const admin: PortalAccessLike = {
      isAdmin: true, isSupervisor: false, detachmentIds: ['a', 'b', 'c'],
      supervisors: [{ id: 's1', detachmentIds: ['b', 'c', 'x'] }],
    }
    const r = resolvePortalScopeIds({ sup: 's1' }, admin)
    expect(r).toEqual({ scopeIds: ['b', 'c'], mustPick: false })
  })

  it('non-admin supervisor with zero detachments → empty, not mustPick', () => {
    const r = resolvePortalScopeIds({}, { ...base, detachmentIds: [] })
    expect(r).toEqual({ scopeIds: [], mustPick: false })
  })
})

const baseAccess = {
  isAdmin: false,
  isSupervisor: true,
  detachmentIds: ['d1', 'd2'],
  detachments: [
    { id: 'd1', name: 'Det 1', status: 'operational', clientId: 'c1', clientName: 'C1' },
    { id: 'd2', name: 'Det 2', status: 'operational', clientId: 'c2', clientName: 'C2' },
  ],
  supervisors: [] as { id: string; fullName: string; employeeType: string; detachmentIds: string[] }[],
}

describe('resolveRosterScope', () => {
  it('single-det mode: det param wins, access-checked', () => {
    const r = resolveRosterScope({ det: 'd1' }, baseAccess)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d1'], combinedMode: false, supervisorName: null })
  })

  it('tampered det → access denied', () => {
    const r = resolveRosterScope({ det: 'dX' }, baseAccess)
    expect(r).toMatchObject({ ok: false, title: 'Access denied' })
  })

  it('admin sup mode: intersects supervisor dets with access', () => {
    const access = {
      ...baseAccess, isAdmin: true, isSupervisor: false,
      detachmentIds: ['d1', 'd2', 'd3'],
      supervisors: [{ id: 's1', fullName: 'Sup One', employeeType: 'supervisor', detachmentIds: ['d1', 'd3', 'dZ'] }],
    }
    const r = resolveRosterScope({ sup: 's1' }, access)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d1', 'd3'], combinedMode: true, supervisorName: 'Sup One' })
  })

  it('unknown sup → not found', () => {
    const access = { ...baseAccess, isAdmin: true, supervisors: [] }
    expect(resolveRosterScope({ sup: 'nope' }, access)).toMatchObject({ ok: false, title: 'Supervisor not found' })
  })

  it('view-as-officer: scopes to officer dets, client-narrowed, effectiveIsAdmin=false', () => {
    const access = {
      ...baseAccess, isAdmin: true,
      detachmentIds: ['d1', 'd2'],
      supervisors: [{ id: 'o1', fullName: 'Officer', employeeType: 'supervisor', detachmentIds: ['d1', 'd2'] }],
    }
    const r = resolveRosterScope({ view: 'o1', client: 'c2' }, access)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d2'], effectiveIsAdmin: false, supervisorName: 'Officer' })
  })

  it('non-admin auto-combined honours dets narrowing and falls back to all', () => {
    expect(resolveRosterScope({ dets: 'd2,dX' }, baseAccess)).toMatchObject({ ok: true, scopeIds: ['d2'], combinedMode: false })
    expect(resolveRosterScope({}, baseAccess)).toMatchObject({
      ok: true, scopeIds: ['d1', 'd2'], combinedMode: true, supervisorName: 'My Detachments',
    })
  })

  it('admin with dets and no det/sup/view derives owning SA name', () => {
    const access = {
      ...baseAccess, isAdmin: true, isSupervisor: false,
      detachmentIds: ['d1', 'd2'],
      supervisors: [{ id: 'sa1', fullName: 'SA One', employeeType: 'sa', detachmentIds: ['d1', 'd2'] }],
    }
    const r = resolveRosterScope({ dets: 'd1,d2' }, access)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d1', 'd2'], supervisorName: 'SA One', combinedMode: true })
  })

  it('admin with nothing picked → pick prompt', () => {
    const access = { ...baseAccess, isAdmin: true, isSupervisor: false }
    expect(resolveRosterScope({}, access)).toMatchObject({ ok: false, title: 'Pick a detachment or supervisor' })
  })

  it('bubble picker fields for multi-det supervisor', () => {
    const r = resolveRosterScope({}, baseAccess)
    expect(r.ok && r.showBubblePicker).toBe(true)
    expect(r.ok && r.pickerDetachments.map((d) => d.id)).toEqual(['d1', 'd2'])
  })
})

describe('resolveRosterScope viewerAccessibleIds (spec §8: the whole accessible set, not the page filter)', () => {
  it('admin (not previewing) → null (sees everything)', () => {
    const access = { ...baseAccess, isAdmin: true, isSupervisor: false, detachmentIds: ['d1', 'd2', 'd3'] }
    expect(resolveRosterScope({ det: 'd1' }, access)).toMatchObject({ ok: true, effectiveIsAdmin: true, viewerAccessibleIds: null })
  })

  it("admin previewing an officer → the officer's detachments ∩ the admin's access (never null)", () => {
    const access = {
      ...baseAccess, isAdmin: true, isSupervisor: false,
      detachmentIds: ['d1', 'd2'],
      supervisors: [{ id: 'o1', fullName: 'Officer', employeeType: 'supervisor', detachmentIds: ['d2', 'dZ'] }],
    }
    // ?client= narrows the PAGE scope, not the officer's accessible set.
    const r = resolveRosterScope({ view: 'o1', client: 'c2' }, access)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d2'], effectiveIsAdmin: false, viewerAccessibleIds: ['d2'] })
  })

  it('supervisor → all of access.detachmentIds even when ?dets= narrows the page', () => {
    const r = resolveRosterScope({ dets: 'd2' }, baseAccess)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d2'], viewerAccessibleIds: ['d1', 'd2'] })
  })

  it('admin viewing as a generic supervisor (?view=supervisor) → null', () => {
    const access = { ...baseAccess, isAdmin: true, isSupervisor: false, detachmentIds: ['d1', 'd2'] }
    const r = resolveRosterScope({ det: 'd1', view: 'supervisor' }, access)
    expect(r).toMatchObject({ ok: true, effectiveIsAdmin: false, viewingAsOfficerId: null, viewerAccessibleIds: null })
  })
})

describe('singleDetachmentDefault', () => {
  it('a supervisor with one detachment goes straight to it', () => {
    expect(singleDetachmentDefault({ isAdmin: false, isSupervisor: true, detachmentIds: ['d1'] }))
      .toEqual({ kind: 'sole', detId: 'd1' })
  })

  it('a supervisor with several is offered them', () => {
    expect(singleDetachmentDefault({ isAdmin: false, isSupervisor: true, detachmentIds: ['d1', 'd2'] }))
      .toEqual({ kind: 'choose', detIds: ['d1', 'd2'] })
  })

  it('an admin keeps the header picker, even with a single detachment in scope', () => {
    expect(singleDetachmentDefault({ isAdmin: true, isSupervisor: true, detachmentIds: ['d1'] }))
      .toEqual({ kind: 'header' })
  })

  it('a supervisor with no detachments keeps the header prompt', () => {
    expect(singleDetachmentDefault({ isAdmin: false, isSupervisor: true, detachmentIds: [] }))
      .toEqual({ kind: 'header' })
  })
})
