import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../StatusDropdown', () => ({ default: () => null }))
vi.mock('../DetachmentRowActions', () => ({ default: () => null }))

import { buildDetachmentColumns, buildDetachmentMobileFields, type DetachmentRow } from '../detachment-config'

afterEach(cleanup)

const base: DetachmentRow = {
  id: 'd', detachment_id: '1', name: 'Plain Store', area: null, city: null, status: 'operational', client_id: null,
  client_name: null, client_number: null, client_group_name: null, contact_number: null, email: null, address_1: null, address_2: null, uniform_type: null,
  duty_ds_start: null, start_date: null, end_date: null, dc_name: null, dc_contact: null, roster_cluster_ids: ['d'],
  drift: { status: 'none', sortValue: null, tooltip: null }, completeness: 0, relation: null,
}
const sub: DetachmentRow = { ...base, id: 's', name: 'Eton Annex', relation: { kind: 'sub', mainName: 'Store 126' } }
const main: DetachmentRow = { ...base, id: 'm', name: 'Store 126', relation: { kind: 'main', subCount: 2 } }
const oneSub: DetachmentRow = { ...base, id: 'm1', name: 'Solo Main', relation: { kind: 'main', subCount: 1 } }

const nameCol = () => buildDetachmentColumns({ canEdit: true, canRoster: true }).find((c) => c.id === 'name')!
const mobilePrimary = () => buildDetachmentMobileFields({ canEdit: true, canRoster: true }).primary

describe('Name column relation pill', () => {
  it('a sub shows "Sub of {main}" next to its name link', () => {
    render(<>{nameCol().render(sub, 0)}</>)
    expect(screen.getByRole('link', { name: 'Eton Annex' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/s')
    expect(screen.getByText('Sub of Store 126')).toBeInTheDocument()
  })
  it('a main shows "Main · N subs" (singular for one)', () => {
    render(<>{nameCol().render(main, 0)}</>)
    expect(screen.getByText('Main · 2 subs')).toBeInTheDocument()
    cleanup()
    render(<>{nameCol().render(oneSub, 0)}</>)
    expect(screen.getByText('Main · 1 sub')).toBeInTheDocument()
  })
  it('a detachment with no relation shows no pill', () => {
    render(<>{nameCol().render(base, 0)}</>)
    expect(screen.getByRole('link', { name: 'Plain Store' })).toBeInTheDocument()
    expect(screen.queryByText(/Sub of|Main ·/)).toBeNull()
  })
})

describe('mobile primary field relation pill', () => {
  it.each([[sub, 'Sub of Store 126'], [main, 'Main · 2 subs']] as const)('%# renders the same pill as the table', (row, text) => {
    render(<>{mobilePrimary()(row)}</>)
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: row.name })).toBeInTheDocument()
  })
  it('no relation, no pill', () => {
    render(<>{mobilePrimary()(base)}</>)
    expect(screen.queryByText(/Sub of|Main ·/)).toBeNull()
  })
})

describe('Client ID and Group columns', () => {
  const col = (id: string) => buildDetachmentColumns({ canEdit: true, canRoster: true }).find((c) => c.id === id)!
  const withClient: DetachmentRow = { ...base, client_name: 'Omega Healthcare', client_number: 53, client_group_name: 'Omega Group' }

  it('sit right after Company, sortable by their own keys', () => {
    const ids = buildDetachmentColumns({ canEdit: true, canRoster: true }).map((c) => c.id)
    expect(ids.slice(ids.indexOf('company'), ids.indexOf('company') + 3)).toEqual(['company', 'client_number', 'client_group'])
    expect(col('client_number').sortable).toEqual({ key: 'client_number', kind: 'number' })
    expect(col('client_group').sortable).toEqual({ key: 'client_group' })
  })
  it('Group column is left out when no Client Group exists, and Client ID stays', () => {
    const ids = buildDetachmentColumns({ canEdit: true, canRoster: true, showClientGroup: false }).map((c) => c.id)
    expect(ids).not.toContain('client_group')
    expect(ids).toContain('client_number')
  })
  it('show the values, or a dash when the company has none', () => {
    render(<><span>{col('client_number').render(withClient, 0)}</span><span>{col('client_group').render(withClient, 0)}</span></>)
    expect(screen.getByText('53')).toBeInTheDocument()
    expect(screen.getByText('Omega Group')).toBeInTheDocument()
    cleanup()
    render(<>{col('client_number').render(base, 0)}|{col('client_group').render(base, 0)}</>)
    expect(screen.getByText('—|—')).toBeInTheDocument()
  })
  it('the mobile secondary line appends the Client ID in brackets only when there is one', () => {
    const secondary = buildDetachmentMobileFields({ canEdit: true, canRoster: true }).secondary!
    render(<>{secondary(withClient)}</>)
    expect(screen.getByText('1 · Omega Healthcare (53)')).toBeInTheDocument()
    cleanup()
    render(<>{secondary({ ...withClient, client_number: null })}</>)
    expect(screen.getByText('1 · Omega Healthcare')).toBeInTheDocument()
  })
})
