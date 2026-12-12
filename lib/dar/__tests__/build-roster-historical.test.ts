// Covers the P1-3 fix: a deactivated post (e.g. a temporary augmentation
// post whose augmentation ended) must not silently drop its past DAR
// entries from the roster. See lib/dar/effective-posts.ts.
import { describe, it, expect } from 'vitest';
import { buildRoster, type RosterPost } from '../build-roster';

const det = { duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: '18:00', duty_ns_end: '06:00' };

const base: Omit<RosterPost, 'id' | 'post_code' | 'post_name' | 'shift_filter' | 'command_role' | 'is_active'> = {
  days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as any,
  post_type: 'temporary',
  area_id: null, area_name: null, area_sort: null, area_color: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
};

const activePermanent: RosterPost = {
  ...base, id: 'p-perm', post_code: 'PERM', post_name: 'Main Gate', shift_filter: 'DS',
  command_role: null, post_type: 'permanent', is_active: true,
};

function buildWith(posts: RosterPost[], existingEntries: Parameters<typeof buildRoster>[0]['existingEntries']) {
  return buildRoster({
    posts,
    activeMovements: [],
    existingEntries,
    todayDow: 'monday',
    idofPermanent: { DS: 1, NS: 0 },
    idofTotal: { DS: 1, NS: 0 },
    detachmentWindows: det,
    assignments: [],
  });
}

describe('buildRoster — historical (deactivated) posts', () => {
  it('shows a historical post + flags it when it has an entry on this date', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'BOTH',
      command_role: null, is_active: false,
    };
    const { rows } = buildWith(
      [activePermanent, historical],
      [{ post_id: 'p-hist', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '06:00', time_out: '18:00', draft_or_submitted: 'submitted' }],
    );
    const histRow = rows.find((r) => r.post_id === 'p-hist' && r.shift === 'DS');
    expect(histRow).toBeDefined();
    expect(histRow!.is_historical).toBe(true);
    expect(histRow!.guard_id).toBe('g1');
  });

  it('hides a historical post entirely when it has no entry on this date', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'BOTH',
      command_role: null, is_active: false,
    };
    const { rows } = buildWith([activePermanent, historical], []);
    expect(rows.some((r) => r.post_id === 'p-hist')).toBe(false);
  });

  it('only emits the shift(s) a historical post actually has an entry for — never a blank add-new cell', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'BOTH',
      command_role: null, is_active: false,
    };
    // Only a DS entry exists — NS was never filed for this post.
    const { rows } = buildWith(
      [historical],
      [{ post_id: 'p-hist', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '06:00', time_out: '18:00', draft_or_submitted: 'submitted' }],
    );
    expect(rows.some((r) => r.post_id === 'p-hist' && r.shift === 'DS')).toBe(true);
    expect(rows.some((r) => r.post_id === 'p-hist' && r.shift === 'NS')).toBe(false);
  });

  it('bypasses days_active — a historical row still shows on a day the post was never scheduled', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'DS',
      command_role: null, is_active: false, days_active: [] as any, // scheduled on no day
    };
    const { rows } = buildWith(
      [historical],
      [{ post_id: 'p-hist', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '06:00', time_out: '18:00', draft_or_submitted: 'submitted' }],
    );
    expect(rows.some((r) => r.post_id === 'p-hist' && r.shift === 'DS')).toBe(true);
  });

  // Codex review finding #1: emptyPool must come from the emitted ROWS
  // (active + historical), not from "are there any active posts". A site
  // whose only qualifying post was deactivated still has a historical row to
  // show, so emptyPool must be false and the DAR page must render the form
  // instead of the "no posts configured" banner.
  it('emptyPool is false when there are zero active posts but a historical row was emitted', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'DS',
      command_role: null, is_active: false,
    };
    const { rows, emptyPool } = buildWith(
      [historical], // no active posts at all
      [{ post_id: 'p-hist', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '06:00', time_out: '18:00', draft_or_submitted: 'submitted' }],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(emptyPool).toBe(false);
  });

  it('emptyPool is true when there are neither active posts nor historical rows', () => {
    const { rows, emptyPool } = buildWith([], []);
    expect(rows.length).toBe(0);
    expect(emptyPool).toBe(true);
  });

  // Codex review finding #2: for a historical (inactive) post, the shift(s)
  // it renders must be derived SOLELY from which shifts actually have an
  // entry on this date — never intersected with the post's CURRENT
  // shift_filter. A post that filed an NS entry, was later reconfigured to
  // shift_filter='DS', then deactivated must still show its NS entry.
  it('shows a historical post\'s filed shift even when its CURRENT shift_filter no longer includes it', () => {
    const historical: RosterPost = {
      // Reconfigured to DS-only after the NS entry was filed, then deactivated.
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'DS',
      command_role: null, is_active: false,
    };
    const { rows } = buildWith(
      [historical],
      [{ post_id: 'p-hist', shift: 'NS', guard_id: 'g1', status_code: 'present', time_in: '18:00', time_out: '06:00', draft_or_submitted: 'submitted' }],
    );
    const nsRow = rows.find((r) => r.post_id === 'p-hist' && r.shift === 'NS');
    expect(nsRow).toBeDefined();
    expect(nsRow!.guard_id).toBe('g1');
  });

  it('does not count a historical row toward mismatchKind (expected/missing) classification', () => {
    const historical: RosterPost = {
      ...base, id: 'p-hist', post_code: 'AUG-1', post_name: 'Augmentation Gate', shift_filter: 'DS',
      command_role: null, is_active: false, post_type: 'temporary',
    };
    // idofPermanent.DS === 1 and activePermanent alone already matches it —
    // an extra historical DS row must not tip this into 'overshoot'.
    const { rows } = buildWith(
      [activePermanent, historical],
      [{ post_id: 'p-hist', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '06:00', time_out: '18:00', draft_or_submitted: 'submitted' }],
    );
    const permRow = rows.find((r) => r.post_id === 'p-perm')!;
    const histRow = rows.find((r) => r.post_id === 'p-hist')!;
    expect(permRow.mismatchKind).toBe('match');
    expect(histRow.mismatchKind).toBeNull();
  });
});
