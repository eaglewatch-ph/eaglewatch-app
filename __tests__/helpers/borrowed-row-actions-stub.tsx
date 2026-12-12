// Stand-in for MovementRowActions in the BorrowedView tests that drive the loan dialogs (Return, Extend, safe cancel, store-closed...).
// Wire it with:
//   vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)
// It renders what BorrowedView hands the real component: the row's ONE main button (with its disabled state and title), the menu's
// "Extend return date…" item (only when onExtend is passed) and the Details toggle. The real menu is covered by
// MovementRowActions.layout.test.tsx and row-actions-items.test.ts.
import * as React from 'react'

type StubProps = {
  primary?: { label: string; onClick?: () => void; href?: string; disabled?: boolean; title?: string }
  onExtend?: () => void
  details?: { open: boolean; onToggle: () => void; controlsId: string }
}

function BorrowedRowActionsStub({ primary, onExtend, details }: StubProps) {
  return (
    <div>
      {primary && (primary.href && !primary.disabled
        ? <a href={primary.href}>{primary.label}</a>
        : <button type="button" disabled={primary.disabled} title={primary.disabled ? primary.title : undefined} onClick={primary.onClick}>{primary.label}</button>)}
      {onExtend && <button type="button" onClick={onExtend}>Extend return date…</button>}
      {details && <button type="button" aria-expanded={details.open} aria-controls={details.controlsId} onClick={details.onToggle}>Details</button>}
    </div>
  )
}

export default { default: BorrowedRowActionsStub }
