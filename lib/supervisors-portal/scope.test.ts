import { describe, it, expect } from 'vitest'
import { resolveRosterScope, scopeNamesSites, singleDetachmentDefault } from './scope'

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

  // Failure caught: a supervisor opening an office link that carries ?sup= gets "Supervisor not found" on every tab.
  it('ignores ?sup= for a non-admin: their own sites, never the named supervisor’s', () => {
    expect(resolveRosterScope({ sup: 's9' }, baseAccess)).toEqual(resolveRosterScope({}, baseAccess))
  })

  // Failure caught: an admin's client-only pick emptying Training and Audits, which list the whole company.
  it('scopeNamesSites: a client alone names no site for an admin, and does narrow a supervisor', () => {
    expect(scopeNamesSites({ client: 'c1' }, true)).toBe(false)
    expect(scopeNamesSites({ view: 'supervisor' }, true)).toBe(false)
    expect(scopeNamesSites({ client: 'c1', sup: 's1' }, true)).toBe(true)
    expect(scopeNamesSites({ client: 'c1' }, false)).toBe(true)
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

describe('resolveRosterScope ?client= narrows, never widens', () => {
  const admin = {
    ...baseAccess, isAdmin: true, isSupervisor: false,
    supervisors: [{ id: 's1', fullName: 'Sup One', employeeType: 'supervisor', detachmentIds: ['d1', 'd2', 'dZ'] }],
  }
  // Failure caught: a tab listing other clients' sites under a picked client (own sites, a supervisor, a multi-site selection).
  it.each([
    ['own sites', {}, baseAccess],
    ['a supervisor', { sup: 's1' }, admin],
    ["an admin's dets", { dets: 'd1,d2' }, admin],
  ])('%s', (_name, params, access) => {
    expect(resolveRosterScope({ ...params, client: 'c2' }, access)).toMatchObject({ ok: true, scopeIds: ['d2'] })
    expect(resolveRosterScope({ ...params, client: 'cX' }, access)).toMatchObject({ ok: false, title: 'No detachments found' })
  })

  it('det wins over client, and the viewer set is not narrowed', () => {
    expect(resolveRosterScope({ det: 'd1', client: 'c2' }, baseAccess)).toMatchObject({ ok: true, scopeIds: ['d1'], viewerAccessibleIds: ['d1', 'd2'] })
    expect(resolveRosterScope({ client: 'c2' }, baseAccess)).toMatchObject({ ok: true, scopeIds: ['d2'], viewerAccessibleIds: ['d1', 'd2'] })
  })

  // Failure caught: a hand-edited URL opening a site outside the caller's access.
  it('a forged det, dets or client never widens', () => {
    expect(resolveRosterScope({ det: 'dZ', client: 'c1' }, baseAccess)).toMatchObject({ ok: false })
    expect(resolveRosterScope({ dets: 'dZ', client: 'c1' }, baseAccess)).toMatchObject({ ok: true, scopeIds: ['d1'] })
    expect(resolveRosterScope({ dets: 'dZ' }, admin)).toMatchObject({ ok: false })
  })
})

describe('resolveRosterScope ids and picker', () => {
  // Failure caught: a repeated site id read by two chunks, listing the same training records twice.
  it('never repeats a site id, and keeps the order', () => {
    const admin = {
      ...baseAccess, isAdmin: true, isSupervisor: false,
      supervisors: [{ id: 's1', fullName: 'Sup One', employeeType: 'supervisor', detachmentIds: ['d2', 'd1', 'd2'] }],
    }
    expect(resolveRosterScope({ sup: 's1' }, admin)).toMatchObject({ ok: true, scopeIds: ['d2', 'd1'] })
    expect(resolveRosterScope({ view: 's1' }, admin)).toMatchObject({ ok: true, scopeIds: ['d2', 'd1'] })
    expect(resolveRosterScope({ dets: 'd2,d2' }, admin)).toMatchObject({ ok: true, scopeIds: ['d2'], combinedMode: false })
    expect(resolveRosterScope({ dets: 'd2,d2' }, baseAccess)).toMatchObject({ ok: true, scopeIds: ['d2'], combinedMode: false })
  })

  // Failure caught: the Roster's site bubbles offering a site the picked client hides, so ticking it does nothing.
  it('the bubble picker offers only the picked client’s own sites', () => {
    const access = {
      ...baseAccess,
      detachmentIds: ['d1', 'd2', 'd3'],
      detachments: [...baseAccess.detachments, { id: 'd3', name: 'Det 3', status: 'operational', clientId: 'c1', clientName: 'C1' }],
    }
    const r = resolveRosterScope({ client: 'c1' }, access)
    expect(r.ok && r.pickerDetachments.map((d) => d.id)).toEqual(['d1', 'd3'])
  })

  // Failure caught: ?det= outside the picked client starts a bubble the picker never shows, so ticking one site reads as "all".
  it('the bubble picker never starts with a site it does not offer', () => {
    const access = {
      ...baseAccess,
      detachmentIds: ['d1', 'd2', 'd3'],
      detachments: [...baseAccess.detachments, { id: 'd3', name: 'Det 3', status: 'operational', clientId: 'c1', clientName: 'C1' }],
    }
    const r = resolveRosterScope({ det: 'd2', client: 'c1' }, access)
    expect(r).toMatchObject({ ok: true, scopeIds: ['d2'], pickerSelectedIds: [] })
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
