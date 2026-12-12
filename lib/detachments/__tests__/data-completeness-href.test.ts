import { describe, it, expect } from 'vitest'
import { DATA_COMPLETENESS_HREF, dataCompletenessHref } from '../data-completeness-href'

describe('dataCompletenessHref', () => {
  it('is the one path', () => {
    expect(DATA_COMPLETENESS_HREF).toBe('/dashboard/admin/clients/detachments/maintenance/data-completeness')
    expect(dataCompletenessHref()).toBe(DATA_COMPLETENESS_HREF)
  })
  it('adds a tab query', () => {
    expect(dataCompletenessHref('client_email_recipients')).toBe(`${DATA_COMPLETENESS_HREF}?tab=client_email_recipients`)
  })
})
