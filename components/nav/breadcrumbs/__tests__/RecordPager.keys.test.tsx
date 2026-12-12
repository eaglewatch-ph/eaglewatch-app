import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { RecordPager } from '../RecordPager'
import { RECORD_LIST_STORAGE_KEY } from '@/lib/nav/record-pager'

const GM = '/dashboard/admin/deployment/guard-movement'
const push = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  usePathname: () => `${GM}/bbb`,
}))

beforeEach(() => {
  push.mockClear()
  window.sessionStorage.setItem(
    RECORD_LIST_STORAGE_KEY,
    JSON.stringify({ pattern: `${GM}/[id]`, paths: [`${GM}/aaa`, `${GM}/bbb`, `${GM}/ccc`], sourceHref: GM, savedAt: Date.now() }),
  )
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  window.sessionStorage.clear()
})

describe('RecordPager keyboard', () => {
  it('shows the position and steps with [ and ]', async () => {
    render(<RecordPager />)
    expect(await screen.findByText('2 of 3')).toBeTruthy()
    fireEvent.keyDown(window, { key: ']' })
    expect(push).toHaveBeenLastCalledWith(`${GM}/ccc`)
    fireEvent.keyDown(window, { key: '[' })
    expect(push).toHaveBeenLastCalledWith(`${GM}/aaa`)
  })

  it('ignores chords, typing, and keys pressed while a modal is open', async () => {
    render(<RecordPager />)
    await screen.findByText('2 of 3')

    fireEvent.keyDown(window, { key: ']', metaKey: true })
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: ']' })
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('data-state', 'open')
    document.body.appendChild(dialog)
    fireEvent.keyDown(window, { key: ']' })
    expect(push).not.toHaveBeenCalled()

    // A bare role="dialog" (the always-on install banner) does not block.
    dialog.removeAttribute('data-state')
    fireEvent.keyDown(window, { key: ']' })
    expect(push).toHaveBeenCalledWith(`${GM}/ccc`)
  })
})
