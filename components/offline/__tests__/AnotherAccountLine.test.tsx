/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import AnotherAccountLine, { anotherAccountText } from '../AnotherAccountLine'

describe('AnotherAccountLine wording (R5-F3)', () => {
  it('pending, count 1: singular', () => {
    expect(anotherAccountText(1)).toBe(
      '1 report from another account is waiting on this phone. It sends when that person signs in.',
    )
  })

  it('pending, count 2: plural, unchanged wording', () => {
    expect(anotherAccountText(2)).toBe(
      '2 reports from another account are waiting on this phone. They send when that person signs in.',
    )
  })

  it('failed: says they could not be sent and need a retry, never that they send by themselves', () => {
    expect(anotherAccountText(1, 'failed')).toBe(
      '1 report from another account could not be sent. That person can retry it after signing in.',
    )
    expect(anotherAccountText(3, 'failed')).toBe(
      '3 reports from another account could not be sent. That person can retry them after signing in.',
    )
    expect(anotherAccountText(3, 'failed')).not.toMatch(/send when/)
  })

  it('renders the variant, and nothing for a zero count', () => {
    const { container, rerender } = render(<AnotherAccountLine count={2} variant="failed" />)
    expect(screen.getByText(/2 reports from another account could not be sent/)).toBeInTheDocument()
    rerender(<AnotherAccountLine count={0} variant="failed" />)
    expect(container).toBeEmptyDOMElement()
  })
})
