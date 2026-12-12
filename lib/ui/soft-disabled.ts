// Shared by the confirm dialogs: the focusable "aria-disabled" look and the held-key guard.

import type { KeyboardEvent } from 'react'

// What `disabled` would paint (the button primitive's disabled: variants), for the focusable aria-disabled state.
export const SOFT_DISABLED = 'opacity-50 cursor-not-allowed'

// A browser clicks a focused button on every Enter keydown (Space on keyup) that is not default-prevented, auto-repeat included.
// Only those two keys are swallowed: a held Tab (the focus trap) or arrow key must keep working.
export const dropRepeat = (e: KeyboardEvent<HTMLElement>) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault() }
