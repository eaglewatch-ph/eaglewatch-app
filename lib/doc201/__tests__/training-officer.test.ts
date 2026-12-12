import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ result: { data: [] as { key: string; value: string | null }[] | null, error: null as unknown } }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: async () => h.result }) }) }),
}))

import { loadTrainingOfficer } from '../training-officer-server'
import { DIRECTORY_TRAINING_OFFICER, TRAINING_OFFICER_KEYS, resolveTrainingOfficer } from '../training-officer'
import { CONTACTS } from '@/lib/guard-guide/contacts'

beforeEach(() => {
  h.result = { data: [], error: null }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

// The directory number (a placeholder unless NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES is set at build time).
const DIRECTORY = { name: null, phone: CONTACTS.find((x) => x.id === 'training-officer')!.phones[0].display }

describe('directory contact', () => {
  it('the guide lists the training officer with the number the notices default to', () => {
    const c = CONTACTS.find((x) => x.id === 'training-officer')
    expect(c).toBeTruthy()
    expect(c!.phones[0].display).toBe(DIRECTORY.phone)
    expect(c!.phones[0].e164).toMatch(/^\+63\d{10}$/)
    expect(DIRECTORY_TRAINING_OFFICER).toEqual(DIRECTORY)
  })
})

describe('resolveTrainingOfficer', () => {
  it('no settings: the directory values', () => {
    expect(resolveTrainingOfficer([])).toEqual(DIRECTORY)
    expect(resolveTrainingOfficer(null)).toEqual(DIRECTORY)
  })
  it('a blank setting falls back per field', () => {
    expect(resolveTrainingOfficer([{ key: TRAINING_OFFICER_KEYS.name, value: '  ' }, { key: TRAINING_OFFICER_KEYS.phone, value: '0917 000 0000' }]))
      .toEqual({ name: null, phone: '0917 000 0000' })
  })
})

describe('loadTrainingOfficer', () => {
  it('no settings: the directory values', async () => {
    expect(await loadTrainingOfficer()).toEqual(DIRECTORY)
  })
  it('both settings win', async () => {
    h.result = { data: [{ key: 'doc201_training_officer_name', value: 'Ana Reyes' }, { key: 'doc201_training_officer_phone', value: '0917 000 0000' }], error: null }
    expect(await loadTrainingOfficer()).toEqual({ name: 'Ana Reyes', phone: '0917 000 0000' })
  })
  it('a read error: the directory values', async () => {
    h.result = { data: null, error: { code: 'x' } }
    expect(await loadTrainingOfficer()).toEqual(DIRECTORY)
  })
})
