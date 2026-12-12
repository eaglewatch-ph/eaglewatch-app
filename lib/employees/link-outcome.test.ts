import { describe, expect, it } from 'vitest'
import { resolveLinkOutcome, type LinkEmployeeFields } from './link-outcome'

const emp = (extra: Partial<LinkEmployeeFields> = {}): LinkEmployeeFields => ({
  id: 'e1', user_id: null, linked_user_ids: [], status: 'active',
  employee_type: 'guard', position: 'Security Guard', employment_type: 'field_employee', ...extra,
})
const run = (
  employee: LinkEmployeeFields,
  extra: { titles?: string[]; roles?: never[] | string[]; holders?: Array<{ id: string; fullName: string | null }> } = {},
) =>
  resolveLinkOutcome({
    employee, supervisorTitles: extra.titles ?? [], userId: 'u1',
    currentRoles: (extra.roles ?? []) as never, otherHolders: extra.holders,
  })

describe('resolveLinkOutcome — what the preview shows is what the link writes', () => {
  it('an employee that already has a login lands the account in the alias slot, not the primary one', () => {
    const o = run(emp({ user_id: 'someone-else' }))
    expect(o).toMatchObject({ kind: 'link', slot: 'additional' })
    expect(run(emp({ user_id: null }))).toMatchObject({ kind: 'link', slot: 'primary' })
  })

  it('an offboarded employee is refused with its status (no re-granting a dismissed guard)', () => {
    expect(run(emp({ status: 'dismissed' }))).toEqual({ kind: 'blocked_inactive', status: 'dismissed' })
  })

  it('an account already linked (primary or alias) is reported as such, even for an offboarded employee', () => {
    expect(run(emp({ user_id: 'u1' }))).toEqual({ kind: 'already_linked' })
    expect(run(emp({ user_id: 'x', linked_user_ids: ['u1'], status: 'resigned' }))).toEqual({ kind: 'already_linked' })
  })

  it('an office employee with an office title gets no operational role', () => {
    const o = run(emp({ employee_type: 'office', position: 'Administrator', employment_type: 'office_employee' }))
    expect(o).toMatchObject({ kind: 'link', effectiveType: 'office', newRoles: [] })
  })

  it('a blank position with a roster supervisor title links as supervisor (guard + supervisor)', () => {
    const o = run(emp({ employee_type: 'supervisor', position: null, employment_type: null }), { titles: ['Detachment Commander'] })
    expect(o).toMatchObject({
      kind: 'link', effectiveType: 'supervisor', newRoles: ['guard', 'supervisor'],
      linkDefaults: { position: 'Detachment Commander' },
    })
  })

  // #2482: an office record with a BLANK position used to be defaulted to Security Guard and so got the guard role.
  it('a blank position on a stored-office employee stays head office: no position, no guard role (#2482)', () => {
    const o = run(emp({ employee_type: 'office', position: null, employment_type: null }))
    expect(o).toMatchObject({ kind: 'link', effectiveType: 'office', newRoles: [], linkDefaults: { employment_type: 'office_employee' } })
    if (o.kind === 'link') expect(o.linkDefaults).not.toHaveProperty('position')
  })

  // #2495: a login belongs to one employee, so linking takes it off any other; the preview must name them.
  it('reports the other employees the login is taken off, never the target itself', () => {
    const o = run(emp(), { holders: [{ id: 'e0', fullName: 'Old Holder' }, { id: 'e1', fullName: 'Target' }] })
    expect(o).toMatchObject({ kind: 'link', movedFrom: [{ id: 'e0', fullName: 'Old Holder' }] })
    expect(run(emp())).toMatchObject({ kind: 'link', movedFrom: [] })
  })

  it('an SA account linked to a plain guard loses Supervisor and Security Assistant, and says so', () => {
    const o = run(emp(), { roles: ['guard', 'supervisor', 'sa'] })
    expect(o).toMatchObject({ kind: 'link', newRoles: ['guard'], removedRoles: ['supervisor', 'sa'], addedRoles: [] })
  })

  it('super_admin / admin-tier roles are kept and reported as kept, never removed', () => {
    const o = run(emp(), { roles: ['super_admin', 'supervisor'] })
    expect(o).toMatchObject({ kind: 'link', keptRoles: ['super_admin'], removedRoles: ['supervisor'], addedRoles: ['guard'] })
    if (o.kind === 'link') expect(o.newRoles).toContain('super_admin')
  })
})
