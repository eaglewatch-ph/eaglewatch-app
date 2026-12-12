import { afterAll, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import * as Dialog from '@radix-ui/react-dialog'

// Radix FocusScope's unmount handler is `setTimeout(() => container.dispatchEvent(new CustomEvent(...)), 0)`. If it
// fires after Vitest has torn the jsdom environment down, `CustomEvent` is Node's native class again and jsdom throws
// "parameter 1 is not of type 'Event'" as an UNHANDLED error that fails the whole run although every test passed
// (seen on CI in SubmissionDrawer-refresh and RenewalSubmitDialog-photo-failure). vitest.setup.ts therefore lets those
// zero-delay timers run after every test while jsdom is still installed.
//
// This file leaves a Radix dialog mounted at the end of its only test, then (in the file's last hook, which runs after
// the setup file's afterEach but before the real environment teardown) swaps in the native CustomEvent exactly as the
// teardown does and waits for any still-pending timer to fire. Without the setup flush the timer fires into the
// native class and Vitest reports the unhandled TypeError.
const jsdomCustomEvent = globalThis.CustomEvent
const realSetTimeout = globalThis.setTimeout

describe('Radix FocusScope unmount timer', () => {
  it('has run before the environment is torn down', () => {
    render(
      <Dialog.Root open>
        <Dialog.Portal>
          <Dialog.Content aria-describedby={undefined}>
            <Dialog.Title>Teardown probe</Dialog.Title>
            <button>Focusable</button>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>,
    )
    expect(screen.getByText('Teardown probe')).toBeInTheDocument()
  })

  afterAll(async () => {
    // jsdom's CustomEvent is Node's `Event`-incompatible stand-in once the environment is gone.
    globalThis.CustomEvent = class NativeLike {} as unknown as typeof CustomEvent
    await new Promise((resolve) => realSetTimeout(resolve, 50))
    globalThis.CustomEvent = jsdomCustomEvent
  })
})
