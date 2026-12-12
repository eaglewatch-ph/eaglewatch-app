// A row the system actor filed or edited must say "System", not "Supervisor" (#2608).
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { RolePill } from '../RolePill'

afterEach(cleanup)

describe('RolePill', () => {
  it('says System for a system-filed row, even though it is not an admin', () => {
    render(<RolePill name="Eaglewatch System" isAdmin={false} isSystem />)
    expect(screen.getByText('System')).toBeTruthy()
    expect(screen.queryByText('Supervisor')).toBeNull()
  })

  it('still says Supervisor / Admin when isSystem is omitted', () => {
    const { unmount } = render(<RolePill name="A" isAdmin={false} />)
    expect(screen.getByText('Supervisor')).toBeTruthy()
    unmount()
    render(<RolePill name="B" isAdmin />)
    expect(screen.getByText('Admin')).toBeTruthy()
  })
})
