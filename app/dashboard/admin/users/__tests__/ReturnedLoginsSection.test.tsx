// "Back, but login still off" on Manage Users (#603). The list is empty both when nobody is back with a login off and when
// the replaced-logins read failed, so the failed read has to say so: a silent page would read as "nobody".
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import ReturnedLoginsSection from '../ReturnedLoginsSection'

afterEach(cleanup)

describe('ReturnedLoginsSection with no rows', () => {
  it('says it could not check when the replaced-logins read failed', () => {
    render(<ReturnedLoginsSection anchorId="returned-logins" rows={[]} canOpenEmployees unavailable />)
    expect(screen.getByRole('heading', { name: 'Back, but login still off' })).toBeTruthy()
    expect(screen.getByText('Could not check which logins are still off. Reload the page.')).toBeTruthy()
  })

  it('renders nothing when the read worked and nobody is listed', () => {
    const { container } = render(<ReturnedLoginsSection anchorId="returned-logins" rows={[]} canOpenEmployees unavailable={false} />)
    expect(container.innerHTML).toBe('')
  })
})
