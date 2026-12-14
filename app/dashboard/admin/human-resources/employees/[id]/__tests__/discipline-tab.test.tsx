import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const state = vi.hoisted(() => ({
  fail: new Set<string>(),
  truncated: false,
  records: [] as Array<Record<string, unknown>>,
}))

const maybe = <T,>(key: string, value: T): T => {
  if (state.fail.has(key)) throw new Error('read down')
  return value
}

vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('../discipline-information/queries', () => ({
  DEVIATION_ACTIONS_CAP: 200,
  listDeviationActions: async () => maybe('deviations', { rows: state.truncated ? [{ id: 'd1', submitted_at: '2026-03-01T00:00:00Z', action_type: 'for_discipline', deviation_kind: 'Late', deviation_category: null, reason: null }] : [], truncated: state.truncated }),
  listDisciplinaryRecords: async () => maybe('records', state.records),
  listMemorandums: async () => maybe('memos', []),
  listIasRecordsForGuard: async () => maybe('ias', []),
  getGuardArrivalRecord: async () => null,
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canEditSection: () => true }))
vi.mock('../discipline-information/IssueDisciplineForm', () => ({ default: () => <div>issue form</div> }))
vi.mock('../discipline-information/UploadMemorandumForm', () => ({ default: () => <div>upload memo form</div> }))
vi.mock('../_shared/AttachmentLink', () => ({ default: () => null }))
vi.mock('@/components/ias/IasActionsMenu', () => ({ IasActionsMenu: () => null }))

import DisciplineInformationTab from '../discipline-information/DisciplineInformationTab'

const renderTab = async (over: Partial<{ showMemoForm: boolean }> = {}) =>
  render(await DisciplineInformationTab({ employeeId: 'e1', showIssueForm: false, showMemoForm: false, ...over }))

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { cleanup(); state.fail.clear(); state.truncated = false; state.records = []; vi.restoreAllMocks() })

// Failure caught: the tab is an async server component with no boundary below the admin error page, so ONE list read that threw
// replaced the whole employee profile with that page. Each section must own its failure and the rest must still render.
describe('discipline tab on a failed read', () => {
  it('deny: a rejecting records read shows its own alert, and the other sections still render', async () => {
    state.fail.add('records')
    await renderTab()
    expect(screen.getByText("Couldn't load the disciplinary records")).toBeTruthy()
    expect(screen.queryByText('No disciplinary records on file.')).toBeNull()
    expect(screen.getByText('No memorandums uploaded for this employee.')).toBeTruthy()
    expect(screen.getByText('No IAS records on file.')).toBeTruthy()
  })
  it.each([
    ['memos', "Couldn't load the memorandums", 'No memorandums uploaded for this employee.'],
    ['ias', "Couldn't load the IAS records", 'No IAS records on file.'],
    ['deviations', "Couldn't load the routed-for-discipline events", 'No deviation actions routed for discipline.'],
  ])('deny: a failed %s read says so and never "nothing on file"', async (key, alert, emptyText) => {
    state.fail.add(key)
    await renderTab()
    expect(screen.getByText(alert)).toBeTruthy()
    expect(screen.queryByText(emptyText)).toBeNull()
  })
  it('the memo upload form (its link picker needs the records list) is not shown while the records read failed', async () => {
    state.fail.add('records')
    await renderTab({ showMemoForm: true })
    expect(screen.queryByText('upload memo form')).toBeNull()
  })
  it('allow: good empty reads still say there is nothing, with no alert, and the memo form shows', async () => {
    await renderTab({ showMemoForm: true })
    expect(screen.getByText('No disciplinary records on file.')).toBeTruthy()
    expect(screen.getByText('No deviation actions routed for discipline.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('upload memo form')).toBeTruthy()
  })
})

// Failure caught: the deviation read silently stopped at 200 rows, so a guard with more events lost the oldest with no sign of it.
describe('deviation events cap', () => {
  it('says the list is cut at 200 when the read was truncated, and says nothing otherwise', async () => {
    state.truncated = true
    await renderTab()
    expect(screen.getByText('Showing the newest 200 events.')).toBeTruthy()
    cleanup()
    state.truncated = false
    await renderTab()
    expect(screen.queryByText('Showing the newest 200 events.')).toBeNull()
  })
})

// Failure caught: dates were cut with .slice(0, 10) on a UTC timestamp, so an entry made after 4 pm UTC (midnight in Manila) showed the day before.
describe('discipline dates', () => {
  it('shows a record issued 2026-03-01T17:30Z on its Manila day, March 2', async () => {
    state.records = [{
      id: 'r1', outcome: 'verbal_warning', issued_at: '2026-03-01T17:30:00Z', issued_by_name: 'Test Officer',
      resolution_date: null, evidence_url: null, notes: null, prompted_by_deviation_action: null,
    }]
    await renderTab()
    expect(screen.getByText(/March 2, 2026/)).toBeTruthy()
    expect(screen.queryByText(/March 1, 2026/)).toBeNull()
  })
})
