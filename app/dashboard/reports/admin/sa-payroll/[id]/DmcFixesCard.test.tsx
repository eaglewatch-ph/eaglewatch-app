import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({ previewRevertCorrection: vi.fn(), revertSoundoffCorrection: vi.fn() }))
import DmcFixesCard from './DmcFixesCard'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'

const item = (o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id: 'k1', saId: 'sa1', saName: 'Maria Cruz', soundoffId: 'so1', kind: 'add_end', status: 'applied', reason: 'forgot to sound off',
  requestedAt: '2026-10-05T01:00:00.000Z', proposedAt: '2026-10-04T12:00:00.000Z', reviewerProposedAt: null, decidedAt: '2026-10-05T02:00:00.000Z', decisionNote: null, decidedByName: 'Ana Admin',
  revertedAt: null, revertedByName: null, revertReason: null, fromAt: null, toAt: '2026-10-04T12:00:00.000Z', targetInTrash: false, createdInTrash: false,
  isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: true, ownLoginUnknown: false,
  targetAt: '2026-10-04T00:00:00.000Z', targetType: 'start', targetSnapshot: { submitted_at: '2026-10-04T00:00:00.000Z' }, ...o,
})
const ITEM_APPLIED = item()
const ITEM_REVERTED = item({ id: 'k2', status: 'reverted', revertedAt: '2026-10-06T00:00:00.000Z', revertedByName: 'Ben Boss', revertReason: 'wrong' })

describe('DmcFixesCard', () => {
  it('lists the fixes, titled with the period, with a link to the full Corrections list for this SA and NO Revert button', () => {
    render(<DmcFixesCard result={{ ok: true, items: [ITEM_APPLIED, ITEM_REVERTED] }} saId="sa1" periodCode="0926" />)
    expect(screen.getByRole('heading', { name: /Sound-off fixes in 0926/ })).toBeTruthy()
    expect(screen.getByText('Reverted')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull()
    expect(screen.getByRole('link', { name: /Corrections page/ }).getAttribute('href')).toContain('sa=sa1')
  })
  it('no fixes -> renders nothing', () => {
    const { container } = render(<DmcFixesCard result={{ ok: true, items: [] }} saId="sa1" periodCode="0926" />)
    expect(container.innerHTML).toBe('')
  })
  it('a failed read -> one muted line, not silence and not an empty card', () => {
    render(<DmcFixesCard result={{ ok: false }} saId="sa1" periodCode="0926" />)
    expect(screen.getByRole('status').textContent).toBe("Couldn't load this period's sound-off fixes — reload to retry.")
  })
})
