import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import GuardRowActions from '../GuardRowActions'
import { MovementAccessProvider } from '../movement-access'
import type { GuardRow } from '../types'

// The roster hides every movement control from an admin without Deployment edit through one context flag.
const g = { id: 'g1', fullName: 'Test Guard', guardCode: 'G-1', detachmentId: 'd1' } as unknown as GuardRow
const ui = () => (
  <GuardRowActions g={g} section="on_duty" isAdmin canFileMovement onFileMovement={() => {}} onFileRequest={() => {}} />
)

describe('roster movement access', () => {
  it('shows File movement by default', () => {
    render(ui())
    expect(screen.getByText(/movement$/i, { selector: 'button' })).toBeTruthy()
  })

  it('hides File movement (keeps request + history) when the flag is false', () => {
    render(<MovementAccessProvider value={false}>{ui()}</MovementAccessProvider>)
    expect(screen.queryByText('File movement')).toBeNull()
    expect(screen.getByText('File request')).toBeTruthy()
    expect(screen.getByText('Movements & Requests')).toBeTruthy()
  })
})
