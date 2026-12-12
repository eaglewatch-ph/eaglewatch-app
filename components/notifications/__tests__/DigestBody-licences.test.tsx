import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { DigestBody } from '../DigestBody'

// DigestBody is shared by the supervisor inbox (which renders the licence link itself, as a SIBLING of the row link) and the admin inbox
// (no such link). Without the skip prop it shows the count line as plain text, always visible even when the guard rows are collapsed.

const LINE = 'Licences: 4 expired — see the Licences list'
const guards = (n: number) => Array.from({ length: n }, (_, i) => `Guard ${i} — NBI — worst ${i + 1} days overdue`)
const body = (n: number) => ['— Under a year (' + n + ' guards) —', ...guards(n), LINE, '…and 2 more guards'].join('\n')

afterEach(cleanup)

describe('DigestBody — licences item', () => {
  it('renders the count line as plain text (no link) when nothing else takes it, even collapsed with 8 guard rows', () => {
    const { container } = render(<DigestBody body={body(8)} noun="guards" />)
    expect(screen.getByText(LINE)).toBeTruthy()
    expect(container.querySelector('a')).toBeNull()
    expect(screen.getByText('Show all 8 guards')).toBeTruthy() // collapsed: the count excludes the licence line
    expect(screen.queryByText('Guard 7')).toBeNull()           // rows past the collapse point are hidden, the licence line is not
  })

  it('skipLicences hides the line entirely (the inbox renders it)', () => {
    render(<DigestBody body={body(8)} noun="guards" skipLicences />)
    expect(screen.queryByText(LINE)).toBeNull()
    fireEvent.click(screen.getByText('Show all 8 guards'))
    expect(screen.queryByText(LINE)).toBeNull()
  })

  it('shows the line once, in place, when expanded', () => {
    render(<DigestBody body={body(8)} noun="guards" />)
    fireEvent.click(screen.getByText('Show all 8 guards'))
    expect(screen.getAllByText(LINE)).toHaveLength(1)
  })
})
