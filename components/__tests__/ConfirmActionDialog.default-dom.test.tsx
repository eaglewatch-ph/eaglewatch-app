import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

afterEach(cleanup)

// Pins the confirm button's look for every existing caller (confirmVariant omitted). Catches a silent
// restyle of the ~30 pages that open this dialog.
describe('ConfirmActionDialog default DOM', () => {
  it('confirm button className is unchanged when no variant is given', async () => {
    render(
      <ConfirmActionDialog
        open onOpenChange={() => {}} title="Sure?" description="d" confirmLabel="Delete movement" onConfirm={() => {}}
      />,
    )
    const confirm = await dialogBtn('Delete movement')
    expect(confirm.className).toMatchSnapshot()
  })

  // Without it a delete confirm looks the same as a harmless one.
  it('destructive confirm uses the destructive look', async () => {
    render(
      <ConfirmActionDialog
        open onOpenChange={() => {}} title="Sure?" description="d" confirmLabel="Delete movement"
        confirmVariant="destructive" onConfirm={() => {}}
      />,
    )
    const confirm = await dialogBtn('Delete movement')
    expect(confirm.className).toContain('bg-destructive')
    expect(confirm.className).not.toContain('bg-primary')
  })
})
