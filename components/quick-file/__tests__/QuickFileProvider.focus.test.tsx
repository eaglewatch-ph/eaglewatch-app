// Closing the quick-file modal returns focus to the button that opened it, on the
// first open and every later one. The modal is mocked down to what matters: the
// real FileForGuardModal (and its useFocusTrap) around an autofocused first field,
// which is the shape that used to drop focus to <body>.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { QuickFileRequestInput } from '../types'

vi.mock('../QuickFileModal', async () => {
  const { default: FileForGuardModal } = await import('@/components/deployment/FileForGuardModal')
  return {
    default: function Modal({ req, onClose }: { req: QuickFileRequestInput | null; onClose: () => void }) {
      if (!req) return null
      return (
        <FileForGuardModal open onClose={onClose} title="Mock quick file">
          <input aria-label="Guard search" autoFocus />
          <button type="button" onClick={onClose}>Submit and close</button>
        </FileForGuardModal>
      )
    },
  }
})
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } }),
}))

import QuickFileProvider from '../QuickFileProvider'
import { useQuickFile } from '../use-quick-file'

const request: QuickFileRequestInput = { kind: 'movement', audience: 'admin', scope: { mode: 'admin' } }
function Trigger() {
  const { open } = useQuickFile()
  return <button onClick={() => open(request)}>File now</button>
}
const trigger = () => screen.getByRole('button', { name: 'File now' })
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return document.body } })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
})

async function openAndWait() {
  trigger().focus()
  fireEvent.click(trigger())
  return screen.findByLabelText('Guard search')
}

describe('QuickFileProvider focus return', () => {
  for (const [how, close] of [
    ['Escape', () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })],
    ['its own close/submit button', () => fireEvent.click(screen.getByRole('button', { name: 'Submit and close' }))],
  ] as const) {
    it(`${how}: focus is back on the opener after the first open AND the second`, async () => {
      render(<QuickFileProvider><Trigger /></QuickFileProvider>)
      for (let round = 1; round <= 2; round++) {
        const field = await openAndWait()
        expect(field).toHaveFocus()
        close()
        await waitFor(() => expect(screen.queryByLabelText('Guard search')).toBeNull())
        expect(trigger(), `round ${round}`).toHaveFocus()
      }
    })
  }
})
