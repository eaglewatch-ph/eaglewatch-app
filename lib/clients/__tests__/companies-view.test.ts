import { describe, expect, it } from 'vitest'
import { filterCompanies, sortCompanies, missingClientIdCount, companiesCsvColumns } from '../companies-view'
import { toCsvString } from '@/lib/dashboard/csv-export'
import type { Client } from '@/types/master-lists'

const c = (id: string, name: string, n: number | null, g: string | null = null) =>
  ({ id, name, client_number: n, client_group_id: g } as unknown as Client)
const rows = [c('1', 'Alveo Land Corp.', 131, 'g1'), c('2', 'Omega Healthcare', 53), c('3', 'Zeta', null, 'g1'), c('4', 'Beta 53 Inc', 1530)]
const names = { g1: 'Ayala Properties' }
const f = (o: Partial<Parameters<typeof filterCompanies>[1]>) => ({ q: '', groupId: '', missingOnly: false, ...o })

describe('filterCompanies', () => {
  it('digits match Client ID exactly or as a prefix, and names containing them', () =>
    expect(filterCompanies(rows, f({ q: '53' }), names).map((r) => r.id)).toEqual(['2', '4']))
  it('text matches name and group name', () => expect(filterCompanies(rows, f({ q: 'ayala' }), names).map((r) => r.id)).toEqual(['1', '3']))
  it('group filter and "No group"', () => {
    expect(filterCompanies(rows, f({ groupId: 'g1' }), names).map((r) => r.id)).toEqual(['1', '3'])
    expect(filterCompanies(rows, f({ groupId: 'none' }), names).map((r) => r.id)).toEqual(['2', '4'])
  })
  it('missing only', () => expect(filterCompanies(rows, f({ missingOnly: true }), names).map((r) => r.id)).toEqual(['3']))
})
it('sortCompanies by Client ID puts blanks last, ties by name', () =>
  expect(sortCompanies(rows, 'client_number').map((r) => r.id)).toEqual(['2', '1', '4', '3']))
it('sortCompanies by name leaves the (name-ordered) input as is', () =>
  expect(sortCompanies(rows, 'name')).toBe(rows))
it('missingClientIdCount', () => expect(missingClientIdCount(rows)).toBe(1))
it('CSV columns and escaping', () => {
  const csv = toCsvString([{ ...rows[0], is_dmc_enabled: true, group_name: 'Ayala Properties', detachments: 4 } as never], companiesCsvColumns)
  expect(csv.split('\n')[0]).toBe('Client ID,Client Name,Group,DMC,Detachments')
  expect(csv.split('\n')[1]).toBe('131,Alveo Land Corp.,Ayala Properties,Yes,4')
})
