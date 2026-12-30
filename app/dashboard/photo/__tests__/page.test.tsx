import { describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement } from 'react'

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))

import PhotoLinkPage from '../page'
import { sanitizeNextPath } from '@/lib/safe-redirect'

const run = (src: string | string[] | undefined) => PhotoLinkPage({ searchParams: Promise.resolve({ src }) })

describe('/dashboard/photo', () => {
  // Failure caught: the longest stored link no longer fits sign-in's return address, so the person lands on the dashboard.
  it('brings the longest possible photo link through the sign-in return address', async () => {
    const link = `/media/photos/${'a/'.repeat(99)}ab`
    const next = sanitizeNextPath(`/dashboard/photo?src=${encodeURIComponent(link)}`)
    expect(next).not.toBeNull()
    const src = new URL(next!, 'http://localhost').searchParams.get('src')!
    expect(src).toBe(link)
    await expect(run(src)).rejects.toThrow(`redirect:${link}`)
  })

  // Failure caught: the page is used to send a signed-in person anywhere else.
  it.each(['https://evil.example.test/x', '//evil.example.test/media/photos/a/b.jpg', 'https://app.example.test/media/photos/a/b.jpg',
    '/dashboard', '/media/photos/a/b.jpg?x=1', '/media/photos/a/../b.jpg', 'a/b.jpg', undefined])('does not follow %s', async (src) => {
    const page = await run(src)
    expect(isValidElement(page)).toBe(true)
    expect((page as ReactElement<{ children: string }>).props.children).toBe('This photo link is not valid.')
  })
})
