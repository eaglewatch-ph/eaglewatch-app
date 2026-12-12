import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, cleanup } from '@testing-library/react'
import {
  DETACHMENT_FOCUS_FIELD_EVENT, focusFormFieldByName, requestFocusField, useDetachmentFocusFieldListener,
} from '@/lib/detachments/focus-field'

afterEach(() => { cleanup(); document.body.innerHTML = '' })

describe('focusFormFieldByName', () => {
  it('focuses the named, visible-type input and ignores hidden inputs of the same name', () => {
    document.body.innerHTML = '<input type="hidden" name="email" value="x"><input type="email" name="email" id="real">'
    expect(focusFormFieldByName('email')).toBe(true)
    expect(document.activeElement?.id).toBe('real')
  })
  it('returns false for an unknown field or an unsafe name', () => {
    expect(focusFormFieldByName('nope')).toBe(false)
    expect(focusFormFieldByName('a"]b')).toBe(false)
  })
})

describe('requestFocusField', () => {
  it('hands the request to a mounted listener, which claims it (no direct focus)', () => {
    document.body.innerHTML = '<input name="contact_number" id="cn">'
    const onRequest = vi.fn()
    renderHook(() => useDetachmentFocusFieldListener(onRequest))
    requestFocusField({ tab: 'basic', field: 'contact_number' })
    expect(onRequest).toHaveBeenCalledWith({ tab: 'basic', field: 'contact_number' })
    expect(document.activeElement?.id).not.toBe('cn')
  })
  it('falls back to focusing the field directly when nobody listens', () => {
    document.body.innerHTML = '<input name="contact_number" id="cn">'
    requestFocusField({ tab: 'basic', field: 'contact_number' })
    expect(document.activeElement?.id).toBe('cn')
  })
  it('uses a cancelable window event', () => {
    const seen: boolean[] = []
    const h = (e: Event) => { seen.push(e.cancelable) }
    window.addEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
    requestFocusField({ tab: 'basic', field: 'email' })
    window.removeEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
    expect(seen).toEqual([true])
  })
})
