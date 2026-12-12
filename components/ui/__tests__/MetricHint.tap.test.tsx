import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MetricHint } from '../MetricHint'

afterEach(cleanup)

describe('MetricHint trigger', () => {
  it('has a 44px hit area below md without growing the text line (hit slop)', () => {
    render(<MetricHint label="Total experience" paragraphs={['x']} />)
    const cls = screen.getByRole('button', { name: 'What "Total experience" counts' }).className.split(/\s+/)
    expect(cls).toContain('before:h-11')
    expect(cls).toContain('before:w-11')
    expect(cls).toContain('md:before:hidden')
  })
})
