import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../actions', () => ({ submitProfileSetup: vi.fn() }))

import ProfileSetupForm from '../ProfileSetupForm'

const initial = { guard_code_input: '', first_name: '', middle_name: '', last_name: '', suffix: '', contact_number: '', office_staff: false }
const view = (over: Partial<typeof initial> = {}, editing = false) =>
  render(<ProfileSetupForm userId="u1" renderedStamp="" email="pat+synthetic@example.invalid" initial={{ ...initial, ...over }} editing={editing} />)
const code = () => document.querySelector('input[name="guard_code_input"]') as HTMLInputElement
const box = () => screen.getByLabelText(/I work at the head office/i) as HTMLInputElement
const posted = () => new FormData(document.querySelector('form') as HTMLFormElement)

afterEach(cleanup)

describe('ProfileSetupForm head-office staff checkbox', () => {
  // Catches: head-office staff being unable to submit (the browser blocks the form on a required guard code they do not have), or the code
  // being posted anyway (a typed-then-hidden code would reach the action as a claim).
  it('ticking it makes the guard code optional and keeps it out of the posted form; unticking brings it back', () => {
    view()
    expect(box().checked).toBe(false)
    expect(code().required).toBe(true)
    fireEvent.click(box())
    expect(code().required).toBe(false)
    expect(code().disabled).toBe(true)
    expect(posted().has('guard_code_input')).toBe(false)
    expect(posted().get('office_staff')).toBe('1')
    fireEvent.click(box())
    expect(code().required).toBe(true)
    expect(posted().has('guard_code_input')).toBe(true)
    expect(posted().has('office_staff')).toBe(false)
  })

  // Catches: guards ticking the office box to skip the required code with no warning that it leaves their account unlinked.
  it('shows the guard-code help by default and a guard warning only while the office box is ticked', () => {
    view()
    expect(screen.getByText(/Every security guard has a guard code/i)).toBeTruthy()
    expect(screen.queryByText(/Security guards: untick this/i)).toBeNull()
    fireEvent.click(box())
    expect(screen.getByText(/Security guards: untick this/i)).toBeTruthy()
    fireEvent.click(box())
    expect(screen.queryByText(/Security guards: untick this/i)).toBeNull()
  })

  // Catches: edit mode losing the saved choice, so a second save silently turns an office sign-up back into a guard one with a blank code.
  it('edit mode opens with the saved choice ticked and the code field out of the post', () => {
    view({ office_staff: true }, true)
    expect(box().checked).toBe(true)
    expect(code().disabled).toBe(true)
    expect(posted().get('office_staff')).toBe('1')
  })

  // Catches: the name and contact fields losing their requirement together with the code.
  it('name and contact stay required when ticked', () => {
    view({ office_staff: true })
    for (const n of ['first_name', 'last_name', 'contact_number']) {
      expect((document.querySelector(`input[name="${n}"]`) as HTMLInputElement).required).toBe(true)
    }
  })
})
