import { describe, it, expect } from 'vitest'
import { logSlug, routeLogSlug } from './log-slug'
import { scrubLog } from './scrub-log'
import type { Log } from '@sentry/nextjs'

const SAFE = /^[a-z0-9_.:-]{1,40}$/i

describe('logSlug', () => {
  it('turns a human label into a token scrubLog keeps', () => {
    expect(logSlug('branch guard slots')).toBe('branch-guard-slots')
    expect(logSlug('SA assignments')).toBe('sa-assignments')
    expect(logSlug("McDonalds client lookup")).toBe('mcdonalds-client-lookup')
    expect(logSlug('delete->pending')).toBe('delete-to-pending')
    expect(logSlug('awarded->prepared')).toBe('awarded-to-prepared')
  })
  it('caps at 40 chars without a trailing dash', () => {
    const s = logSlug('a'.repeat(39) + ' bbbbbbbb')
    expect(s.length).toBeLessThanOrEqual(40)
    expect(s.endsWith('-')).toBe(false)
  })
  it('every slug survives the scrubLog shape check as a structured arg', () => {
    const log = {
      level: 'error',
      message: '[x] y',
      attributes: { 'sentry.message.template': '[x] y', 'sentry.message.parameter.0': { label: logSlug('branch guard slots') } },
    } as unknown as Log
    expect(scrubLog(log)!.attributes).toMatchObject({ 'ew.label': 'branch-guard-slots' })
  })
})

describe('routeLogSlug', () => {
  it('drops dynamic segments and keeps the last ones, dotted', () => {
    expect(routeLogSlug('/api/uir/[id]/pdf')).toBe('api.uir.pdf')
    expect(routeLogSlug('/dashboard/admin/discipline-cases/export-pdf')).toBe('admin.discipline-cases.export-pdf')
    expect(routeLogSlug('/dashboard/training/certificate/[scope]/[id]')).toBe('dashboard.training.certificate')
  })
  it('always fits the token shape, even for the longest real route', () => {
    for (const r of [
      '/dashboard/admin/deployment/expiring-files/detachment/[id]/pdf',
      '/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf',
      '/dashboard/admin/clients/idof/augmentation/[id]/export-pdf',
      '/dashboard/admin/human-resources/employees/[id]/promotion-order/download',
      '/dashboard/admin/manhour/dar/[detachment_id]/[date]/print',
    ]) expect(routeLogSlug(r)).toMatch(SAFE)
  })
})
