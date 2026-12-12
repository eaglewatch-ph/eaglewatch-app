import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// View-only admins (Website Leads view, no edit) read the queue but get no controls that
// mutate: every one maps to an action behind requireAdminSectionEdit / requireSectionEdit.
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))

import { buildApplicationConfig, buildInquiryConfig, type LeadsWiring } from './configs'
import type { ApplicationRow, InquiryRow } from '@/lib/website-leads/types'

const NOW = Date.parse('2026-11-12T04:00:00Z')
const noop = vi.fn(async () => ({ ok: true as const }))

const wiring = (over: Partial<LeadsWiring>): LeadsWiring => ({
  onTransition: noop, onAssign: noop,
  onEmailProposal: vi.fn(async () => ({ ok: true as const, sentAt: '2026-11-12T04:00:00Z' })),
  openDoc: vi.fn(async () => ({ ok: true as const })),
  onBulkScaffold: vi.fn(async () => ({ ok: true as const, matched: 0, created: 0, skipped: 0 })),
  onScheduleSurvey: noop, onCancelSurvey: noop, onUpdateDetails: noop, onDelete: noop, onUndo: noop, onRewind: noop,
  canManage: false, canEdit: false, viewerId: 'u-viewer', serverNowMs: NOW,
  admins: [{ id: 'u-ada', name: 'Ada Admin' }], table: 'website_inquiries', ...over,
})

const history = [
  { actor: 'u-viewer', from: 'new', to: 'contacted', reason: null, at: '2026-11-12T01:00:00Z' },
  { actor: 'u-viewer', from: 'contacted', to: 'qualified', reason: null, at: '2026-11-12T02:00:00Z' },
]

const inquiry = (over: Partial<InquiryRow> = {}): InquiryRow => ({
  id: 'i1', created_at: '2026-11-10T00:00:00Z', status: 'qualified', company: 'Acme Corp', contact_person: 'Pat',
  email: 'pat@example.test', phone: null, num_guards: 3, site_details: 'Warehouse', lang: 'en', source: null,
  assigned_to: 'u-ada', assignee_name: 'Ada Admin', status_history: history, converted: null,
  converted_detachment_name: null, proposal_sent_at: null, client_scaffold: null,
  survey: { date: '2026-11-20', note: null }, duplicates: [], ...over,
})

const application = (over: Partial<ApplicationRow> = {}): ApplicationRow => ({
  id: 'a1', created_at: '2026-11-10T00:00:00Z', status: 'screening', full_name: 'Jo Applicant', mobile: '0900',
  position: 'Guard', license_no: null, experience: null, lang: 'en', source: null, assigned_to: null,
  assignee_name: null,
  status_history: [{ actor: 'u-viewer', from: 'new', to: 'screening', reason: null, at: '2026-11-12T02:00:00Z' }], hired_employee_id: null, hired_employee_name: null,
  offer_accepted_at: null, documents: [{ type: 'nbi', path: 'a1/nbi.pdf', name: 'nbi.pdf', at: '2026-11-11T00:00:00Z' }],
  ...over,
})

const expanded = (w: LeadsWiring, row: InquiryRow) =>
  render(<>{buildInquiryConfig(w).expandedContent!(row)}</>)

describe('Website Leads inquiry controls follow canEdit', () => {
  it('shows every edit control to an editing manager', () => {
    expanded(wiring({ canEdit: true, canManage: true }), inquiry())
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Undo/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Email proposal/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reschedule' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel survey' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Rewind' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Edit details' })).toBeTruthy()
  })

  it('shows a view-only admin the lead but none of the edit controls', () => {
    expanded(wiring({}), inquiry())
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getAllByText('Ada Admin').length).toBeGreaterThan(0)
    for (const name of [/^Undo/, /Email proposal/, 'Reschedule', 'Cancel survey', 'Rewind', 'Edit details', /^Delete/]) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    // Reading stays: PDF + calendar download are view-gated routes.
    expect(screen.getByText('Download proposal (PDF)')).toBeTruthy()
    expect(screen.getByText('Download .ics')).toBeTruthy()
  })

  it('offers a view-only admin no survey request form when none is booked', () => {
    expanded(wiring({}), inquiry({ survey: null }))
    expect(screen.queryByText('Request site survey')).toBeNull()
  })

  it('drops the quick action, keyboard shortcuts and bulk scaffold for a viewer', () => {
    const viewer = buildInquiryConfig(wiring({}))
    const quick = viewer.columns.find((c) => c.id === 'quick')!
    render(<>{quick.render(inquiry({ status: 'new', status_history: [] }), 0)}</>)
    expect(screen.queryByRole('button', { name: /Mark contacted/ })).toBeNull()
    expect(viewer.keyboardShortcuts).toBe(false)
    expect(viewer.bulkActions).toBeUndefined()

    const editor = buildInquiryConfig(wiring({ canEdit: true }))
    render(<>{editor.columns.find((c) => c.id === 'quick')!.render(inquiry({ status: 'new', status_history: [] }), 0)}</>)
    expect(screen.getByRole('button', { name: /Mark contacted/ })).toBeTruthy()
    expect(editor.keyboardShortcuts).toBe(true)
    expect(editor.bulkActions?.enabled).toBe(true)
  })
})

describe('Website Leads status moves follow canEdit', () => {
  it.each([
    ['inquiries', buildInquiryConfig],
    ['applications', buildApplicationConfig],
  ] as const)('offers a view-only admin no %s transitions and never calls the server action', async (_n, build) => {
    const onTransition = vi.fn(async () => ({ ok: true as const }))
    const viewer = build(wiring({ onTransition }))
    const lists = Object.values(viewer.allowedTransitions)
    expect(lists.length).toBeGreaterThan(0)
    for (const targets of lists) expect(targets).toEqual([])
    const res = await viewer.onTransition('r1', 'new', 'contacted')
    expect(res.ok).toBe(false)
    expect(onTransition).not.toHaveBeenCalled()
  })

  it.each([
    ['inquiries', buildInquiryConfig],
    ['applications', buildApplicationConfig],
  ] as const)('keeps the full %s transitions and the live action for an editor', async (_n, build) => {
    const onTransition = vi.fn(async () => ({ ok: true as const }))
    const editor = build(wiring({ onTransition, canEdit: true }))
    expect(Object.values(editor.allowedTransitions).some((t) => t.length > 0)).toBe(true)
    await editor.onTransition('r1', 'new', 'contacted')
    expect(onTransition).toHaveBeenCalledWith('r1', 'new', 'contacted')
  })
})

describe('Website Leads application controls follow canEdit', () => {
  const appExpanded = (w: LeadsWiring) =>
    render(<>{buildApplicationConfig({ ...w, table: 'website_applications' }).expandedContent!(application())}</>)

  it('lets an editor open uploaded documents and assign', () => {
    appExpanded(wiring({ canEdit: true }))
    expect(screen.getByRole('button', { name: /nbi\.pdf/ })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Undo/ })).toBeTruthy()
  })

  it('lists the documents to a viewer without a button to open them', () => {
    appExpanded(wiring({}))
    expect(screen.getByText('nbi.pdf')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /nbi\.pdf/ })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull()
    expect(buildApplicationConfig(wiring({ table: 'website_applications' })).keyboardShortcuts).toBe(false)
  })
})
