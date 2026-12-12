import { describe, it, expect } from 'vitest'
import {
  formatTransitionLine,
  roleLabel,
  formatTransitionForExport,
  joinTransitionsForExport,
} from './status-history-format'

describe('roleLabel', () => {
  it('maps known roles', () => {
    expect(roleLabel('admin')).toBe('Admin')
    expect(roleLabel('supervisor')).toBe('Supervisor')
    expect(roleLabel('cron')).toBe('System')
  })
  it('falls back to null for unknown', () => {
    expect(roleLabel('weird')).toBeNull()
  })
})

describe('formatTransitionLine', () => {
  const baseToLabel = 'Acknowledged'
  it('uses "Flagged by … — reason" for acknowledged → flagged', () => {
    const r = formatTransitionLine({
      fromStatus: 'acknowledged', toStatus: 'flagged', toLabel: 'Flagged',
      actorName: 'Jane Cruz', actorRole: 'admin', reason: 'no return filed',
    })
    expect(r.text).toBe('Flagged by Jane Cruz — “no return filed”')
    expect(r.roleLabel).toBe('Admin')
  })
  it('uses "Re-acknowledged by …" for flagged → acknowledged', () => {
    const r = formatTransitionLine({
      fromStatus: 'flagged', toStatus: 'acknowledged', toLabel: 'Acknowledged',
      actorName: 'Juan Dela Cruz', actorRole: 'admin', reason: null,
    })
    expect(r.text).toBe('Re-acknowledged by Juan Dela Cruz')
  })
  it('uses "Filed as …" for the initial transition (null fromStatus)', () => {
    const r = formatTransitionLine({
      fromStatus: null, toStatus: 'pending', toLabel: 'Pending',
      actorName: 'Jane Cruz', actorRole: 'admin', reason: null,
    })
    expect(r.text).toBe('Filed as Pending by Jane Cruz')
  })
  it('keeps the reason on the initial transition (licence override filed with the record)', () => {
    // Catches: an expired-licence posting override is written as the filing row's reason,
    // and the "Filed as" phrasing dropped it, so the history never showed why it was allowed.
    const r = formatTransitionLine({
      fromStatus: null, toStatus: 'deployed', toLabel: 'Deployed',
      actorName: 'Jane Cruz', actorRole: 'deployment_editor', reason: 'Licence override: renewal confirmed',
    })
    expect(r.text).toBe('Filed as Deployed by Jane Cruz — “Licence override: renewal confirmed”')
  })
  it('generic transition with reason appends the quoted reason', () => {
    const r = formatTransitionLine({
      fromStatus: 'pending', toStatus: 'cancelled', toLabel: 'Cancelled',
      actorName: 'Jane Cruz', actorRole: 'admin', reason: 'duplicate',
    })
    expect(r.text).toBe('Cancelled by Jane Cruz — “duplicate”')
  })
  it('generic transition without reason omits the dash', () => {
    const r = formatTransitionLine({
      fromStatus: 'needs_review', toStatus: 'acknowledged', toLabel: baseToLabel,
      actorName: 'Jane Cruz', actorRole: 'supervisor', reason: null,
    })
    expect(r.text).toBe('Acknowledged by Jane Cruz')
    expect(r.roleLabel).toBe('Supervisor')
  })
  it('whitespace-only reason is treated as absent', () => {
    const r = formatTransitionLine({
      fromStatus: 'pending', toStatus: 'cancelled', toLabel: 'Cancelled',
      actorName: 'Jane Cruz', actorRole: 'admin', reason: '   ',
    })
    expect(r.text).toBe('Cancelled by Jane Cruz')
  })
  it('System actor when name missing', () => {
    const r = formatTransitionLine({
      fromStatus: 'acknowledged', toStatus: 'awol_unverified' as any, toLabel: 'AWOL (Unverified)',
      actorName: null, actorRole: 'cron', reason: null,
    })
    expect(r.text).toBe('AWOL (Unverified) by System')
    expect(r.roleLabel).toBe('System')
  })
})

describe('formatTransitionForExport', () => {
  it('prefixes the timestamp and appends an inline [Role] tag', () => {
    const s = formatTransitionForExport({
      fromStatus: null, toStatus: 'pending', toLabel: 'Pending',
      actorName: 'Jane Cruz', actorRole: 'admin', reason: null,
      occurredAtText: 'Jun 10, 2026, 08:30 AM',
    })
    expect(s).toBe('Jun 10, 2026, 08:30 AM — Filed as Pending by Jane Cruz [Admin]')
  })
  it('carries the quoted reason from the phrasing through', () => {
    const s = formatTransitionForExport({
      fromStatus: 'acknowledged', toStatus: 'flagged', toLabel: 'Flagged',
      actorName: 'Juan', actorRole: 'admin', reason: 'no return filed',
      occurredAtText: 'Jun 11, 2026, 09:00 AM',
    })
    expect(s).toBe('Jun 11, 2026, 09:00 AM — Flagged by Juan — “no return filed” [Admin]')
  })
  it('omits the [Role] tag for an unknown/absent role', () => {
    const s = formatTransitionForExport({
      fromStatus: 'pending', toStatus: 'cancelled', toLabel: 'Cancelled',
      actorName: 'Jane', actorRole: null, reason: null,
      occurredAtText: 'Jun 12, 2026, 10:00 AM',
    })
    expect(s).toBe('Jun 12, 2026, 10:00 AM — Cancelled by Jane')
  })
  it('omits the timestamp prefix when occurredAtText is blank', () => {
    const s = formatTransitionForExport({
      fromStatus: null, toStatus: 'pending', toLabel: 'Pending',
      actorName: 'Jane', actorRole: 'admin', reason: null,
      occurredAtText: '   ',
    })
    expect(s).toBe('Filed as Pending by Jane [Admin]')
  })
})

describe('joinTransitionsForExport', () => {
  it('joins the chronological timeline with " | "', () => {
    const s = joinTransitionsForExport([
      {
        fromStatus: null, toStatus: 'pending', toLabel: 'Pending',
        actorName: 'Jane', actorRole: 'admin', reason: null,
        occurredAtText: 'Jun 10, 2026, 08:30 AM',
      },
      {
        fromStatus: 'pending', toStatus: 'acknowledged', toLabel: 'Acknowledged',
        actorName: 'Juan', actorRole: 'supervisor', reason: null,
        occurredAtText: 'Jun 11, 2026, 09:00 AM',
      },
    ])
    expect(s).toBe(
      'Jun 10, 2026, 08:30 AM — Filed as Pending by Jane [Admin] | ' +
      'Jun 11, 2026, 09:00 AM — Acknowledged by Juan [Supervisor]',
    )
  })
  it('returns an empty string for no transitions', () => {
    expect(joinTransitionsForExport([])).toBe('')
  })
})
