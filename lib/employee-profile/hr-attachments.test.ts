import { describe, it, expect } from 'vitest'
import { validateHrAttachment, buildHrAttachmentPath, MAX_HR_DOC_BYTES } from './hr-attachments'

describe('validateHrAttachment', () => {
  it('accepts an allowed type under the size cap', () => {
    expect(validateHrAttachment({ type: 'application/pdf', size: 1000 })).toEqual({ ok: true })
  })
  it('accepts a jpeg image', () => {
    expect(validateHrAttachment({ type: 'image/jpeg', size: 2000 })).toEqual({ ok: true })
  })
  it('rejects an unsupported type', () => {
    const r = validateHrAttachment({ type: 'text/csv', size: 10 })
    expect(r.ok).toBe(false)
  })
  it('rejects a file over the size cap', () => {
    const r = validateHrAttachment({ type: 'image/png', size: MAX_HR_DOC_BYTES + 1 })
    expect(r.ok).toBe(false)
  })
})

describe('buildHrAttachmentPath', () => {
  it('builds an area/employee/record/safe-name path', () => {
    expect(buildHrAttachmentPath('work-experience', 'emp1', 'rec1', 'My File (1).pdf'))
      .toBe('work-experience/emp1/rec1/My_File__1_.pdf')
  })
  it('collapses a leading-dot-only filename', () => {
    expect(buildHrAttachmentPath('work-experience', 'e', 'r', '..'))
      .toBe('work-experience/e/r/_')
  })
  it('falls back to "file" for an empty filename', () => {
    expect(buildHrAttachmentPath('work-experience', 'e', 'r', ''))
      .toBe('work-experience/e/r/file')
  })
})
