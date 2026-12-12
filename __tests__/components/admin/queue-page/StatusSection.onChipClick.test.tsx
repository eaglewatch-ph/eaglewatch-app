// __tests__/components/admin/queue-page/StatusSection.onChipClick.test.tsx
//
// Phase-1 quick-file restore. Proves the shell forwards an optional
// `onChipClick` handler into BOTH the desktop column renderers (via the new
// 3rd `ctx` arg to ColumnDef.render) and the mobile card renderers (via the
// existing MobileFieldsContext), and that omitting it stays backward-compatible.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import StatusSection from '@/components/admin/queue-page/StatusSection'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import type {
  ColumnDef,
  MobileFieldsConfig,
  MobileFieldsContext,
  StatusTaxonomyEntry,
} from '@/components/admin/queue-page/types'

// StatusSection calls useRouter()/useSearchParams()/usePathname(); mock them
// for jsdom (same shape as StatusSection.expanded.test.tsx).
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/admin/test',
}))

type Row = { id: string; name: string; status: string }
const rows: Row[] = [{ id: 'r1', name: 'Alpha', status: 'pending' }]
const taxonomy: StatusTaxonomyEntry = { id: 'pending', label: 'Pending', tone: 'pending' }

const GUARD = { id: 'r1', full_name: 'Alpha', guard_code: 'GC', guard_position: 'Guard', detachment_id: 'D1' }

function renderSection(overrides: Partial<React.ComponentProps<typeof StatusSection<Row>>> = {}) {
  // Desktop column whose render uses the NEW 3rd `ctx` arg.
  const columns: ColumnDef<Row>[] = [
    {
      id: 'movement',
      label: 'Movement',
      render: (r, _i, ctx?: MobileFieldsContext<Row>) => (
        <button
          onClick={(e) => {
            e.stopPropagation()
            ctx?.onChipClick?.(GUARD, 'on_sick_leave')
          }}
        >
          DCHIP-{r.id}
        </button>
      ),
    },
    { id: 'status', label: 'Status', render: (r) => <span>{r.status}</span> },
  ]
  // Mobile primary uses the existing ctx arg — now also carrying onChipClick.
  const mobileFields: MobileFieldsConfig<Row> = {
    primary: (r, ctx) => (
      <button onClick={() => ctx?.onChipClick?.(GUARD, 'on_sick_leave')}>MCHIP-{r.id}</button>
    ),
    secondary: () => null,
  }
  return render(
    <BulkSelectionProvider bulkMode={false}>
      <StatusSection<Row>
        taxonomy={taxonomy}
        rows={rows}
        totalRows={rows.length}
        page={1}
        perPage={20}
        prevHref={null}
        nextHref={null}
        onPerPageChange={() => {}}
        columns={columns}
        mobileFields={mobileFields}
        getRowId={(r) => r.id}
        hasFilters={false}
        {...overrides}
      />
    </BulkSelectionProvider>,
  )
}

beforeEach(() => cleanup())

describe('StatusSection — onChipClick row-context forwarding', () => {
  it('forwards onChipClick into the desktop column render ctx (3rd arg)', () => {
    const onChipClick = vi.fn()
    const { container } = renderSection({ onChipClick })
    const table = container.querySelector('table')!
    fireEvent.click(within(table).getByText('DCHIP-r1'))
    expect(onChipClick).toHaveBeenCalledWith(GUARD, 'on_sick_leave')
  })

  it('forwards onChipClick into the mobile card renderers ctx', () => {
    const onChipClick = vi.fn()
    renderSection({ onChipClick })
    // MCHIP- is rendered only by mobileFields.primary (desktop column renders DCHIP-).
    fireEvent.click(screen.getByText('MCHIP-r1'))
    expect(onChipClick).toHaveBeenCalledWith(GUARD, 'on_sick_leave')
  })

  it('is backward-compatible when onChipClick is omitted (ctx field undefined, no throw)', () => {
    const { container } = renderSection()
    const table = container.querySelector('table')!
    expect(() => fireEvent.click(within(table).getByText('DCHIP-r1'))).not.toThrow()
  })
})
