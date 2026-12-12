/**
 * @vitest-environment jsdom
 */
// GuideBlocks hands the signed-in user's id (and the guide version) to each template card.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GUIDE_VERSION, SECTIONS, type Block } from '@/lib/guard-guide/guard-guide'
import type { LocalSession } from '@/lib/offline/local-session'

const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'u-viewer' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import { GuideBlocks } from '../GuideBlocks'
import { templateDraftKey } from '@/lib/guard-guide/template-draft'

const ALL_BLOCKS: readonly Block[] = SECTIONS.flatMap((x) => [...(x.blocks as readonly Block[])])
const block = ALL_BLOCKS.find(
  (b): b is Extract<Block, { type: 'template' }> => b.type === 'template' && /Note|Remarks|Reason/i.test(b.template.body),
)!

beforeEach(() => {
  localStorage.clear()
  session.current = { kind: 'user', id: 'u-viewer' }
})

describe('GuideBlocks viewerId', () => {
  it('with a viewerId a typed value is kept under that user key and the guide version', async () => {
    const user = userEvent.setup()
    render(<GuideBlocks sectionId="s" blocks={[block]} profile={{}} viewerId="u-viewer" guideVersion={GUIDE_VERSION} topicIds={[]} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getAllByRole('textbox')[0], 'kept-value')
    const key = templateDraftKey(block.template.id, GUIDE_VERSION, 'u-viewer')
    await waitFor(() => expect(localStorage.getItem(key)).toContain('kept-value'), { timeout: 2000 })
    expect(Object.keys(localStorage)).toEqual([key])
  })

  it('without a viewerId nothing is stored', async () => {
    const user = userEvent.setup()
    render(<GuideBlocks sectionId="s" blocks={[block]} profile={{}} guideVersion={GUIDE_VERSION} topicIds={[]} />)
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    await user.type(screen.getAllByRole('textbox')[0], 'not-kept')
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.length).toBe(0)
  })
})
