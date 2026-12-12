import { describe, expect, it } from 'vitest'
import { applyItemsToPosts } from './apply-preview'
import { comparePostsToIdof } from './compare'
import { draftToMatchIdof } from './match'
import { validateProposal } from './validate'
import { idofLine, livePost } from './test-fixtures'
import { WEEKDAYS, type LivePost, type ShiftFilter, type Weekday } from './types'

function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) }
const TODAY = '2026-09-24'

describe('draftToMatchIdof — generated sites', () => {
  it('always reaches equality, validates, ≤1 item per post, commands never change shift, idempotent', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed)
      const n = Math.floor(r() * 9)
      const live: LivePost[] = []
      for (let i = 0; i < n; i++) {
        const shift: ShiftFilter = r() < 0.5 ? 'BOTH' : r() < 0.5 ? 'DS' : 'NS'
        const days = WEEKDAYS.filter(() => r() < 0.7) as Weekday[]
        const command = shift === 'DS' && i === 0 && r() < 0.3 ? 'dc' : shift === 'NS' && i === 1 && r() < 0.3 ? 'adc' : null
        live.push(livePost({ id: `p${seed}-${i}`, post_code: `${shift === 'NS' ? 'NS' : 'DS'}-${i + 1}`, shift_filter: shift, days_active: days, command_role: command, display_order: Math.floor(r() * 4) }))
      }
      const ds = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 4)])) as Record<Weekday, number>
      const ns = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 4)])) as Record<Weekday, number>
      const idofs = [idofLine({ ds, ns })]
      const { items } = draftToMatchIdof(live, idofs, TODAY)
      const after = applyItemsToPosts(live, items)
      expect(comparePostsToIdof(after, idofs, TODAY).mismatch, `seed ${seed}`).toBe(false)
      expect(validateProposal(live, items), `seed ${seed}`).toEqual([])
      const ids = items.filter(i => i.post_id).map(i => i.post_id)
      expect(new Set(ids).size, `seed ${seed}`).toBe(ids.length)
      for (const i of items) {
        const src = live.find(p => p.id === i.post_id)
        if (src?.command_role) expect(i.shift_filter, `seed ${seed}`).toBe(src.shift_filter)
      }
      const settled = after.filter(p => p.is_active).map(({ fromItem: _f, ...p }) => ({ ...p, id: p.id.startsWith('new:') ? `n-${p.post_code}` : p.id }))
      expect(draftToMatchIdof(settled, idofs, TODAY).items, `seed ${seed} idempotence`).toEqual([])
    }
  })

  // Widens the arm above: temporary posts (~20%), inactive posts (~15%),
  // deliberately paused posts (empty days_active), decrease-type IDOF lines
  // alongside increases, forced zero-IDOF sites (~1 in 7), and sites up to 30
  // posts. Same invariants, plus: a temporary or inactive post is never
  // targeted by any item (draftToMatchIdof only works active permanent posts).
  it('wide mix — temporary/inactive/paused posts, decrease lines, zero-IDOF, up to 30 posts', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed)
      const n = Math.floor(r() * 31)
      const live: LivePost[] = []
      for (let i = 0; i < n; i++) {
        const shift: ShiftFilter = r() < 0.5 ? 'BOTH' : r() < 0.5 ? 'DS' : 'NS'
        const isTemporary = r() < 0.2
        const isInactive = r() < 0.15
        const isPaused = !isTemporary && !isInactive && r() < 0.15
        const days = isPaused ? [] : (WEEKDAYS.filter(() => r() < 0.7) as Weekday[])
        let command: 'dc' | 'adc' | null = null
        if (!isTemporary && !isInactive && !isPaused) {
          if (shift === 'DS' && i === 0 && r() < 0.3) command = 'dc'
          else if (shift === 'NS' && i === 1 && r() < 0.3) command = 'adc'
        }
        live.push(livePost({
          id: `w${seed}-${i}`, post_code: `${shift === 'NS' ? 'NS' : 'DS'}-${i + 1}`,
          shift_filter: shift, days_active: days, command_role: command, display_order: Math.floor(r() * 4),
          post_type: isTemporary ? 'temporary' : 'permanent', is_active: !isInactive,
        }))
      }
      const zeroIdof = r() < 1 / 7
      let idofs: ReturnType<typeof idofLine>[] = []
      if (!zeroIdof) {
        const dsInc = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 5)])) as Record<Weekday, number>
        const nsInc = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 5)])) as Record<Weekday, number>
        idofs = [idofLine({ ds: dsInc, ns: nsInc })]
        if (r() < 0.5) {
          const dsDec = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 3)])) as Record<Weekday, number>
          const nsDec = Object.fromEntries(WEEKDAYS.map(w => [w, Math.floor(r() * 3)])) as Record<Weekday, number>
          idofs.push(idofLine({ ds: dsDec, ns: nsDec, requestType: 'decrease' }))
        }
      }
      const { items } = draftToMatchIdof(live, idofs, TODAY)
      const after = applyItemsToPosts(live, items)
      expect(comparePostsToIdof(after, idofs, TODAY).mismatch, `seed ${seed}`).toBe(false)
      expect(validateProposal(live, items), `seed ${seed}`).toEqual([])
      const ids = items.filter(i => i.post_id).map(i => i.post_id)
      expect(new Set(ids).size, `seed ${seed}`).toBe(ids.length)
      for (const i of items) {
        const src = live.find(p => p.id === i.post_id)
        if (src?.command_role) expect(i.shift_filter, `seed ${seed}`).toBe(src.shift_filter)
        if (src) {
          expect(src.post_type, `seed ${seed}: a temporary post was targeted`).toBe('permanent')
          expect(src.is_active, `seed ${seed}: an inactive post was targeted`).toBe(true)
        }
      }
      const settled = after.filter(p => p.is_active).map(({ fromItem: _f, ...p }) => ({ ...p, id: p.id.startsWith('new:') ? `n-${p.post_code}` : p.id }))
      expect(draftToMatchIdof(settled, idofs, TODAY).items, `seed ${seed} idempotence`).toEqual([])
    }
  })
})
