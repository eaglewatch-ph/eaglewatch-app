import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import ReusedPhotoBadge, { ReusedPhotoIdsProvider } from '../ReusedPhotoBadge'

afterEach(cleanup)

const BADGE = /Reused photo/

describe('ReusedPhotoBadge', () => {
  it('honours a precomputed photoReused (the DMC path) with no provider', () => {
    render(<ReusedPhotoBadge soundoffId="so-1" photoReused />)
    expect(screen.getByText(BADGE)).toBeTruthy()
  })

  it('renders nothing without a flag and without a streamed promise', () => {
    render(<ReusedPhotoBadge soundoffId="so-1" />)
    expect(screen.queryByText(BADGE)).toBeNull()
  })

  it('shows the badge once the streamed ids include the sound-off, without suspending its siblings', async () => {
    let release!: (ids: string[]) => void
    const ids = new Promise<string[]>((r) => { release = r })
    await act(async () => { render(
      <ReusedPhotoIdsProvider ids={ids}>
        <p>card body</p>
        <ReusedPhotoBadge soundoffId="so-1" />
      </ReusedPhotoIdsProvider>,
    ) })
    // pending: the card content is on screen, only the badge spot waits
    expect(screen.getByText('card body')).toBeTruthy()
    expect(screen.queryByText(BADGE)).toBeNull()
    await act(async () => { release(['so-1', 'so-2']) })
    expect(await screen.findByText(BADGE)).toBeTruthy()
    expect(screen.getByText('card body')).toBeTruthy()
  })

  it('shows no badge when the streamed ids do not include the sound-off (or resolved empty after a failed read)', async () => {
    let rerender!: ReturnType<typeof render>['rerender']
    await act(async () => { ({ rerender } = render(
      <ReusedPhotoIdsProvider ids={Promise.resolve(['other'])}><ReusedPhotoBadge soundoffId="so-1" /></ReusedPhotoIdsProvider>,
    )) })
    expect(screen.queryByText(BADGE)).toBeNull()
    await act(async () => { rerender(<ReusedPhotoIdsProvider ids={Promise.resolve([])}><ReusedPhotoBadge soundoffId="so-1" /></ReusedPhotoIdsProvider>) })
    expect(screen.queryByText(BADGE)).toBeNull()
  })

  it('a rejected stream (cut connection) degrades to no badge and keeps the sibling card content', async () => {
    // React logs the caught render error; silence it for this case only.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rejected = Promise.reject(new Error('Connection closed.'))
    rejected.catch(() => {})
    await act(async () => {
      render(
        <ReusedPhotoIdsProvider ids={rejected}>
          <p>card body</p>
          <ReusedPhotoBadge soundoffId="so-1" />
        </ReusedPhotoIdsProvider>,
      )
    })
    expect(screen.getByText('card body')).toBeTruthy()
    expect(screen.queryByText(BADGE)).toBeNull()
    errSpy.mockRestore()
  })

  it('recovers when a fresh promise replaces a rejected one on an already mounted badge', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rejected = Promise.reject(new Error('Connection closed.'))
    rejected.catch(() => {})
    const tree = (ids: Promise<string[]>) => (
      <ReusedPhotoIdsProvider ids={ids}>
        <ReusedPhotoBadge soundoffId="so-1" />
      </ReusedPhotoIdsProvider>
    )
    let rerender!: ReturnType<typeof render>['rerender']
    await act(async () => { ({ rerender } = render(tree(rejected))) })
    expect(screen.queryByText(BADGE)).toBeNull()
    await act(async () => { rerender(tree(Promise.resolve(['so-1']))) })
    expect(await screen.findByText(BADGE)).toBeTruthy()
    errSpy.mockRestore()
  })
})
