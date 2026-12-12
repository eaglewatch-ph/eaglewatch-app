import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import CorrectionStatusBadge from './CorrectionStatusBadge'

describe('CorrectionStatusBadge', () => {
  it.each([
    ['requested', 'Waiting for review', 'bg-amber-50'], ['applied', 'Applied', 'bg-green-50'], ['rejected', 'Declined', 'bg-red-50'],
    ['cancelled', 'Withdrawn', 'bg-gray-100'], ['reverted', 'Reverted', 'bg-gray-100'],
  ] as const)('%s -> %s', (status, text, cls) => {
    render(<CorrectionStatusBadge status={status} />)
    expect(screen.getByText(text).className).toContain(cls)
  })
})
