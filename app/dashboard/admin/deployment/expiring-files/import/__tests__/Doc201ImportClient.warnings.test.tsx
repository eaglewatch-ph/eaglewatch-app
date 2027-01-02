import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'

const parseDoc201Import = vi.fn()
const commitDoc201Import = vi.fn()
const setDoc201PreviewAsOfDate = vi.fn()
vi.mock('../actions', () => ({
  parseDoc201Import: (...a: unknown[]) => parseDoc201Import(...a),
  commitDoc201Import: (...a: unknown[]) => commitDoc201Import(...a),
  discardDoc201Import: vi.fn(),
  setDoc201PreviewAsOfDate: (...a: unknown[]) => setDoc201PreviewAsOfDate(...a),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import Doc201ImportClient from '../Doc201ImportClient'

// Synthetic data only.
const stats = {
  rowsRead: 400, matchedByCode: 390, matchedByName: 5, skippedTerminal: 0, unmatched: 0, unmatchedRows: [],
  recordsCreated: 12, recordsUpdated: 345, licensesCreated: 0, licensesUpdated: 0,
  renewed: 3, newlyExpired: 1, wentBlank: 2, totalExpiredActiveScope: 7, renewalConflicts: 0,
}
const preview = {
  importId: 'new-1', stats, fileDate: '2026-10-30', sourceFilename: 'new.xls', renewalConflicts: [], datesMovedEarlier: [],
  absentOptionalColumns: [], ignoredDateColumns: [], fileDateConflict: null, inferredAsOf: null, asOfStaleness: null,
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

async function openPreview(p: { stats?: object; [k: string]: unknown } = {}) {
  const { stats: s, ...rest } = p
  parseDoc201Import.mockResolvedValueOnce({ ok: true, preview: { ...preview, ...rest, stats: { ...stats, ...s } } })
  render(<Doc201ImportClient unfinished={[]} />)
  fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
  await screen.findByRole('heading', { name: 'Preview import' })
  // The heading lands before the parse transition has finished (the button then reads "Importing…" and is disabled); wait for it to settle so
  // the synchronous queries in each case do not race it.
  await screen.findByRole('button', { name: 'Confirm import' })
}

describe('Doc201ImportClient — columns the file does not carry', () => {
  it('shows the licence tiles as skipped, not 0, when the LESC column is absent', async () => {
    await openPreview({ absentOptionalColumns: ['lesc'], stats: { absentOptionalColumns: ['lesc'] } })
    for (const label of ['Licences to write', 'Licences to update']) {
      const tile = screen.getByText(label).parentElement!
      expect(within(tile).getByText('Skipped')).toBeInTheDocument()
      expect(within(tile).getByText('Not in this file')).toBeInTheDocument()
    }
  })

  it('keeps the numeric licence tiles when the column is present', async () => {
    await openPreview({ stats: { licensesCreated: 4, licensesUpdated: 9 } })
    expect(within(screen.getByText('Licences to write').parentElement!).getByText('4')).toBeInTheDocument()
    expect(within(screen.getByText('Licences to update').parentElement!).getByText('9')).toBeInTheDocument()
    expect(screen.queryByText('Skipped')).toBeNull()
  })

  it('says, per absent column, that those dates are skipped this round', async () => {
    await openPreview({ absentOptionalColumns: ['lesc', 'chest_xray'], stats: { absentOptionalColumns: ['lesc', 'chest_xray'] } })
    expect(screen.getByText(/Security License \(LESC\): those dates are skipped this round — not changed and not cleared\./)).toBeInTheDocument()
    expect(screen.getByText(/Chest X-Ray \(PA\): those dates are skipped this round — not changed and not cleared\./)).toBeInTheDocument()
  })

  // Failure caught: the early `return null` in PreviewNotices hides the notice
  // when a new HR expiry column is the only thing to say about the file.
  it('names expiry columns the import does not read, in file order, when it is the only notice', async () => {
    await openPreview({ ignoredDateColumns: ['License Training Certificates Expiration', 'Firearm Permit Expiration'] })
    expect(screen.getByText('Columns this import does not read')).toBeInTheDocument()
    const items = screen.getAllByText(/its dates are not saved\./)
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('License Training Certificates Expiration')
    expect(items[1]).toHaveTextContent('Firearm Permit Expiration')
  })

  it('reads "not in this file" for an absent Chest PA row in the per-type table, zeros for the rest', async () => {
    await openPreview({ absentOptionalColumns: ['chest_xray'], stats: { absentOptionalColumns: ['chest_xray'] } })
    const rows = screen.getAllByText('Not in this file — left as it is')
    expect(rows).toHaveLength(1)
    expect(rows[0].closest('tr')).toHaveTextContent('Chest PA')
  })

  it('the done sentence notes skipped licences when the column was absent', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, absentOptionalColumns: ['lesc'] }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    const done = await screen.findByText(/Import committed/)
    expect(done).toHaveTextContent('security licences skipped (column not in file)')
    expect(done).toHaveTextContent('2 went blank')
  })

  // Failure caught: the done screen showing a blank or "0" total when the count after the save could not be read (#829).
  it('shows the expired total as not available, not 0, when it could not be counted', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, totalExpiredActiveScope: null }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    await screen.findByText(/Import committed/)
    const tile = screen.getByText('Total expired (active scope)').parentElement!
    expect(within(tile).getByText('Not available')).toBeInTheDocument()
    expect(within(tile).getByText('The count could not be read')).toBeInTheDocument()
    expect(within(tile).queryByText('0')).toBeNull()
  })

  // Failure caught: the preview showing the not-yet-counted expired total as 0 (#863), or the done screen losing the counted one.
  it('leaves the expired total off the preview and shows the committed count when done', async () => {
    await openPreview({ stats: { totalExpiredActiveScope: 0 } })
    expect(screen.queryByText('Total expired (active scope)')).toBeNull()
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, totalExpiredActiveScope: 41 }, renewalConflicts: [], datesMovedEarlier: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }))
    await screen.findByText(/Import committed/)
    expect(within(screen.getByText('Total expired (active scope)').parentElement!).getByText('41')).toBeInTheDocument()
  })
})

describe('Doc201ImportClient — guard codes shared by different people', () => {
  const group = (over: object = {}) => ({
    guardCode: '7001',
    rows: [
      { rowIndex: 4, name: 'Alpha, Ana A.', fileStatus: 'Active' },
      { rowIndex: 9, name: 'Zulu, Old O.', fileStatus: 'Resigned' },
    ],
    usedRowIndex: 9,
    app: { fullName: 'Alpha, Ana A.', status: 'on_duty' },
    effect: 'applied',
    usedRowMatchesApp: false,
    ...over,
  })

  it('shows the table with names, statuses, the used row and a loud callout when an active guard gets another person’s row', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [group()], identicalRepeats: 3 } } })
    expect(screen.getByRole('alert')).toHaveTextContent('1 active guard will receive dates from a different person’s row')
    expect(screen.getByText('Guard codes shared by different people (1)')).toBeInTheDocument()
    expect(screen.getByText(/When the app has the code, the import uses\s+the last row for it; when no guard has it, each row is matched by name on its own/)).toBeInTheDocument()
    expect(screen.getByText(/3 more rows repeat the same person under one code/)).toBeInTheDocument()
    const row = screen.getByText('7001').closest('tr')!
    expect(row).toHaveTextContent('#4 Alpha, Ana A. (Active)')
    expect(row).toHaveTextContent('#9 Zulu, Old O. (Resigned)')
    expect(within(row).getAllByText('used')).toHaveLength(1)
    expect(row).toHaveTextContent('Alpha, Ana A. (on_duty)')
    expect(row).toHaveTextContent('Applied — row #9 is not the app\'s guard')
  })

  it('no callout when every applied last row is the app’s own guard', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [group({ usedRowMatchesApp: true }), group({ guardCode: '7002', effect: 'skipped_terminal', usedRowMatchesApp: false })], identicalRepeats: 0 } } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Guard codes shared by different people (2)')).toBeInTheDocument()
    expect(screen.getByText('Skipped (guard is terminated)')).toBeInTheDocument()
  })

  it('says which row is used when it lies outside the group, and marks no group row as used', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [group({ usedRowIndex: 12, usedRowMatchesApp: true, usedRowOutsideGroup: { rowIndex: 12, guardCode: '999', name: 'Alpha, Ana A.' } })], identicalRepeats: 0 } } })
    const row = screen.getByText('7001').closest('tr')!
    expect(row).toHaveTextContent('Used: row #12 under code 999 (Alpha, Ana A.) — none of the rows above.')
    expect(within(row).queryByText('used')).toBeNull()
  })

  it('labels the last row of a terminated group as one that would be used', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [group({ effect: 'skipped_terminal', usedRowMatchesApp: false })], identicalRepeats: 0 } } })
    expect(within(screen.getByText('7001').closest('tr')!).getByText('would be used')).toBeInTheDocument()
  })

  it('lists a separate outcome for each row of a code the app does not have', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [{
      guardCode: '600',
      rows: [
        { rowIndex: 1, name: 'Alpha, Ana A.', fileStatus: 'Active' },
        { rowIndex: 2, name: 'Charlie, Cy C.', fileStatus: 'Active' },
        { rowIndex: 3, name: 'Zulu, Old O.', fileStatus: 'Resigned' },
      ],
      usedRowIndex: null,
      app: null,
      effect: 'mixed',
      usedRowMatchesApp: true,
      rowOutcomes: [
        { rowIndex: 1, effect: 'applied', guardName: 'Alpha, Ana A.', used: true },
        { rowIndex: 2, effect: 'applied', guardName: 'Charlie, Cy C.', used: true },
        { rowIndex: 3, effect: 'unmatched', guardName: null, used: false, reason: 'no_match' },
      ],
    }], identicalRepeats: 0 } } })
    expect(screen.queryByRole('alert')).toBeNull()
    const row = screen.getByText('600').closest('tr')!
    expect(row).toHaveTextContent('applied to Alpha, Ana A.')
    expect(row).toHaveTextContent('applied to Charlie, Cy C.')
    expect(row).toHaveTextContent('not applied (No matching guard)')
    expect(row).toHaveTextContent('Matched by name, row by row: 2 applied, 1 not applied')
    expect(within(row).queryByText('used')).toBeNull()
  })

  it('shows the ambiguous-name reason for an unmatched row of a code the app does not have', async () => {
    await openPreview({ stats: { sharedCodes: { groups: [{
      guardCode: '610',
      rows: [
        { rowIndex: 1, name: 'Foxtrot, Fe F.', fileStatus: 'Active' },
        { rowIndex: 2, name: 'Zulu, Old O.', fileStatus: 'Resigned' },
      ],
      usedRowIndex: null,
      app: null,
      effect: 'unmatched',
      usedRowMatchesApp: false,
      rowOutcomes: [
        { rowIndex: 1, effect: 'unmatched', guardName: null, used: false, reason: 'ambiguous_name' },
        { rowIndex: 2, effect: 'unmatched', guardName: null, used: false, reason: 'no_match' },
      ],
    }], identicalRepeats: 0 } } })
    const row = screen.getByText('610').closest('tr')!
    expect(row).toHaveTextContent('not applied (Ambiguous name (multiple guards match))')
    expect(row).toHaveTextContent('not applied (No matching guard)')
  })

  it('renders nothing for an older batch without the field or with no groups', async () => {
    await openPreview({})
    expect(screen.queryByText(/Guard codes shared by different people/)).toBeNull()
    cleanup()
    await openPreview({ stats: { sharedCodes: { groups: [], identicalRepeats: 5 } } })
    expect(screen.queryByText(/Guard codes shared by different people/)).toBeNull()
  })

  it('the done view shows the section in the past tense', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, sharedCodes: { groups: [group()], identicalRepeats: 0 } }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('1 active guard received dates from a different person’s row')
  })
})

describe('Doc201ImportClient — code matches a guard but the name is different', () => {
  const mismatch = (over: object = {}) => ({
    employeeId: 'e-7003', guardCode: '7003', rowIndex: 14, fileName: 'Zulu, Old O.', app: { fullName: 'Alpha, Ana A.', status: 'on_duty' }, ...over,
  })

  it('lists the code, the file name and the app guard before confirming', async () => {
    await openPreview({ stats: { codeNameMismatches: [mismatch(), mismatch({ guardCode: '7004', rowIndex: 20, fileName: 'Yankee, Yo Y.' })] } })
    expect(screen.getByText('Code matches a guard but the name is different (2)')).toBeInTheDocument()
    const row = screen.getByText('7003').closest('tr')!
    expect(within(row).getByText(/Zulu, Old O\./)).toBeInTheDocument()
    expect(within(row).getByText('Alpha, Ana A. (on_duty)')).toBeInTheDocument()
    expect(screen.getByText(/Confirming puts these dates on the app/)).toBeInTheDocument()
  })

  it('renders nothing for an older batch without the field or with an empty list', async () => {
    await openPreview({})
    expect(screen.queryByText(/Code matches a guard but the name is different/)).toBeNull()
    cleanup()
    await openPreview({ stats: { codeNameMismatches: [] } })
    expect(screen.queryByText(/Code matches a guard but the name is different/)).toBeNull()
  })

  it('the done view shows the section too', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, codeNameMismatches: [mismatch()] }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    expect(await screen.findByText('Code matches a guard but the name is different (1)')).toBeInTheDocument()
    expect(screen.getByText(/The row was applied to the app.s guard by code/)).toBeInTheDocument()
    expect(screen.queryByText(/cancel/)).toBeNull()
  })
})

describe('Doc201ImportClient — HR says guards left but the app has them active', () => {
  const disagreement = (over: object = {}) => ({
    employeeId: 'e-7101', guardCode: '7101', rowIndex: 9, fileName: 'Kilo, Kai K.', fileStatus: 'Dismissed',
    appFullName: 'Kilo, Kai Kevin', appStatus: 'on_duty', ...over,
  })
  const title = (n: number) => `HR says these guards left, but the app still has them active (${n})`

  it('lists the code, HR status, app status and a profile link', async () => {
    await openPreview({ stats: { statusDisagreements: [disagreement(), disagreement({ employeeId: 'e-7102', guardCode: '7102', rowIndex: 10, fileStatus: 'AWOL - Permanent' })] } })
    expect(screen.getByText(title(2))).toBeInTheDocument()
    const row = screen.getByText('7101').closest('tr')!
    expect(within(row).getByText('Dismissed')).toBeInTheDocument()
    expect(within(row).getByText('Kilo, Kai Kevin')).toBeInTheDocument()
    expect(screen.getByText(/are the same person before recording the exit/)).toBeInTheDocument()
    expect(within(row).getByText('On Duty')).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Open profile' })).toHaveAttribute('href', '/dashboard/admin/human-resources/employees/e-7101')
    expect(screen.getByText(/Importing does not change their status/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm import' })).toBeEnabled()
  })

  it('renders nothing for an older batch without the field or with an empty list', async () => {
    await openPreview({})
    expect(screen.queryByText(/HR says these guards left/)).toBeNull()
    cleanup()
    await openPreview({ stats: { statusDisagreements: [] } })
    expect(screen.queryByText(/HR says these guards left/)).toBeNull()
  })

  it('the done view shows the section in the past tense', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, statusDisagreements: [disagreement()] }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    expect(await screen.findByText(title(1))).toBeInTheDocument()
    expect(screen.getByText(/The import did not change their status/)).toBeInTheDocument()
  })
})

describe('Doc201ImportClient — dates moving earlier', () => {
  const earlier = [
    { guardName: 'Test Guard One', guardCode: '9001', docLabel: 'Barangay', existing: '2027-01-15', incoming: '2026-03-01' },
    { guardName: 'Test Guard Two', guardCode: null, docLabel: 'Security License (LESC)', existing: '2030-01-01', incoming: '2026-01-01' },
  ]
  const tileValue = () => screen.getByText('Dates moved earlier').parentElement!

  it('preview shows the tile, the table, its columns and the saved-date wording', async () => {
    await openPreview({ datesMovedEarlier: earlier, stats: { datesMovedEarlier: 2 } })
    expect(within(tileValue()).getByText('2')).toHaveClass('text-amber-700')
    const summary = screen.getByText('Dates moving earlier — file date will be saved')
    const details = summary.closest('details')!
    expect(details).toHaveAttribute('open')
    expect(within(details).getByText(/Confirming saves the file's date\. Check with HR first if any look wrong\./)).toBeInTheDocument()
    expect(within(details).getByText('Current expiry')).toBeInTheDocument()
    expect(within(details).getByText('File expiry (will be saved)')).toBeInTheDocument()
    expect(within(details).getByText('Test Guard One (9001)').closest('tr')).toHaveTextContent('Barangay2027-01-152026-03-01')
    expect(within(details).getByText('Test Guard Two').closest('tr')).toHaveTextContent('Security License (LESC)')
    expect(within(details).queryByText(/Showing the first/)).toBeNull()
  })

  it('preview shows a muted 0 tile and no table when nothing moves earlier', async () => {
    await openPreview({ datesMovedEarlier: [], stats: { datesMovedEarlier: 0 } })
    expect(within(tileValue()).getByText('0')).toHaveClass('text-gray-900')
    expect(screen.queryByText(/Dates moving earlier/)).toBeNull()
  })

  it('stats from before the field existed render a 0 tile and no table', async () => {
    await openPreview({ datesMovedEarlier: [] })
    expect(within(tileValue()).getByText('0')).toBeInTheDocument()
    expect(screen.queryByText(/Dates moving earlier/)).toBeNull()
  })

  it('names the true total when the row list is capped', async () => {
    await openPreview({ datesMovedEarlier: earlier, stats: { datesMovedEarlier: 250 } })
    const details = screen.getByText('Dates moving earlier — file date will be saved').closest('details')!
    expect(within(details).getByText('250')).toBeInTheDocument()
    expect(within(details).getByText('Showing the first 2 of 250.')).toBeInTheDocument()
  })

  it('the done view shows the past-tense title, wording and column names', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, datesMovedEarlier: 2 }, renewalConflicts: [], datesMovedEarlier: earlier })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    const details = (await screen.findByText('Dates moved earlier — file date saved')).closest('details')!
    expect(within(details).getByText(/the file's date was saved\. Check these with HR\./)).toBeInTheDocument()
    expect(within(details).getByText('Previous expiry')).toBeInTheDocument()
    expect(within(details).getByText('File expiry (saved)')).toBeInTheDocument()
    expect(within(screen.getByText('Dates moved earlier').parentElement!).getByText('2')).toBeInTheDocument()
    expect(within(details).queryByText(/may have been left as they are/)).toBeNull()
  })

  it('the done view says some may have been left as they are when the server could not verify them', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, datesMovedEarlier: 2 }, renewalConflicts: [], datesMovedEarlier: earlier, datesMovedEarlierUnverified: true })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    const details = (await screen.findByText('Dates moved earlier — file date saved')).closest('details')!
    expect(within(details).getByText('Some of these may have been left as they are because they changed after this import started.')).toBeInTheDocument()
  })
})

describe('Doc201ImportClient — dates from the tracker sheet', () => {
  const kept = (n: number, kind: 'old_date' | 'new_date', incoming: string) => ({
    employeeId: `e${n}`, documentTypeId: 't-nbi', guardName: `Guard ${n}`, guardCode: `700${n}`, docLabel: 'NBI', existing: '2027-03-01', incoming, kind,
  })
  const trackerDatesKept = [kept(1, 'new_date', '2027-06-01'), kept(2, 'old_date', '2026-09-01')]
  const open = () => openPreview({ source: 'old_system', trackerDatesKept, stats: { trackerDatesKept: 2 } })
  const box = (name: string) => screen.getByRole('checkbox', { name: `Use the file's date for ${name}, NBI`, hidden: true })

  // Failure caught: a pre-ticked choice lets a tracker-sheet file upload as the old system, unprotected.
  it('ticks neither source at first and requires a choice', () => {
    render(<Doc201ImportClient unfinished={[]} />)
    for (const name of ['HR\'s old system (201 expiration list)', 'HR\'s tracker sheet']) {
      const radio = screen.getByRole('radio', { name })
      expect(radio).not.toBeChecked()
      expect(radio).toBeRequired()
    }
  })

  // Failure caught: the tick is shown but never sent, so the file's date is silently not used.
  it('sends exactly the ticked rows with Confirm', async () => {
    commitDoc201Import.mockResolvedValueOnce({ error: 'no' })
    await open()
    fireEvent.click(box('Guard 2 (7002)'))
    expect(screen.getByText('1 ticked to use the file\'s date')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }))
    await screen.findByText('no')
    expect(commitDoc201Import).toHaveBeenCalledWith({ importId: 'new-1', acceptHeld: [{ employeeId: 'e2', documentTypeId: 't-nbi', existing: '2027-03-01', incoming: '2026-09-01' }] })
  })

  // Failure caught: a tick survives onto a preview whose figures were recomputed, and applies to it unseen.
  it('drops the ticks when a new preview replaces the old one', async () => {
    setDoc201PreviewAsOfDate.mockResolvedValueOnce({ ok: true, preview: { ...preview, source: 'old_system', trackerDatesKept, fileDate: '2026-10-29', stats: { ...stats, trackerDatesKept: 2 } } })
    await open()
    fireEvent.click(box('Guard 1 (7001)'))
    fireEvent.click(screen.getByRole('button', { name: 'Change as-of date' }))
    fireEvent.change(screen.getByLabelText('As of'), { target: { value: '2026-10-29' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await screen.findByText('0 ticked to use the file\'s date')
    expect(box('Guard 1 (7001)')).not.toBeChecked()
  })
})
