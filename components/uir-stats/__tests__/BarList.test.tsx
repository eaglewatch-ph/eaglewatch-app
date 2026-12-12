/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { BarList } from '../BarList'

describe('BarList', () => {
  it('sizes bars against the max, renders tails, and fires row clicks', () => {
    const onClick = vi.fn()
    render(<BarList rows={[
      { key: 'ncr', label: 'NCR', value: 100, tail: 10, bold: true, onClick },
      { key: 'qc', label: 'Quezon City', value: 50, indent: true },
      { key: 'more', label: '3 more cities', value: 25, muted: true },
    ]} />)
    const ncr = screen.getByRole('button', { name: /NCR/ })
    fireEvent.click(ncr)
    expect(onClick).toHaveBeenCalled()
    expect(screen.getByTestId('bar-ncr').style.width).toBe('100%')
    expect(screen.getByTestId('bar-qc').style.width).toBe('50%')
    expect(screen.getByTestId('tail-ncr').style.width).toBe('10%')
    expect(screen.getByText('100')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /3 more/ })).toBeNull()
  })
  it('formats the value through fmt and shows the sub text', () => {
    render(<BarList rows={[{ key: 'a', label: 'A', value: 0.64, sub: 'of 50' }]} fmt={(v) => `${Math.round(v * 100)}%`} />)
    expect(screen.getByText('64%')).toBeTruthy(); expect(screen.getByText('of 50')).toBeTruthy()
  })
})
