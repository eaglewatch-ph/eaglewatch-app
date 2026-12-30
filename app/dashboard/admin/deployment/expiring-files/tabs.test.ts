// app/dashboard/admin/deployment/expiring-files/tabs.test.ts
import { describe, it, expect } from 'vitest'
import { resolveExpiringFilesTab } from './tabs'

describe('resolveExpiringFilesTab', () => {
  it('passes through explicit tab=overview', () => {
    expect(resolveExpiringFilesTab({ tab: 'overview' })).toBe('overview')
  })

  it('passes through explicit tab=records', () => {
    expect(resolveExpiringFilesTab({ tab: 'records' })).toBe('records')
  })

  it('passes through explicit tab=missing', () => {
    expect(resolveExpiringFilesTab({ tab: 'missing' })).toBe('missing')
  })

  it('passes through explicit tab=training', () => {
    expect(resolveExpiringFilesTab({ tab: 'training' })).toBe('training')
  })

  it('passes through explicit tab=licences', () => {
    expect(resolveExpiringFilesTab({ tab: 'licences' })).toBe('licences')
  })

  it('an explicit tab=licences wins over the calendar link params', () => {
    expect(resolveExpiringFilesTab({ tab: 'licences', month: '2026-12', window: 'expired' })).toBe('licences')
  })

  it('passes through explicit tab=old-scans', () => {
    expect(resolveExpiringFilesTab({ tab: 'old-scans' })).toBe('old-scans')
  })

  it('maps the legacy alias tab=expiring to records', () => {
    expect(resolveExpiringFilesTab({ tab: 'expiring' })).toBe('records')
  })

  it('an explicit tab wins even when legacy filter params are also present', () => {
    expect(resolveExpiringFilesTab({ tab: 'overview', window: '30' })).toBe('overview')
  })

  it('falls back to records when only window is present (no tab)', () => {
    expect(resolveExpiringFilesTab({ window: '30' })).toBe('records')
  })

  it('falls back to records when only type is present (no tab)', () => {
    expect(resolveExpiringFilesTab({ type: 'nbi_clearance' })).toBe('records')
  })

  it('falls back to records when only detachment is present (no tab)', () => {
    expect(resolveExpiringFilesTab({ detachment: 'some-detachment-id' })).toBe('records')
  })

  it('falls back to records when only page is present (no tab)', () => {
    expect(resolveExpiringFilesTab({ page: '2' })).toBe('records')
  })

  it('?month= with no tab lands on All records', () => {
    expect(resolveExpiringFilesTab({ month: '2026-10' })).toBe('records')
  })

  it('defaults to overview when no params at all are present', () => {
    expect(resolveExpiringFilesTab({})).toBe('overview')
  })

  it('defaults to overview for an unrecognized tab value with no legacy params', () => {
    // resolveExpiringFilesTab only special-cases 'missing' | 'training' | 'records' |
    // 'expiring' | 'overview'; any other tab value falls through the same as no tab at
    // all, so with no legacy filter params present it resolves to the 'overview' default.
    expect(resolveExpiringFilesTab({ tab: 'bogus' })).toBe('overview')
  })

  it('?tab=old-scans resolves to old-scans, unless the viewer cannot see Human Resources (then the default as if no tab were given)', () => {
    expect(resolveExpiringFilesTab({ tab: 'old-scans' })).toBe('old-scans')
    expect(resolveExpiringFilesTab({ tab: 'old-scans' }, { canViewOldScans: true })).toBe('old-scans')
    expect(resolveExpiringFilesTab({ tab: 'old-scans' }, { canViewOldScans: false })).toBe('overview')
    expect(resolveExpiringFilesTab({ tab: 'old-scans', window: '30' }, { canViewOldScans: false })).toBe('records')
  })

  it('?tab=training resolves to training, unless the viewer has no Training access (then the default as if no tab were given, so the server builds the slot the client shows)', () => {
    expect(resolveExpiringFilesTab({ tab: 'training' })).toBe('training')
    expect(resolveExpiringFilesTab({ tab: 'training' }, { canViewTraining: true })).toBe('training')
    expect(resolveExpiringFilesTab({ tab: 'training' }, { canViewTraining: false })).toBe('overview')
    expect(resolveExpiringFilesTab({ tab: 'training', window: '30' }, { canViewTraining: false })).toBe('records')
  })

  it('?tab=to-check resolves to to-check, also with filters in the URL', () => {
    expect(resolveExpiringFilesTab({ tab: 'to-check' })).toBe('to-check')
    expect(resolveExpiringFilesTab({ tab: 'to-check', window: '30', detachment: 'some-detachment-id' })).toBe('to-check')
  })

  it('?tab=receive resolves to receive for an editor, else the default as if no tab were given', () => {
    expect(resolveExpiringFilesTab({ tab: 'receive' }, { canReceive: true })).toBe('receive')
    expect(resolveExpiringFilesTab({ tab: 'receive' }, { canReceive: false })).toBe('overview')
    expect(resolveExpiringFilesTab({ tab: 'receive', window: '30' }, { canReceive: false })).toBe('records')
  })
})
