// @vitest-environment jsdom
// AI budget card: dollar figures and the AI settings link are admin-only. `buildSpend` returns null for anyone else, and the
// SA McDo view renders this card in its AI tidy-up panel, so a null spend must render nothing (not "could not be read" plus an
// admin-only link). Synthetic data only.
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import McdoAiBudgetCard from '../McdoAiBudgetCard'

describe('McdoAiBudgetCard', () => {
  it('renders nothing for a viewer without spend figures (null = not an admin)', () => {
    const { container } = render(<McdoAiBudgetCard spend={null} variant="section" />)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText(/could not be read/i)).toBeNull()
    expect(screen.queryByRole('link', { name: /AI grammar settings/i })).toBeNull()
  })

  it('says the spend could not be read when the admin read failed', () => {
    render(<McdoAiBudgetCard spend={{ unavailable: true, capUsd: 0, spendUsd: 0, pct: 0, level: 'ok', accounts: [] }} />)
    expect(screen.getByText(/could not be read/i)).toBeInTheDocument()
  })

  // An exhausted (sign-in / billing failure), switched-off or capped-at-0 account under 80% must not read as a green "On track".
  const spend = (accounts: Array<{ label: string; capUsd: number; spendUsd: number; pct: number; status: string }>) =>
    ({ unavailable: false, capUsd: 20, spendUsd: 1, pct: 5, level: 'ok' as const, accounts })

  it('shows an exhausted, disabled or capped-at-0 account by its status, not "On track"', () => {
    render(<McdoAiBudgetCard spend={spend([
      { label: 'Account A', capUsd: 10, spendUsd: 0, pct: 0, status: 'exhausted' },
      { label: 'Account B', capUsd: 10, spendUsd: 1, pct: 10, status: 'disabled' },
      { label: 'Account C', capUsd: 0, spendUsd: 0, pct: 0, status: 'capped' },
      { label: 'Account D', capUsd: 10, spendUsd: 1, pct: 10, status: 'active' },
    ])} />)
    const list = screen.getByRole('list', { name: 'AI budget by account' })
    expect(within(list).getByText('Exhausted')).toBeInTheDocument()
    expect(within(list).getByText('Switched off')).toBeInTheDocument()
    expect(within(list).getByText('Cap reached')).toBeInTheDocument()
    expect(within(list).getAllByText('On track')).toHaveLength(1)   // only the active account
  })

  it('lists a single configured account when it is not active', () => {
    const { rerender } = render(<McdoAiBudgetCard spend={spend([{ label: 'Account A', capUsd: 10, spendUsd: 0, pct: 0, status: 'active' }])} />)
    expect(screen.queryByRole('list', { name: 'AI budget by account' })).toBeNull()   // a healthy single account stays hidden
    rerender(<McdoAiBudgetCard spend={spend([{ label: 'Account A', capUsd: 10, spendUsd: 0, pct: 0, status: 'exhausted' }])} />)
    expect(within(screen.getByRole('list', { name: 'AI budget by account' })).getByText('Exhausted')).toBeInTheDocument()
  })
})
