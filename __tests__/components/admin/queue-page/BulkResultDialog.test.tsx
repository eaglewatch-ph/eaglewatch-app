// __tests__/components/admin/queue-page/BulkResultDialog.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import BulkResultDialog from '@/components/admin/queue-page/BulkResultDialog'

describe('BulkResultDialog', () => {
  it('lists applied count and each skipped row with its reason', () => {
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 8, skipped: [
          { id: 'g1', reason: 'terminal status' },
          { id: 'g2', reason: 'rate limited' },
        ] }}
        noun="guard"
        onClose={() => {}}
      />,
    )
    expect(screen.getByText(/Applied to 8 guards/)).toBeTruthy()
    expect(screen.getByText(/Skipped 2/)).toBeTruthy()
    expect(screen.getByText(/terminal status/)).toBeTruthy()
    expect(screen.getByText(/rate limited/)).toBeTruthy()
  })

  it('shows an Undo button when an undo token + handler are present', async () => {
    const onUndo = vi.fn()
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 3, undo: { token: 'batch-123', label: 'Undo status change' } }}
        noun="guard"
        onUndo={onUndo}
        onClose={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))
    expect(onUndo).toHaveBeenCalledWith({ token: 'batch-123', label: 'Undo status change' })
  })

  it('hides Undo when no handler is supplied', () => {
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 3, undo: { token: 'batch-123' } }}
        noun="guard"
        onClose={() => {}}
      />,
    )
    expect(screen.queryByRole('button', { name: /undo/i })).toBeNull()
  })

  it('surfaces post-apply warnings in a prominent needs-review block', () => {
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 2, warnings: [
          { id: 'g9', reason: 'status did not change', label: 'DELA CRUZ, J. (90003)' },
        ] }}
        noun="guard"
        onClose={() => {}}
      />,
    )
    expect(screen.getByText(/Needs review 1/)).toBeTruthy()
    expect(screen.getByText(/filed but not applied/i)).toBeTruthy()
    expect(screen.getByText(/status did not change/)).toBeTruthy()
    expect(screen.getByText(/DELA CRUZ, J\. \(90003\)/)).toBeTruthy()
  })
})

describe('BulkResultDialog — consumer-supplied links and warning copy', () => {
  it('renders a warning with an href as a link to it (label as text, new tab)', () => {
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 0, warnings: [
          { id: 'm1', reason: 'Saved, but the response was lost', label: 'DELA CRUZ, J.', href: '/dashboard/admin/deployment/guard-movement/m1' },
          { id: 'm2', reason: 'no link here' },
        ] }}
        noun="movement"
        onClose={() => {}}
      />,
    )
    const link = screen.getByRole('link', { name: 'DELA CRUZ, J.' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/guard-movement/m1')
    expect(link.getAttribute('rel')).toMatch(/noopener/)
    // a warning without an href stays plain text
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('a skipped row with an href is a link too', () => {
    render(
      <BulkResultDialog
        open
        result={{ ok: true, applied: 1, skipped: [{ id: 's1', reason: 'r', label: 'SANTOS', href: '/x/s1' }] }}
        noun="movement"
        onClose={() => {}}
      />,
    )
    expect(screen.getByRole('link', { name: 'SANTOS' }).getAttribute('href')).toBe('/x/s1')
  })

  it('warningsTitle / warningsHelp replace the default copy (no "Undo and retry" advice)', () => {
    render(
      <BulkResultDialog
        open
        result={{
          ok: true, applied: 0,
          warnings: [{ id: 'm1', reason: 'r' }],
          warningsTitle: 'Check these movements',
          warningsHelp: 'Open each one to see its current state and finish it there.',
        }}
        noun="movement"
        onClose={() => {}}
      />,
    )
    expect(screen.getByText('Check these movements')).toBeTruthy()
    expect(screen.getByText(/Open each one to see its current state/)).toBeTruthy()
    expect(screen.queryByText(/Undo and\s+retry/i)).toBeNull()
    expect(screen.queryByText(/filed but not applied/i)).toBeNull()
  })

  it('without the overrides the existing copy is unchanged', () => {
    render(
      <BulkResultDialog open result={{ ok: true, applied: 0, warnings: [{ id: 'g', reason: 'r' }] }} noun="guard" onClose={() => {}} />,
    )
    expect(screen.getByText(/1 guard filed but not applied — needs review/)).toBeTruthy()
    expect(screen.getByText(/Undo and\s+retry/i)).toBeTruthy()
  })
})
