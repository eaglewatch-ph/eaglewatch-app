// app/dashboard/settings/__tests__/AccountHeaderCard.test.tsx
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import AccountHeaderCard from '../AccountHeaderCard'

afterEach(() => cleanup())

describe('AccountHeaderCard', () => {
  it('shows name, email, every role badge and the sign-in method', () => {
    render(
      <AccountHeaderCard
        name="Maria Santos"
        email="maria@example.com"
        roles={['super_admin', 'supervisor']}
        signInMethod="Google"
      />,
    )
    const card = screen.getByRole('region', { name: 'Your account' })
    expect(card.textContent).toContain('Maria Santos')
    expect(card.textContent).toContain('maria@example.com')
    expect(card.textContent).toContain('Super Admin')
    expect(card.textContent).toContain('Supervisor')
    expect(card.textContent).toContain('Signs in with Google')
  })

  it('drops the sign-in line when the method is unknown, and the email when absent', () => {
    render(<AccountHeaderCard name="Maria Santos" email={null} roles={[]} signInMethod={null} />)
    const card = screen.getByRole('region', { name: 'Your account' })
    expect(card.textContent).not.toContain('Signs in with')
    expect(card.textContent).toBe('Maria Santos')
  })
})
