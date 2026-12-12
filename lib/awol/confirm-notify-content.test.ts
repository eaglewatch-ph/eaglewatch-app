import { describe, it, expect } from 'vitest'
import { AWOL_CONFIRMED_TITLE, buildAwolConfirmedBody } from './confirm-notify-content'

describe('confirm-notify-content', () => {
  it('has a stable title', () => {
    expect(AWOL_CONFIRMED_TITLE).toMatch(/confirmed AWOL/i)
  })
  it('names the guard + detachment and prompts a reliever', () => {
    const body = buildAwolConfirmedBody({ name: 'Dela Cruz, Juan', code: 'G-001', detachment: 'Store 126' })
    expect(body).toContain('Dela Cruz, Juan')
    expect(body).toContain('G-001')
    expect(body).toContain('Store 126')
    expect(body).toMatch(/reliever|augmentation/i)
  })
  it('tolerates missing detachment', () => {
    expect(buildAwolConfirmedBody({ name: 'X', code: '—', detachment: null })).toContain('X')
  })
})
