import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import type { DetachmentPanelData } from '../panel-data'

const data: DetachmentPanelData = {
  rosterCounts: { on_duty: 3, incoming: 0, leave: 0, awol: 0 },
  pool: { kind: 'own', mainId: 'M', subCount: 1, authorized: 5, onDuty: 6, incoming: 0, regDs: 3, regNs: 2, augDs: 0, augNs: 0 },
  idof: { ds: 2, ns: 1, dsAug: 0, nsAug: 0, validUntil: null },
  pendingMovements: 0, flaggedMovements: 0, pendingRequests: 0, openIas: 0, pendingItems: [],
  contacts: {
    detachmentPhone: null, phoneFailed: false, commanders: [], others: [], supervisorsFailed: false,
    numbersFailed: false, otherNumbersVisible: false, canOpenProfile: false,
  },
}

vi.mock('../panel-data', () => ({ getDetachmentPanelData: () => Promise.resolve(data) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))

import DetachmentExpandedPanel from '../DetachmentExpandedPanel'

describe('DetachmentExpandedPanel — pooled headcount on the list row', () => {
  it('names the main in the pool label, like the drawer does', async () => {
    render(<DetachmentExpandedPanel id="M" name="Acme Store" />)
    await waitFor(() => expect(screen.getByText('Pool: Acme Store + 1 sub')).toBeTruthy())
    // the guards card beside the pooled headcount card says it counts this detachment only
    expect(screen.getByText('This detachment only')).toBeTruthy()
  })
})
