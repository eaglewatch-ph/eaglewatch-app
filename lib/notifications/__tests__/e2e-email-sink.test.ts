import { describe, expect, it } from 'vitest'
import { e2eEmailSinkActive } from '../e2e-email-sink'

describe('e2eEmailSinkActive', () => {
  it('is on only with the flag AND a loopback Supabase URL', () => {
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55321' })).toBe(true)
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1', NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54321/' })).toBe(true)
  })

  it('stays off on a hosted Supabase URL even when the flag is set', () => {
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1', NEXT_PUBLIC_SUPABASE_URL: 'https://rpsofnajoxtapqclvfyp.supabase.co' })).toBe(false)
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1', NEXT_PUBLIC_SUPABASE_URL: 'https://localhost:54321' })).toBe(false)
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1.evil.example' })).toBe(false)
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: '1' })).toBe(false)
  })

  it('stays off without the flag', () => {
    expect(e2eEmailSinkActive({ NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55321' })).toBe(false)
    expect(e2eEmailSinkActive({ E2E_EMAIL_SINK: 'true', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55321' })).toBe(false)
  })
})
