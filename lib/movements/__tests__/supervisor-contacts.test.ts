import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadEmployeePii = vi.fn()
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: (...a: unknown[]) => loadEmployeePii(...a) }))
const selectAllInChunks = vi.fn()
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: (...a: unknown[]) => selectAllInChunks(...a) }))

import { loadSupervisorContacts } from '../supervisor-contacts'

const sup = (detachment_id: string, id: string, position: string) => ({
  detachment_id, position, shift: 'DS', employees: { id, full_name: `Name ${id}`, status: 'on_duty' },
})

beforeEach(() => {
  loadEmployeePii.mockReset()
  selectAllInChunks.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadSupervisorContacts', () => {
  it('does not read or return the number of a non-commander fallback supervisor for a viewer without HR access', async () => {
    selectAllInChunks.mockResolvedValue([sup('d1', 'sa1', 'Security Assistant')])
    const { contacts } = await loadSupervisorContacts({}, ['d1'], false)
    expect(loadEmployeePii).not.toHaveBeenCalled()
    expect(contacts.get('d1')).toMatchObject({ name: 'Name sa1', phone: null, phoneUnavailable: false })
  })

  it('reads the fallback supervisor number for an HR viewer, and the commander number for everyone', async () => {
    selectAllInChunks.mockResolvedValue([sup('d1', 'sa1', 'Security Assistant'), sup('d2', 'dc2', 'Detachment Commander')])
    loadEmployeePii.mockResolvedValue(new Map([['sa1', { contact_number: '0900 000 0001' }], ['dc2', { contact_number: '0900 000 0002' }]]))
    const hr = await loadSupervisorContacts({}, ['d1', 'd2'], true)
    expect(hr.contacts.get('d1')?.phone).toBe('0900 000 0001')
    expect(hr.contacts.get('d2')?.phone).toBe('0900 000 0002')
    loadEmployeePii.mockClear()
    await loadSupervisorContacts({}, ['d1', 'd2'], false)
    expect(loadEmployeePii.mock.calls[0][0]).toEqual(['dc2'])
  })

  it('keeps the supervisor names when only the phone lookup fails', async () => {
    selectAllInChunks.mockResolvedValue([sup('d1', 'dc1', 'Detachment Commander')])
    loadEmployeePii.mockRejectedValue(new Error('pii down'))
    const { contacts, unavailable } = await loadSupervisorContacts({}, ['d1'], false)
    expect(unavailable).toBe(false)
    expect(contacts.get('d1')).toMatchObject({ name: 'Name dc1', phone: null, phoneUnavailable: true })
  })

  it('reports unavailable (not "no supervisor") when the assignment read fails', async () => {
    selectAllInChunks.mockRejectedValue(new Error('db down'))
    const res = await loadSupervisorContacts({}, ['d1'], true)
    expect(res.unavailable).toBe(true)
    expect(res.contacts.size).toBe(0)
  })
})
