// lib/movements/row-actions-items.test.ts
// TDD: tests first. Pure unit tests — no React, no server deps.

import { describe, it, expect } from 'vitest'
import { getMovementRowActionItems, getQueueRowMainAction, isStackedRowTab } from './row-actions-items'
import type { MovementRowActionContext, MovementActionKey } from './row-actions-items'

// ─── helpers ────────────────────────────────────────────────────────────────

function keys(ctx: MovementRowActionContext): MovementActionKey[] {
  return getMovementRowActionItems(ctx).map((i) => i.key)
}

function has(ctx: MovementRowActionContext, key: MovementActionKey): boolean {
  return keys(ctx).includes(key)
}

// ─── Withdraw XOR Cancel invariant — must hold for every possible status ─────

const ALL_STATUSES = [
  'pending', 'needs_review', 'flagged',
  'acknowledged', 'approved_back_to_duty', 'deployed', 'borrowed',
  'cancelled', 'withdrawn', 'back_to_duty',
]

const BASE_CTX_QUEUE = (reviewStatus: string): MovementRowActionContext => ({
  tab: 'queue',
  reviewStatus,
  isSuperAdmin: false,
})

describe('XOR invariant: withdraw and cancel are never both present', () => {
  for (const status of ALL_STATUSES) {
    it(`queue tab / status=${status}`, () => {
      const ctx = BASE_CTX_QUEUE(status)
      const w = has(ctx, 'withdraw')
      const c = has(ctx, 'cancel')
      expect(w && c).toBe(false)
    })

    it(`records tab / status=${status} — withdraw AND cancel both absent`, () => {
      const ctx: MovementRowActionContext = {
        tab: 'records',
        reviewStatus: status,
        isSuperAdmin: false,
      }
      // Records is a historical archive: neither lifecycle action is ever offered.
      expect(has(ctx, 'withdraw')).toBe(false)
      expect(has(ctx, 'cancel')).toBe(false)
    })

    it(`out-guards tab / status=${status}`, () => {
      const ctx: MovementRowActionContext = {
        tab: 'out-guards',
        reviewStatus: status,
        isOverdue: true,
        isSuperAdmin: false,
      }
      const w = has(ctx, 'withdraw')
      const c = has(ctx, 'cancel')
      expect(w && c).toBe(false)
    })
  }
})

// ─── Queue tab scenarios ─────────────────────────────────────────────────────

describe('queue / pending — non-super-admin', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'pending',
    isSuperAdmin: false,
  }
  it('includes acknowledge', () => expect(has(ctx, 'acknowledge')).toBe(true))
  it('includes flag', () => expect(has(ctx, 'flag')).toBe(true))
  it('includes withdraw (not cancel)', () => {
    expect(has(ctx, 'withdraw')).toBe(true)
    expect(has(ctx, 'cancel')).toBe(false)
  })
  it('always includes copy', () => expect(has(ctx, 'copy')).toBe(true))
  it('no delete when not super-admin', () => expect(has(ctx, 'delete')).toBe(false))
  it('no awol/returned/nudge on queue', () => {
    expect(has(ctx, 'confirm_awol')).toBe(false)
    expect((keys(ctx) as string[]).includes('returned')).toBe(false)
    expect(has(ctx, 'nudge')).toBe(false)
  })
})

describe('queue / pending — super-admin', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'pending',
    isSuperAdmin: true,
  }
  it('includes delete', () => expect(has(ctx, 'delete')).toBe(true))
  it('delete is danger kind', () => {
    const item = getMovementRowActionItems(ctx).find((i) => i.key === 'delete')
    expect(item?.kind).toBe('danger')
  })
})

describe('queue / needs_review', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'needs_review',
    isSuperAdmin: false,
  }
  it('includes acknowledge', () => expect(has(ctx, 'acknowledge')).toBe(true))
  it('includes flag', () => expect(has(ctx, 'flag')).toBe(true))
  // Reset to Pending: send the parked duplicate back to the queue for review.
  it('includes reset_pending', () => expect(has(ctx, 'reset_pending')).toBe(true))
  // from needs_review the machine offers cancelled but not withdrawn → cancel
  it('cancel not withdraw', () => {
    expect(has(ctx, 'cancel')).toBe(true)
    expect(has(ctx, 'withdraw')).toBe(false)
  })
  it('includes copy', () => expect(has(ctx, 'copy')).toBe(true))
  it('reset_pending has group review', () => {
    const item = getMovementRowActionItems(ctx).find((i) => i.key === 'reset_pending')
    expect(item?.group).toBe('review')
  })
  it('delete absent when not super-admin', () => expect(has(ctx, 'delete')).toBe(false))
  it('delete present when super-admin', () => {
    const saCtx: MovementRowActionContext = { ...ctx, isSuperAdmin: true }
    expect(has(saCtx, 'delete')).toBe(true)
  })
})

describe('queue / needs_review — reset_pending ONLY on needs_review', () => {
  it('non-needs_review queue rows do NOT include reset_pending', () => {
    const statuses = ['pending', 'flagged', 'acknowledged', 'cancelled', 'withdrawn', 'deployed', 'borrowed']
    for (const s of statuses) {
      const ctx: MovementRowActionContext = { tab: 'queue', reviewStatus: s, isSuperAdmin: false }
      expect(has(ctx, 'reset_pending')).toBe(false)
    }
  })

  it('non-queue tabs never include reset_pending (even with needs_review status)', () => {
    const tabs: MovementRowActionContext['tab'][] = ['out-guards', 'new-guards', 'records', 'borrowed']
    for (const tab of tabs) {
      const ctx: MovementRowActionContext = { tab, reviewStatus: 'needs_review', isSuperAdmin: false }
      expect(has(ctx, 'reset_pending')).toBe(false)
    }
  })
})

describe('queue / flagged', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'flagged',
    isSuperAdmin: false,
  }
  it('includes acknowledge', () => expect(has(ctx, 'acknowledge')).toBe(true))
  // from flagged the machine has no flagged self-loop → no Flag item
  it('no flag action (cannot flag an already-flagged row)', () => {
    expect(has(ctx, 'flag')).toBe(false)
  })
  // from flagged the machine offers withdrawn → withdraw
  it('includes withdraw not cancel', () => {
    expect(has(ctx, 'withdraw')).toBe(true)
    expect(has(ctx, 'cancel')).toBe(false)
  })
})

describe('queue / acknowledged', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'acknowledged',
    isSuperAdmin: false,
  }
  it('no acknowledge (cannot acknowledge an already-acknowledged row)', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
  })
  // Acknowledged rows can be escalated (Flag — lateral move) or undone
  // (Back to Pending — reverts the guard's status to its prior snapshot).
  it('includes flag', () => expect(has(ctx, 'flag')).toBe(true))
  it('includes back_to_pending', () => expect(has(ctx, 'back_to_pending')).toBe(true))
  it('cancel (not withdraw)', () => {
    expect(has(ctx, 'cancel')).toBe(true)
    expect(has(ctx, 'withdraw')).toBe(false)
  })
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
})

describe('queue / RBTD (request_back_to_duty) — approve, never acknowledge', () => {
  it('pending RBTD offers Approve (Back to Duty), not Acknowledge', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', movementType: 'request_back_to_duty', isSuperAdmin: false,
    }
    expect(has(ctx, 'approve_btd')).toBe(true)
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(true) // can still flag a pending RBTD
  })
  it('flagged RBTD offers Approve (Back to Duty), not Acknowledge', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'flagged', movementType: 'request_back_to_duty', isSuperAdmin: false,
    }
    expect(has(ctx, 'approve_btd')).toBe(true)
    expect(has(ctx, 'acknowledge')).toBe(false)
  })
  it('needs_review RBTD offers neither approve nor acknowledge (reset to pending first)', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'needs_review', movementType: 'request_back_to_duty', isSuperAdmin: false,
    }
    expect(has(ctx, 'approve_btd')).toBe(false)
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'reset_pending')).toBe(true)
  })
  it('a non-RBTD pending row still offers Acknowledge, not approve_btd', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', movementType: 'on_sick_leave', isSuperAdmin: false,
    }
    expect(has(ctx, 'acknowledge')).toBe(true)
    expect(has(ctx, 'approve_btd')).toBe(false)
  })
})

describe('queue / cancelled — terminal', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'cancelled',
    isSuperAdmin: false,
  }
  it('no ack, no flag, no withdraw, no cancel', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
    expect(has(ctx, 'withdraw')).toBe(false)
    expect(has(ctx, 'cancel')).toBe(false)
  })
  it('still has copy', () => expect(has(ctx, 'copy')).toBe(true))
})

describe('queue / withdrawn — terminal', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'withdrawn',
    isSuperAdmin: false,
  }
  it('no withdraw, no cancel', () => {
    expect(has(ctx, 'withdraw')).toBe(false)
    expect(has(ctx, 'cancel')).toBe(false)
  })
  it('still has copy', () => expect(has(ctx, 'copy')).toBe(true))
})

// ─── Out-guards tab — overdue ────────────────────────────────────────────────

describe('out-guards / overdue / acknowledged — super-admin', () => {
  const ctx: MovementRowActionContext = {
    tab: 'out-guards',
    reviewStatus: 'acknowledged',
    isOverdue: true,
    isSuperAdmin: true,
  }
  it('includes confirm_awol', () => expect(has(ctx, 'confirm_awol')).toBe(true))
  it("has no returned item: Mark returned is the primary button of the row", () => {
    expect(keys(ctx)).not.toContain('returned')
  })
  it('includes nudge', () => expect(has(ctx, 'nudge')).toBe(true))
  it('cancel not withdraw', () => {
    expect(has(ctx, 'cancel')).toBe(true)
    expect(has(ctx, 'withdraw')).toBe(false)
  })
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
  it('delete when super-admin', () => expect(has(ctx, 'delete')).toBe(true))
  it('no ack/flag on out-guards tab', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
  })
})

describe('out-guards / NOT overdue — no awol/returned/nudge', () => {
  const ctx: MovementRowActionContext = {
    tab: 'out-guards',
    reviewStatus: 'acknowledged',
    isOverdue: false,
    isSuperAdmin: false,
  }
  it('no confirm_awol', () => expect(has(ctx, 'confirm_awol')).toBe(false))
  it('no returned', () => expect((keys(ctx) as string[]).includes('returned')).toBe(false))
  it('no nudge', () => expect(has(ctx, 'nudge')).toBe(false))
})

// ─── Records tab ─────────────────────────────────────────────────────────────
// Records is a historical archive: no withdraw, no cancel on ANY status.
// Only copy (always) + delete (super-admin only). No print in the menu —
// Print renders under the Movement chip as a plain link.

describe('records / back_to_duty (terminal) — super-admin', () => {
  const ctx: MovementRowActionContext = {
    tab: 'records',
    reviewStatus: 'back_to_duty',
    isSuperAdmin: true,
  }
  it('no ack/flag', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
  })
  it('no awol/returned/nudge', () => {
    expect(has(ctx, 'confirm_awol')).toBe(false)
    expect((keys(ctx) as string[]).includes('returned')).toBe(false)
    expect(has(ctx, 'nudge')).toBe(false)
  })
  it('copy always', () => expect(has(ctx, 'copy')).toBe(true))
  it('delete when super-admin', () => expect(has(ctx, 'delete')).toBe(true))
  it('no withdraw no cancel — records suppresses both', () => {
    expect(has(ctx, 'withdraw')).toBe(false)
    expect(has(ctx, 'cancel')).toBe(false)
  })
})

describe('records / acknowledged — no withdraw or cancel regardless of status', () => {
  const ctx: MovementRowActionContext = {
    tab: 'records',
    reviewStatus: 'acknowledged',
    isSuperAdmin: false,
  }
  it('no cancel (records suppresses cancel even for cancellable statuses)', () => {
    expect(has(ctx, 'cancel')).toBe(false)
  })
  it('no withdraw', () => expect(has(ctx, 'withdraw')).toBe(false))
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
  it('no delete when not super-admin', () => expect(has(ctx, 'delete')).toBe(false))
})

describe('records / pending — no withdraw (records suppresses it)', () => {
  const ctx: MovementRowActionContext = {
    tab: 'records',
    reviewStatus: 'pending',
    isSuperAdmin: false,
  }
  it('no withdraw even though pending is a withdraw-eligible status on other tabs', () => {
    expect(has(ctx, 'withdraw')).toBe(false)
  })
  it('no cancel', () => expect(has(ctx, 'cancel')).toBe(false))
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
})

describe('records / deployed — super-admin delete only + copy', () => {
  const ctx: MovementRowActionContext = {
    tab: 'records',
    reviewStatus: 'deployed',
    isSuperAdmin: true,
  }
  it('no cancel (records suppresses)', () => expect(has(ctx, 'cancel')).toBe(false))
  it('no withdraw', () => expect(has(ctx, 'withdraw')).toBe(false))
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
  it('delete (super-admin)', () => expect(has(ctx, 'delete')).toBe(true))
})

// ─── delete gated solely on isSuperAdmin ─────────────────────────────────────

describe('delete visibility — only isSuperAdmin', () => {
  const statusesToCheck = ['pending', 'acknowledged', 'cancelled']

  for (const status of statusesToCheck) {
    it(`hidden when !isSuperAdmin / status=${status}`, () => {
      const ctx: MovementRowActionContext = {
        tab: 'queue', reviewStatus: status, isSuperAdmin: false,
      }
      expect(has(ctx, 'delete')).toBe(false)
    })
    it(`shown when isSuperAdmin / status=${status}`, () => {
      const ctx: MovementRowActionContext = {
        tab: 'queue', reviewStatus: status, isSuperAdmin: true,
      }
      expect(has(ctx, 'delete')).toBe(true)
    })
  }
})

// ─── Order invariant ─────────────────────────────────────────────────────────

describe('ordering: review items before lifecycle before delete', () => {
  it('ack appears before withdraw which appears before copy which appears before delete', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue',
      reviewStatus: 'pending',
      isSuperAdmin: true,
    }
    const k = keys(ctx)
    const ackIdx = k.indexOf('acknowledge')
    const withIdx = k.indexOf('withdraw')
    const copyIdx = k.indexOf('copy')
    const delIdx = k.indexOf('delete')
    // Every tab shares the stacked order: Copy details, then Withdraw / Cancel, then Delete.
    expect(ackIdx).toBeLessThan(copyIdx)
    expect(copyIdx).toBeLessThan(withIdx)
    expect(withIdx).toBeLessThan(delIdx)
  })
})

// ─── Group field consistency ──────────────────────────────────────────────────

describe('group field', () => {
  it('delete has group danger', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true,
    }
    const del = getMovementRowActionItems(ctx).find((i) => i.key === 'delete')
    expect(del?.group).toBe('danger')
  })

  it('copy has group lifecycle', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: false,
    }
    const cp = getMovementRowActionItems(ctx).find((i) => i.key === 'copy')
    expect(cp?.group).toBe('lifecycle')
  })

  it('acknowledge has group review', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: false,
    }
    const ack = getMovementRowActionItems(ctx).find((i) => i.key === 'acknowledge')
    expect(ack?.group).toBe('review')
  })
})

// ─── deployed status ─────────────────────────────────────────────────────────

describe('queue / deployed — cancel (not withdraw)', () => {
  const ctx: MovementRowActionContext = {
    tab: 'queue',
    reviewStatus: 'deployed',
    isSuperAdmin: false,
  }
  it('cancel present', () => expect(has(ctx, 'cancel')).toBe(true))
  it('no withdraw', () => expect(has(ctx, 'withdraw')).toBe(false))
})

// ─── borrowed tab ─────────────────────────────────────────────────────────────

describe('borrowed tab / borrowed status', () => {
  const ctx: MovementRowActionContext = {
    tab: 'borrowed',
    reviewStatus: 'borrowed',
    isSuperAdmin: false,
  }
  it('cancel present (borrowed is in cancellable set)', () => expect(has(ctx, 'cancel')).toBe(true))
  it('no withdraw', () => expect(has(ctx, 'withdraw')).toBe(false))
  it('no ack/flag/awol', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
    expect(has(ctx, 'confirm_awol')).toBe(false)
  })
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
})

describe('borrowed tab / isReturned=true — cancel suppressed, copy/delete still present', () => {
  const ctx: MovementRowActionContext = {
    tab: 'borrowed',
    reviewStatus: 'borrowed',
    isSuperAdmin: false,
    isReturned: true,
  }
  it('NO cancel (returned loan cannot be cancelled)', () => expect(has(ctx, 'cancel')).toBe(false))
  it('NO withdraw', () => expect(has(ctx, 'withdraw')).toBe(false))
  it('copy still present', () => expect(has(ctx, 'copy')).toBe(true))
  it('no delete when not super-admin', () => expect(has(ctx, 'delete')).toBe(false))

  it('delete present when super-admin', () => {
    const saCtx: MovementRowActionContext = { ...ctx, isSuperAdmin: true }
    expect(has(saCtx, 'delete')).toBe(true)
  })

  it('no ack/flag/awol on returned borrowed row', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
    expect(has(ctx, 'confirm_awol')).toBe(false)
  })
})

describe('borrowed tab / isReturned=false (explicit) — cancel still present', () => {
  const ctx: MovementRowActionContext = {
    tab: 'borrowed',
    reviewStatus: 'borrowed',
    isSuperAdmin: false,
    isReturned: false,
  }
  it('cancel present when active loan (isReturned=false)', () => expect(has(ctx, 'cancel')).toBe(true))
  it('copy present', () => expect(has(ctx, 'copy')).toBe(true))
})

describe('isReturned has NO effect on other tabs', () => {
  it('queue tab: cancel still present when isReturned is set (isReturned only applies to borrowed tab)', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue',
      reviewStatus: 'borrowed',
      isSuperAdmin: false,
      isReturned: true,
    }
    // On queue tab, isReturned is irrelevant — cancel follows normal logic
    expect(has(ctx, 'cancel')).toBe(true)
  })
})

// ─── canQuickFile gate — file_movement / file_request are tracker-only ────────

describe('canQuickFile gate', () => {
  it('file_movement and file_request are absent when canQuickFile is not set (default for all non-tracker surfaces)', () => {
    // Simulate every non-tracker caller — none of them set canQuickFile
    const nonTrackerCtxs: MovementRowActionContext[] = [
      { tab: 'queue',      reviewStatus: 'pending',      isSuperAdmin: false },
      { tab: 'out-guards', reviewStatus: 'acknowledged', isSuperAdmin: false },
      { tab: 'new-guards', reviewStatus: 'pending',      isSuperAdmin: false },
      { tab: 'records',    reviewStatus: 'deployed',     isSuperAdmin: false },
      { tab: 'borrowed',   reviewStatus: 'borrowed',     isSuperAdmin: false },
    ]
    for (const ctx of nonTrackerCtxs) {
      expect(has(ctx, 'file_movement')).toBe(false)
      expect(has(ctx, 'file_request')).toBe(false)
    }
  })

  it('file_movement and file_request appear when canQuickFile is true (tracker opt-in)', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards',
      reviewStatus: 'acknowledged',
      isSuperAdmin: false,
      canQuickFile: true,
    }
    expect(has(ctx, 'file_movement')).toBe(true)
    expect(has(ctx, 'file_request')).toBe(true)
  })

  it('file_movement and file_request are absent when canQuickFile is explicitly false', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards',
      reviewStatus: 'acknowledged',
      isSuperAdmin: false,
      canQuickFile: false,
    }
    expect(has(ctx, 'file_movement')).toBe(false)
    expect(has(ctx, 'file_request')).toBe(false)
  })

  it('file_movement and file_request have group lifecycle', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards',
      reviewStatus: 'acknowledged',
      isSuperAdmin: false,
      canQuickFile: true,
    }
    const items = getMovementRowActionItems(ctx)
    const fm = items.find((i) => i.key === 'file_movement')
    const fr = items.find((i) => i.key === 'file_request')
    expect(fm?.group).toBe('lifecycle')
    expect(fr?.group).toBe('lifecycle')
  })

  it('out-guards order: Edit record, File a different movement, File a guard request, Copy, Withdraw/Cancel, Delete', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards', reviewStatus: 'acknowledged', isOverdue: true, isSuperAdmin: true, canQuickFile: true,
    }
    expect(keys(ctx)).toEqual(['confirm_awol', 'nudge', 'edit', 'file_movement', 'file_request', 'copy', 'cancel', 'delete'])
    expect(getMovementRowActionItems(ctx).find((i) => i.key === 'file_movement')?.label).toBe('File a different movement')
    expect(getMovementRowActionItems(ctx).find((i) => i.key === 'file_request')?.label).toBe('File a guard request')
  })

  it('a status-only row gets only the two quick-file items (no edit/copy/delete: there is no movement)', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards', reviewStatus: 'status_only', isSuperAdmin: true, canQuickFile: true, statusOnly: true,
    }
    expect(keys(ctx)).toEqual(['file_movement', 'file_request'])
    expect(keys({ ...ctx, canEdit: false })).toEqual(['file_request'])
  })

  it('Edit record and the quick-file items come before Copy details on the Queue, like every list tab', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue',
      reviewStatus: 'acknowledged',
      isSuperAdmin: false,
      canQuickFile: true,
    }
    const k = keys(ctx)
    expect(k.indexOf('edit')).toBeGreaterThanOrEqual(0)
    expect(k.indexOf('file_movement')).toBeGreaterThan(k.indexOf('edit'))
    expect(k.indexOf('file_request')).toBeGreaterThan(k.indexOf('file_movement'))
    expect(k.indexOf('copy')).toBeGreaterThan(k.indexOf('file_request'))
  })
})

// ─── new-guards tab ──────────────────────────────────────────────────────────

describe('new-guards tab / pending status', () => {
  const ctx: MovementRowActionContext = {
    tab: 'new-guards',
    reviewStatus: 'pending',
    isSuperAdmin: false,
  }
  it('no ack/flag on new-guards tab', () => {
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'flag')).toBe(false)
  })
  it('withdraw (pending)', () => expect(has(ctx, 'withdraw')).toBe(true))
  it('copy', () => expect(has(ctx, 'copy')).toBe(true))
})

// ─── Batch B: on_duty_borrowed — confirm, never acknowledge ──────────────────

describe('on_duty_borrowed — confirm, never acknowledge (Batch B)', () => {
  it('pending loan offers confirm_borrowed instead of acknowledge', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending',
      movementType: 'on_duty_borrowed', isSuperAdmin: false,
    }
    expect(has(ctx, 'confirm_borrowed')).toBe(true)
    expect(has(ctx, 'acknowledge')).toBe(false)
  })

  it('duplicate-parked loan (needs_review) offers confirm_borrowed too', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'needs_review',
      movementType: 'on_duty_borrowed', isSuperAdmin: false,
    }
    expect(has(ctx, 'confirm_borrowed')).toBe(true)
    expect(has(ctx, 'acknowledge')).toBe(false)
    expect(has(ctx, 'reset_pending')).toBe(true)
  })

  it('confirm_borrowed never appears for other types or other statuses', () => {
    expect(has({ tab: 'queue', reviewStatus: 'pending', movementType: 'on_sick_leave', isSuperAdmin: false }, 'confirm_borrowed')).toBe(false)
    expect(has({ tab: 'queue', reviewStatus: 'borrowed', movementType: 'on_duty_borrowed', isSuperAdmin: false }, 'confirm_borrowed')).toBe(false)
    expect(has({ tab: 'records', reviewStatus: 'pending', movementType: 'on_duty_borrowed', isSuperAdmin: false }, 'confirm_borrowed')).toBe(false)
  })

  it('flagged loan has NO accept verb — must go back to pending first', () => {
    // flagged → borrowed is not a machine edge and flagged → acknowledged is
    // type-denied for loans, so the review group offers no accept action.
    // Intentional: reset the flagged loan to pending, then confirm.
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'flagged',
      movementType: 'on_duty_borrowed', isSuperAdmin: false,
    }
    expect(has(ctx, 'confirm_borrowed')).toBe(false)
    expect(has(ctx, 'acknowledge')).toBe(false)
  })
})

// ─── Batch B OOS#4: labels come from the canonical action-label source ────────

describe('labels come from the canonical action-label source (OOS#4)', () => {
  it('needs_review pending-target is "Reset to Pending", acknowledged is "Back to Pending"', () => {
    const nr = getMovementRowActionItems({ tab: 'queue', reviewStatus: 'needs_review', isSuperAdmin: false })
    expect(nr.find((i) => i.key === 'reset_pending')?.label).toBe('Reset to Pending')
    const ack = getMovementRowActionItems({ tab: 'queue', reviewStatus: 'acknowledged', isSuperAdmin: false })
    expect(ack.find((i) => i.key === 'back_to_pending')?.label).toBe('Back to Pending')
  })
})

// ─── viewerIsAdmin=false gate — portal supervisor narrowing (Task 4) ──────────

describe('viewerIsAdmin=false narrows the menu to copy + quick-file only', () => {
  it('strips acknowledge/flag/delete even for a super-admin context', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true, viewerIsAdmin: false,
    }
    const k = keys(ctx)
    expect(k).toEqual(['copy'])
  })

  it('keeps quick-file items when canQuickFile is true, still strips everything else', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards', reviewStatus: 'acknowledged', isOverdue: true,
      isSuperAdmin: true, canQuickFile: true, viewerIsAdmin: false,
    }
    const k = keys(ctx)
    expect(new Set(k)).toEqual(new Set(['copy', 'file_movement', 'file_request']))
    expect(has(ctx, 'confirm_awol')).toBe(false)
    expect((keys(ctx) as string[]).includes('returned')).toBe(false)
    expect(has(ctx, 'nudge')).toBe(false)
    expect(has(ctx, 'delete')).toBe(false)
  })

  it('strips withdraw/cancel/delete on records tab too', () => {
    const ctx: MovementRowActionContext = {
      tab: 'records', reviewStatus: 'acknowledged', isSuperAdmin: true, viewerIsAdmin: false,
    }
    expect(keys(ctx)).toEqual(['copy'])
  })

  it('viewerIsAdmin=true (explicit) behaves identically to omitted (default admin)', () => {
    const withTrue: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true, viewerIsAdmin: true,
    }
    const omitted: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true,
    }
    expect(keys(withTrue)).toEqual(keys(omitted))
  })
})

// ─── Batch B: acknowledge absent for request_back_to_duty across all statuses ─

describe('RBTD — acknowledge absent for every queue status', () => {
  const RBTD_QUEUE_STATUSES = ALL_STATUSES
  for (const status of RBTD_QUEUE_STATUSES) {
    it(`acknowledge absent for RBTD queue status=${status}`, () => {
      const ctx: MovementRowActionContext = {
        tab: 'queue', reviewStatus: status,
        movementType: 'request_back_to_duty', isSuperAdmin: false,
      }
      expect(has(ctx, 'acknowledge')).toBe(false)
    })
  }
})

// ─── canEdit=false gate — read-only deployment classification ────────────────

describe('canEdit=false narrows the menu to copy only', () => {
  it('strips every transition item on the queue tab', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: false, canEdit: false,
    }
    expect(keys(ctx)).toEqual(['copy'])
  })

  it('strips the RBTD approve verb', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending',
      movementType: 'request_back_to_duty', isSuperAdmin: false, canEdit: false,
    }
    expect(has(ctx, 'approve_btd')).toBe(false)
    expect(keys(ctx)).toEqual(['copy'])
  })

  it('strips Delete even for a super-admin context', () => {
    const ctx: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true, canEdit: false,
    }
    expect(has(ctx, 'delete')).toBe(false)
    expect(keys(ctx)).toEqual(['copy'])
  })

  it('strips the out-guards AWOL actions', () => {
    const ctx: MovementRowActionContext = {
      tab: 'out-guards', reviewStatus: 'acknowledged', isOverdue: true,
      isSuperAdmin: true, canEdit: false,
    }
    expect(keys(ctx)).toEqual(['copy'])
  })

  it('strips File movement but keeps File request — unlike the portal narrowing', () => {
    const readOnlyAdmin: MovementRowActionContext = {
      tab: 'out-guards', reviewStatus: 'acknowledged', isOverdue: true,
      isSuperAdmin: false, canQuickFile: true, canEdit: false,
    }
    // A viewer may file a REQUEST (the modal opens locked to requests); a movement is refused
    // server-side (adminSubmitMovement -> requireSectionEdit('deployment')).
    expect(keys(readOnlyAdmin)).toEqual(['file_request', 'copy'])
    expect(has(readOnlyAdmin, 'file_movement')).toBe(false)

    // A supervisor (viewerIsAdmin:false) also has canEdit=false — they hold no
    // classifications — but filing IS theirs to do, so quick-file survives.
    const supervisor: MovementRowActionContext = {
      ...readOnlyAdmin, viewerIsAdmin: false,
    }
    expect(new Set(keys(supervisor))).toEqual(new Set(['copy', 'file_movement', 'file_request']))
  })

  it('canEdit=true (explicit) behaves identically to omitted', () => {
    const withTrue: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true, canEdit: true,
    }
    const omitted: MovementRowActionContext = {
      tab: 'queue', reviewStatus: 'pending', isSuperAdmin: true,
    }
    expect(keys(withTrue)).toEqual(keys(omitted))
  })
})

// ─── Stacked list tabs: the editor link and Records' status widget live in the menu ─────────────────────────────
// Records and New Guards lose their standalone blue "Edit" link (the row stacks main / Action / Details), so the
// editor link must be a menu item or it disappears.

describe('stacked tabs keep a way into the editor and Records keeps its status changes', () => {
  const k = (ctx: Partial<MovementRowActionContext>) =>
    keys({ isSuperAdmin: false, reviewStatus: 'acknowledged', movementType: 'on_sick_leave', tab: 'records', ...ctx } as MovementRowActionContext)

  it('records keeps a way into the editor once the Edit button is gone', () => {
    expect(k({ tab: 'records', reviewStatus: 'acknowledged' })).toContain('edit')
    expect(k({ tab: 'records', isSuperAdmin: true }).at(-1)).toBe('delete')
  })

  it('records offers the status widget wherever the hidden Change Status block showed', () => {
    expect(k({ tab: 'records', reviewStatus: 'acknowledged' })).toEqual(['change_status', 'edit', 'copy'])
    expect(k({ tab: 'records', reviewStatus: 'pending' })).toEqual(['change_status', 'edit', 'copy'])
    // same gate as MovementDetailsBody: none for terminal rows, roster-import returns, viewers, the portal
    expect(k({ tab: 'records', reviewStatus: 'cancelled' })).not.toContain('change_status')
    expect(k({ tab: 'records', reviewStatus: 'withdrawn' })).not.toContain('change_status')
    expect(k({ tab: 'records', reviewStatus: 'acknowledged', systemFiledImportReturn: true })).toEqual(['edit', 'copy'])
    expect(k({ tab: 'records', reviewStatus: 'acknowledged', canEdit: false })).toEqual(['copy'])
    expect(k({ tab: 'records', reviewStatus: 'acknowledged', viewerIsAdmin: false })).toEqual(['copy'])
  })

  it('new guards keeps a way into the editor', () => {
    expect(k({ tab: 'new-guards' })[0]).toBe('edit')
  })

  // Catches: the Queue losing its only way into the full editor once the blue Edit button is gone.
  it('queue menu carries Edit record (no change_status, no extend item)', () => {
    expect(k({ tab: 'queue', reviewStatus: 'pending' })).toContain('edit')
    expect(k({ tab: 'queue', reviewStatus: 'pending', canEdit: false })).not.toContain('edit')
    expect(k({ tab: 'queue', reviewStatus: 'pending' })).not.toContain('change_status')
    expect(k({ tab: 'queue', reviewStatus: 'pending', canExtend: true })).not.toContain('extend')
  })

  it('isStackedRowTab is every list tab', () => {
    expect((['out-guards', 'new-guards', 'records', 'queue', 'borrowed'] as const).map(isStackedRowTab))
      .toEqual([true, true, true, true, true])
  })
})

// ─── Borrowed: Extend moves from an inline button into the menu ─────────────────────────────────────────────────
describe('borrowed menu', () => {
  const b = (ctx: Partial<MovementRowActionContext>) =>
    keys({ isSuperAdmin: false, reviewStatus: 'borrowed', movementType: 'on_duty_borrowed', tab: 'borrowed', canExtend: true, ...ctx } as MovementRowActionContext)

  // Catches: Extend lost when the inline button goes.
  it('an open loan offers Extend, Edit record, Copy, Cancel (and Delete for a super admin)', () => {
    expect(b({})).toEqual(['extend', 'edit', 'copy', 'cancel'])
    expect(b({ isSuperAdmin: true })).toEqual(['extend', 'edit', 'copy', 'cancel', 'delete'])
  })

  // Catches: Extend offered on a closed loan.
  it('a returned loan has no Extend and no Cancel; Copy (and Delete) stay', () => {
    expect(b({ isReturned: true })).toEqual(['edit', 'copy'])
    expect(b({ isReturned: true, isSuperAdmin: true })).toEqual(['edit', 'copy', 'delete'])
  })

  // Catches: a viewer offered a write the server refuses.
  it('a read-only deployment admin gets Copy only; the portal gets no Extend', () => {
    expect(b({ canEdit: false })).toEqual(['copy'])
    expect(b({ viewerIsAdmin: false })).toEqual(['copy'])
  })

  it('no Extend unless the caller can open the dialog', () => {
    expect(b({ canExtend: false })).toEqual(['edit', 'copy', 'cancel'])
  })
})

// Catches (R1-B9): a pending auto-filed Resignation's queue menu lost Cancel (Withdraw won the if / else-if, then the narrowing removed it),
// leaving Acknowledge alone.
describe('queue / auto-filed Resignation keeps Cancel', () => {
  const k = (reviewStatus: string) =>
    keys({ tab: 'queue', reviewStatus, movementType: 'resigned', isSuperAdmin: false, canEdit: true, autoFiledResignation: true })

  it('pending: Acknowledge and Cancel, never Withdraw or Flag', () => {
    expect(k('pending')).toEqual(['acknowledge', 'edit', 'copy', 'cancel'])
  })
  it('needs_review: Acknowledge, Reset to pending and Cancel', () => {
    expect(k('needs_review')).toEqual(['acknowledge', 'reset_pending', 'edit', 'copy', 'cancel'])
  })
})

describe('queue / approved RBTD whose guard is already on duty — Close request', () => {
  const ok: MovementRowActionContext = {
    tab: 'queue', reviewStatus: 'approved_back_to_duty', movementType: 'request_back_to_duty', isSuperAdmin: false,
    canEdit: true, guardAlreadyOnDuty: true,
  }
  // Catches: a cancel shortcut appearing on rows it must not touch (a pending request, a guard still out, a viewer, another tab).
  it('offers Close request only for an approved RBTD whose guard is on duty', () => {
    expect(has(ok, 'close_on_duty')).toBe(true)
    // still ahead of Cancel when the menu lists it
    expect(keys(ok).indexOf('close_on_duty')).toBeLessThan(keys(ok).indexOf('cancel'))
    expect(getMovementRowActionItems(ok).find((i) => i.key === 'close_on_duty')!.label).toBe('Close request (already on duty)')
    expect(has({ ...ok, reviewStatus: 'pending' }, 'close_on_duty')).toBe(false)
    expect(has({ ...ok, guardAlreadyOnDuty: false }, 'close_on_duty')).toBe(false)
    expect(has({ ...ok, canEdit: false }, 'close_on_duty')).toBe(false)
    expect(has({ ...ok, tab: 'records' }, 'close_on_duty')).toBe(false)
    expect(has({ ...ok, movementType: 'assignment_order' }, 'close_on_duty')).toBe(false)
  })
})

// ─── Queue row main button (#2609 PR 3b-2a) ──────────────────────────────────────────────────────────────────────
describe('queue / row main button', () => {
  const rbtd = (reviewStatus: string, extra: Partial<MovementRowActionContext> = {}): MovementRowActionContext => ({
    tab: 'queue', reviewStatus, movementType: 'request_back_to_duty', isSuperAdmin: false, canEdit: true, ...extra,
  })
  const main = (ctx: MovementRowActionContext) => getQueueRowMainAction(ctx)?.key ?? null

  // Catches: a row whose next step is a menu dive (the whole point of the main button), or the wrong verb for the type.
  it('a waiting return is approved, another report is acknowledged, a borrowed-guard report is confirmed', () => {
    expect(main(rbtd('pending'))).toBe('approve_btd')
    expect(main(rbtd('flagged'))).toBe('approve_btd')
    expect(getQueueRowMainAction(rbtd('pending'))!.label).toBe('Approve return')
    expect(main({ ...rbtd('pending'), movementType: 'on_sick_leave' })).toBe('acknowledge')
    expect(main({ ...rbtd('flagged'), movementType: 'on_sick_leave' })).toBe('acknowledge')
    expect(main({ ...rbtd('pending'), movementType: 'on_duty_borrowed' })).toBe('confirm_borrowed')
  })

  // Catches: a one-click "Approve return" on a possible duplicate (the state machine refuses it; the row can only be reset or flagged).
  it('a possible-duplicate return has no main button and keeps Reset to pending in the menu', () => {
    expect(main(rbtd('needs_review', { mainActionShown: true }))).toBeNull()
    expect(keys(rbtd('needs_review', { mainActionShown: true }))).toContain('reset_pending')
  })

  // Catches: a write button shown to someone the server refuses (read-only classification, portal supervisor, roster-import return).
  it('no main button for a viewer, the portal, or a roster-import return', () => {
    expect(main(rbtd('pending', { canEdit: false }))).toBeNull()
    expect(main(rbtd('pending', { viewerIsAdmin: false }))).toBeNull()
    expect(main({ ...rbtd('approved_back_to_duty'), systemFiledImportReturn: true })).toBeNull()
    // an auto-filed Resignation the viewer may not act on arrives with canEdit false (MovementRowActions derives it)
    expect(main({ ...rbtd('pending', { canEdit: false }), movementType: 'resigned', autoFiledResignation: true })).toBeNull()
  })

  // Catches: Close request staying in the menu next to the same button (duplicate action), or a closing shortcut on a row the guard has not rejoined.
  it('an approved return whose guard is on duty closes the request, and the menu no longer lists it; otherwise it files the Assignment Order', () => {
    const onDuty = rbtd('approved_back_to_duty', { guardAlreadyOnDuty: true })
    expect(main(onDuty)).toBe('close_on_duty')
    expect(getQueueRowMainAction(onDuty)!.label).toBe('Close request (already on duty)')
    expect(keys(onDuty)).toContain('close_on_duty')
    expect(keys({ ...onDuty, mainActionShown: true })).not.toContain('close_on_duty')
    expect(main(rbtd('approved_back_to_duty'))).toBe('file_assignment_order')
    expect(getQueueRowMainAction(rbtd('approved_back_to_duty'))!.label).toBe('File Assignment Order')
  })

  // Catches: the accept verb listed twice (button AND menu) once the button is shown.
  it('the main action leaves the menu only when the row shows it', () => {
    expect(keys(rbtd('pending'))).toContain('approve_btd')
    expect(keys(rbtd('pending', { mainActionShown: true }))).not.toContain('approve_btd')
    expect(keys(rbtd('pending', { mainActionShown: true }))).toContain('flag')
  })

  // Catches: a main button on a finished row (a second Acknowledge on an acknowledged one, a cancel shortcut on a cancelled one).
  it('Done rows have no main button', () => {
    for (const s of ['acknowledged', 'deployed', 'borrowed', 'cancelled', 'withdrawn']) {
      expect(main({ ...rbtd(s), movementType: 'on_sick_leave' })).toBeNull()
    }
    expect(main({ ...rbtd('pending'), tab: 'records' })).toBeNull()
  })
})
