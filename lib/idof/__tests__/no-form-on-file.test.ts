import { describe, it, expect } from 'vitest'
import { hasNoFormOnFile } from '../no-form-on-file'

const seeded = { idof_number: null, attachment_url: null, photo_urls: [] as string[], augmentation_report_id: null }

// A wrong predicate either hides the seeded 26 May lines the owner must confirm or end (false negative), or brands a real,
// documented line "No form on file" and sends someone chasing paper that exists (false positive).
describe('hasNoFormOnFile', () => {
  it('no IDOF number and no attachment -> badge', () => {
    expect(hasNoFormOnFile(seeded)).toBe(true)
    expect(hasNoFormOnFile({ ...seeded, idof_number: '   ', photo_urls: undefined })).toBe(true)
  })
  it('an IDOF number -> no badge', () => {
    expect(hasNoFormOnFile({ ...seeded, idof_number: 'IDOF-0412' })).toBe(false)
  })
  it('a legacy attachment_url -> no badge', () => {
    expect(hasNoFormOnFile({ ...seeded, attachment_url: 'https://x.test/storage/v1/object/photos/a.jpg' })).toBe(false)
  })
  it('an uploaded photo (photo_urls) -> no badge', () => {
    expect(hasNoFormOnFile({ ...seeded, photo_urls: ['idof/a.jpg'] })).toBe(false)
  })
  it('a line materialized from an approved augmentation report -> no badge (the report is its paper)', () => {
    expect(hasNoFormOnFile({ ...seeded, augmentation_report_id: 'r1' })).toBe(false)
  })
})
