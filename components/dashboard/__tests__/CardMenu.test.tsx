// components/dashboard/__tests__/CardMenu.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CardMenu } from '@/components/dashboard/CardMenu'

describe('<CardMenu>', () => {
  it('renders trigger button', () => {
    render(<CardMenu label="AWOL Summary" items={[{ label: 'Export CSV', onClick: () => {} }]} />)
    expect(screen.getByRole('button', { name: "AWOL Summary actions" })).toBeInTheDocument()
  })

  it('names the trigger after the card it belongs to', () => {
    render(<CardMenu label="AWOL Summary" items={[{ label: 'Export CSV', onClick: () => {} }]} />)
    expect(screen.getByRole('button', { name: 'AWOL Summary actions' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /more actions/i })).toBeNull()
  })

  it('opens menu on trigger click and shows items', async () => {
    const user = userEvent.setup()
    render(<CardMenu label="AWOL Summary" items={[{ label: 'Export CSV', onClick: () => {} }]} />)
    await user.click(screen.getByRole('button', { name: "AWOL Summary actions" }))
    expect(await screen.findByText('Export CSV')).toBeInTheDocument()
  })

  it('calls onClick when item activated', async () => {
    const onClick = vi.fn()
    const user = userEvent.setup()
    render(<CardMenu label="AWOL Summary" items={[{ label: 'Export CSV', onClick }]} />)
    await user.click(screen.getByRole('button', { name: "AWOL Summary actions" }))
    await user.click(await screen.findByText('Export CSV'))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when items is empty', () => {
    const { container } = render(<CardMenu label="AWOL Summary" items={[]} />)
    expect(container.firstChild).toBeNull()
  })
})
