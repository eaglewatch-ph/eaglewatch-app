import { beforeEach, describe, expect, it, vi } from 'vitest'

const getGuardWhereToReport = vi.fn()
const loadEmployeePii = vi.fn()
vi.mock('@/lib/dashboard/role-home/fetchers/guard/where-to-report', () => ({
  getGuardWhereToReport: (...a: unknown[]) => getGuardWhereToReport(...a),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: (...a: unknown[]) => loadEmployeePii(...a) }))

import { buildGuardProfile, loadGuardProfile, loadViewerSupervisorPosition, phToE164, prefixFromGender, readViewerSupervisorPosition } from '../profile'
import { resolveRecipient } from '../template-engine'

describe('phToE164', () => {
  it.each([
    ['09001234567', '+639001234567'],
    ['+639001234567', '+639001234567'],
    ['639001234567', '+639001234567'],
    ['0900 123 4567', '+639001234567'],
    ['900-123-4567', '+639001234567'],
  ])('%s -> %s', (raw, expected) => expect(phToE164(raw)).toBe(expected))

  it.each([['(02) 8888-0000'], ['8888 0000'], [''], ['   '], [null], [undefined], ['0800 123'], ['not a number']])(
    '%j -> null',
    (raw) => expect(phToE164(raw as string | null | undefined)).toBeNull(),
  )
})

describe('prefixFromGender', () => {
  it.each([
    ['male', 'SG'],
    ['female', 'LG'],
    ['Male', 'SG'],
    ['  FEMALE ', 'LG'],
    ['fEmAlE', 'LG'],
  ])('%j -> %s', (raw, expected) => expect(prefixFromGender(raw)).toBe(expected))

  it.each([[''], ['   '], [null], [undefined], ['other'], ['m'], ['unknown']])('%j -> null (no default)', (raw) =>
    expect(prefixFromGender(raw as string | null | undefined)).toBeNull(),
  )
})

describe('buildGuardProfile', () => {
  const base = {
    fullName: 'Test Guard One',
    surname: 'One',
    detachment: 'Sample Site',
    contactNumber: '0900 123 4568',
    supervisor: { employeeId: 'sup-1', name: 'SO Sample', phone: '09001234569' },
    viewerEmployeeId: 'guard-1',
  }

  it('maps every field', () => {
    expect(buildGuardProfile(base)).toEqual({
      fullName: 'Test Guard One',
      surname: 'One',
      detachment: 'Sample Site',
      contactNo: '09001234568',
      supervisor: { name: 'SO Sample', e164: '+639001234569' },
    })
  })

  it('derives only the prefix from gender and never carries the raw gender', () => {
    const p = buildGuardProfile({ ...base, gender: 'Female' })
    expect(p.prefix).toBe('LG')
    expect(JSON.stringify(p)).not.toMatch(/gender|female/i)
    expect(buildGuardProfile({ ...base, gender: 'male' }).prefix).toBe('SG')
    expect('prefix' in buildGuardProfile({ ...base, gender: '' })).toBe(false)
    expect('prefix' in buildGuardProfile(base)).toBe(false)
  })

  it('never sets sic', () => {
    expect('sic' in buildGuardProfile(base)).toBe(false)
  })

  it('omits the supervisor when their number is a landline, blank or missing', () => {
    for (const phone of ['(02) 8888-0000', '', null]) {
      expect(buildGuardProfile({ ...base, supervisor: { ...base.supervisor, phone } }).supervisor).toBeUndefined()
    }
  })

  it('omits the supervisor when there is no name', () => {
    expect(buildGuardProfile({ ...base, supervisor: { ...base.supervisor, name: null } }).supervisor).toBeUndefined()
  })

  it('omits the supervisor when the viewer is that supervisor', () => {
    expect(buildGuardProfile({ ...base, viewerEmployeeId: 'sup-1' }).supervisor).toBeUndefined()
  })

  it('omits blank values instead of setting ""', () => {
    const p = buildGuardProfile({ fullName: ' ', surname: '', detachment: null, contactNumber: '  ', supervisor: null, viewerEmployeeId: null })
    expect(p).toEqual({})
  })

  it('an unlinked account yields an empty profile', () => {
    expect(buildGuardProfile({ viewerEmployeeId: null })).toEqual({})
  })
})

describe('loadGuardProfile', () => {
  const sbWith = (result: { data?: unknown; error?: unknown }) => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }),
  })
  const emp = { full_name: 'Test Guard One', last_name: 'One', detachments: { name: 'Sample Site' } }

  beforeEach(() => {
    getGuardWhereToReport.mockReset()
    loadEmployeePii.mockReset()
    getGuardWhereToReport.mockResolvedValue({
      detachmentName: 'Fallback Site',
      supervisorEmployeeId: 'sup-1',
      supervisorName: 'SO Sample',
      supervisorPhone: '+639001234569',
    })
    loadEmployeePii.mockResolvedValue(new Map([['guard-1', { contact_number: '09001234568', gender: 'female' }]]))
  })

  it('returns {} for an unlinked account without touching the database', async () => {
    const sb = { from: vi.fn() }
    expect(await loadGuardProfile(sb, null)).toEqual({})
    expect(sb.from).not.toHaveBeenCalled()
    expect(getGuardWhereToReport).not.toHaveBeenCalled()
    expect(loadEmployeePii).not.toHaveBeenCalled()
  })

  it('assembles the profile and passes a guide-page gate to both PII paths', async () => {
    const p = await loadGuardProfile(sbWith({ data: emp }), 'guard-1')
    expect(p).toEqual({
      fullName: 'Test Guard One',
      surname: 'One',
      detachment: 'Sample Site',
      contactNo: '09001234568',
      prefix: 'LG',
      supervisor: { name: 'SO Sample', e164: '+639001234569' },
    })
    expect(loadEmployeePii.mock.calls).toHaveLength(1)
    expect(loadEmployeePii.mock.calls[0][1]).toEqual(['contact_number', 'gender'])
    expect(getGuardWhereToReport.mock.calls[0][2]).toContain('guard guide page')
    expect(loadEmployeePii.mock.calls[0][2]).toContain('guard guide page')
    expect(loadEmployeePii.mock.calls[0][0]).toEqual(['guard-1'])
  })

  it('a failed employee read degrades to the other fields', async () => {
    const p = await loadGuardProfile(sbWith({ data: null, error: { message: 'boom' } }), 'guard-1')
    expect(p.fullName).toBeUndefined()
    expect(p.detachment).toBe('Fallback Site')
    expect(p.supervisor?.name).toBe('SO Sample')
  })

  it('a throwing contact-number read does not throw and drops only contactNo', async () => {
    loadEmployeePii.mockRejectedValue(new Error('down'))
    const p = await loadGuardProfile(sbWith({ data: emp }), 'guard-1')
    expect(p.contactNo).toBeUndefined()
    expect(p.fullName).toBe('Test Guard One')
  })

  it('a throwing supervisor read does not throw and drops only the supervisor', async () => {
    getGuardWhereToReport.mockRejectedValue(new Error('down'))
    const p = await loadGuardProfile(sbWith({ data: emp }), 'guard-1')
    expect(p.supervisor).toBeUndefined()
    expect(p.surname).toBe('One')
  })

  it('never throws even if the client itself throws', async () => {
    const sb = { from: () => { throw new Error('nope') } }
    expect(await loadGuardProfile(sb, 'guard-1')).toEqual({})
  })

  it('does not offer the viewer a button to text themselves', async () => {
    getGuardWhereToReport.mockResolvedValue({ detachmentName: 'X', supervisorEmployeeId: 'guard-1', supervisorName: 'Self', supervisorPhone: '+639001234569' })
    const p = await loadGuardProfile(sbWith({ data: emp }), 'guard-1')
    expect(p.supervisor).toBeUndefined()
  })

  // Supervisors and SAs now read the guide too, and a supervisor's own where-to-report supervisor row can be
  // themselves. The recipient must be dropped so the incident card falls back to copy-and-send instead of
  // offering "Text <myself>".
  it.each([['a supervisor'], ['an SA']])('%s who is their own where-to-report supervisor gets no recipient, so the template falls back to copy', async () => {
    getGuardWhereToReport.mockResolvedValue({ detachmentName: 'X', supervisorEmployeeId: 'sup-1', supervisorName: 'SO Sample', supervisorPhone: '+639001234569' })
    const p = await loadGuardProfile(sbWith({ data: emp }), 'sup-1')
    expect(p.supervisor).toBeUndefined()
    expect(resolveRecipient('supervisor', p)).toEqual({ label: 'Supervisor' })
    // Control: a different reader of the same row does get the recipient.
    const other = await loadGuardProfile(sbWith({ data: emp }), 'guard-1')
    expect(resolveRecipient('supervisor', other).phone?.e164).toBe('+639001234569')
  })
})

describe('loadViewerSupervisorPosition', () => {
  type Row = { id: string; user_id: string | null; linked_user_ids: string[]; position: string | null }
  // Applies the real alias filter like PostgREST; records the selects so the column set can be asserted.
  const sbWith = (rows: Row[], error: unknown = null) => {
    const seen = { selects: [] as string[], calls: 0 }
    return {
      seen,
      from: () => {
        seen.calls += 1
        let expr = ''
        const chain: Record<string, unknown> = {
          select: (s: string) => { seen.selects.push(s); return chain },
          or: (e: string) => { expr = e; return chain },
          order: () => chain,
          then: (res: (v: unknown) => unknown) => {
            const uid = /user_id\.eq\.([^,]+)/.exec(expr)?.[1] ?? ''
            const data = rows.filter((r) => r.user_id === uid || r.linked_user_ids.includes(uid))
            return Promise.resolve(error ? { data: null, error } : { data, error: null }).then(res)
          },
        }
        return chain
      },
    }
  }
  const row = (position: string | null, over: Partial<Row> = {}): Row => ({
    id: 'e1', user_id: 'u1', linked_user_ids: [], position, ...over,
  })

  it.each([
    'Supervisor Reliever',
    'Supervisor',
    'Assistant Detachment Commander',
    'Asst. Detachment Commander',
    'Detachment Commander',
  ])('is true for a guard-role viewer whose own row is %s', async (position) => {
    expect(await loadViewerSupervisorPosition(sbWith([row(position)]), 'u1', ['guard'])).toBe(true)
  })

  it.each(['Security Guard', 'Reliever', 'Safety Marshal', 'CCTV', 'Security Assistant', 'Unknown Title', '', null])(
    'is false for a guard-role viewer whose own row is %j',
    async (position) => {
      expect(await loadViewerSupervisorPosition(sbWith([row(position)]), 'u1', ['guard'])).toBe(false)
    },
  )

  it('is false with no employee row for the login (roles only)', async () => {
    expect(await loadViewerSupervisorPosition(sbWith([row('Supervisor Reliever', { user_id: 'someone-else' })]), 'u1', ['guard'])).toBe(false)
  })

  it('reads only the viewer\'s own row: another person\'s supervisor row never counts', async () => {
    const rows = [row('Supervisor', { id: 'e2', user_id: 'u2' }), row('Security Guard')]
    expect(await loadViewerSupervisorPosition(sbWith(rows), 'u1', ['guard'])).toBe(false)
  })

  it('follows the pick rule: a second login linked to the row counts, an ambiguous alias does not', async () => {
    expect(await loadViewerSupervisorPosition(sbWith([row('Supervisor', { user_id: 'u9', linked_user_ids: ['u1'] })]), 'u1', ['guard'])).toBe(true)
    const two = [row('Supervisor', { id: 'e2', user_id: 'u8', linked_user_ids: ['u1'] }), row('Supervisor', { id: 'e3', user_id: 'u9', linked_user_ids: ['u1'] })]
    expect(await loadViewerSupervisorPosition(sbWith(two), 'u1', ['guard'])).toBe(false)
  })

  it('asks for the position column of that one row, in a single query', async () => {
    const sb = sbWith([row('Supervisor Reliever')])
    await loadViewerSupervisorPosition(sb, 'u1', ['guard'])
    expect(sb.seen.calls).toBe(1)
    expect(sb.seen.selects).toEqual(['user_id, id, position'])
  })

  it('does not read at all when the roles already give the supervisor view, or there is no user', async () => {
    const sb = sbWith([row('Supervisor Reliever')])
    expect(await loadViewerSupervisorPosition(sb, 'u1', ['guard', 'supervisor'])).toBe(false)
    expect(await loadViewerSupervisorPosition(sb, 'u1', ['admin'])).toBe(false)
    expect(await loadViewerSupervisorPosition(sb, null, ['guard'])).toBe(false)
    expect(sb.seen.calls).toBe(0)
  })

  it('fails closed to the guard view on a failed or throwing read', async () => {
    expect(await loadViewerSupervisorPosition(sbWith([row('Supervisor')], { message: 'boom' }), 'u1', ['guard'])).toBe(false)
    const throwing = { from: () => { throw new Error('boom') } }
    expect(await loadViewerSupervisorPosition(throwing, 'u1', ['guard'])).toBe(false)
  })

  it('logs a constant message with only the error code when the read returns an error, and stays quiet otherwise', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const err = { message: 'permission denied for Test Guard One', code: '42501' }
      expect(await loadViewerSupervisorPosition(sbWith([row('Supervisor')], err), 'u1', ['guard'])).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('[guard-guide] supervisor position lookup failed', { code: '42501' })

      warn.mockClear()
      expect(await loadViewerSupervisorPosition(sbWith([row('Supervisor')]), 'u1', ['guard'])).toBe(true)
      expect(await loadViewerSupervisorPosition(sbWith([]), 'u1', ['guard'])).toBe(false)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('readViewerSupervisorPosition (strict read for the offline payload)', () => {
  // REAL employeeForUser over a stub query; `res` is the whole awaited result.
  const sbReturning = (res: Record<string, unknown> | Error) => {
    const seen = { calls: 0 }
    const chain: Record<string, unknown> = {
      select: () => chain,
      or: () => chain,
      order: () => chain,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        (res instanceof Error ? Promise.reject(res) : Promise.resolve(res)).then(resolve, reject),
    }
    return { seen, from: () => { seen.calls += 1; return chain } }
  }

  it('a no-response read (status 0, no error) is ok:false, while loadViewerSupervisorPosition still answers false (a guard payload must not replace a supervisor copy)', async () => {
    const sb = sbReturning({ data: null, error: null, status: 0 })
    expect(await readViewerSupervisorPosition(sb, 'u1', ['guard'])).toEqual({ ok: false })
    expect(await loadViewerSupervisorPosition(sb, 'u1', ['guard'])).toBe(false)
  })

  it('an error or a throw is ok:false', async () => {
    expect(await readViewerSupervisorPosition(sbReturning({ data: null, error: { code: '57014' } }), 'u1', ['guard'])).toEqual({ ok: false })
    expect(await readViewerSupervisorPosition(sbReturning(new Error('boom')), 'u1', ['guard'])).toEqual({ ok: false })
  })

  it('a successful empty answer is a genuine non-SIC: ok:true, false', async () => {
    expect(await readViewerSupervisorPosition(sbReturning({ data: [], error: null, status: 200 }), 'u1', ['guard'])).toEqual({
      ok: true,
      supervisorPosition: false,
    })
  })

  it('a supervisor-type position is ok:true, true', async () => {
    const rows = [{ user_id: 'u1', id: 'e1', position: 'Supervisor Reliever' }]
    expect(await readViewerSupervisorPosition(sbReturning({ data: rows, error: null, status: 200 }), 'u1', ['guard'])).toEqual({
      ok: true,
      supervisorPosition: true,
    })
  })

  it('two primary rows for one login: the lowest id decides (the same row the offline payload picks), so the online audience matches the saved copy', async () => {
    // Rows come back in an arbitrary order (guard row, higher id, first) unless the query asks for .order('id').
    const rows = [
      { user_id: 'u1', id: 'e2', position: 'Security Guard' },
      { user_id: 'u1', id: 'e1', position: 'Supervisor Reliever' },
    ]
    let orderedById = false
    const chain: Record<string, unknown> = {
      select: () => chain,
      or: () => chain,
      order: (column: string, o: { ascending: boolean }) => {
        orderedById = column === 'id' && o.ascending === true
        return chain
      },
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve({
          data: orderedById ? [...rows].sort((a, b) => a.id.localeCompare(b.id)) : rows,
          error: null,
          status: 200,
        }).then(resolve),
    }
    expect(await readViewerSupervisorPosition({ from: () => chain }, 'u1', ['guard'])).toEqual({ ok: true, supervisorPosition: true })
  })

  it('roles that already give the supervisor view (or no user) read nothing: ok:true, false', async () => {
    const sb = sbReturning({ data: null, error: { code: 'x' } })
    expect(await readViewerSupervisorPosition(sb, 'u1', ['supervisor'])).toEqual({ ok: true, supervisorPosition: false })
    expect(await readViewerSupervisorPosition(sb, null, ['guard'])).toEqual({ ok: true, supervisorPosition: false })
    expect(sb.seen.calls).toBe(0)
  })
})
