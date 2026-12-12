// LazyDialog: Escape is heard from the moment the shell is in the DOM. The shell takes focus at commit
// (useLayoutEffect); if its Escape listener were attached later, in a passive effect, a key pressed in
// between — real, or a test's fireEvent right after a waitFor saw the shell — would be dropped and the
// shell would stay open. CmdKDialogLazy.test.tsx "opening over the phone drawer…" flaked that way on a
// loaded CI runner. Rendered OUTSIDE act on purpose: inside act React flushes passive effects before
// the DOM is observable, which hides the gap.
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { LazyDialog } from '@/components/ui/lazy-dialog'

type Props = { open: boolean; onClose: () => void }
const never = () => new Promise<{ default: (p: Props) => null }>(() => {})

let root: Root | null = null
let host: HTMLElement | null = null
const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
const prevAct = g.IS_REACT_ACT_ENVIRONMENT

afterEach(() => {
  root?.unmount()
  host?.remove()
  root = null
  host = null
  g.IS_REACT_ACT_ENVIRONMENT = prevAct
})

describe('LazyDialog — Escape timing', () => {
  it('an Escape pressed as soon as the loading shell is in the DOM dismisses it', async () => {
    g.IS_REACT_ACT_ENVIRONMENT = false
    host = document.createElement('div')
    document.body.appendChild(host)
    let dismissed = 0
    const shellSeen = new Promise<boolean>((resolve) => {
      const mo = new MutationObserver(() => {
        if (!document.querySelector('[aria-busy="true"]')) return
        mo.disconnect()
        // The first moment the shell is observable: same microtask checkpoint as the commit.
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        resolve(true)
      })
      mo.observe(document.body, { childList: true, subtree: true })
    })
    root = createRoot(host)
    root.render(
      <LazyDialog<Props>
        open
        load={never}
        role="dialog"
        label="Probe"
        onDismiss={() => { dismissed += 1 }}
        renderProps={() => ({ open: true, onClose: () => {} })}
      />,
    )
    expect(await shellSeen).toBe(true)
    expect(dismissed).toBe(1)
  })
})
