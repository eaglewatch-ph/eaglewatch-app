import { describe, it, expect } from 'vitest';
import { deriveStatus, chunkedIn, type DarEntryProjection } from '@/lib/dar/list-dar-rows';

describe('deriveStatus', () => {
  it('returns "not_started" when no rows exist for the date and not overdue', () => {
    expect(deriveStatus([], false, false)).toBe('not_started');
  });
  it('returns "past_deadline" when no rows AND DMC is overdue', () => {
    expect(deriveStatus([], false, true)).toBe('past_deadline');
  });
  it('returns "draft" when only draft rows exist (not overdue, no overshoot)', () => {
    const rows: DarEntryProjection[] = [{ draft_or_submitted: 'draft', signed_at: null }];
    expect(deriveStatus(rows, false, false)).toBe('draft');
  });
  it('returns "submitted" when at least one row is submitted (overshoot/overdue ignored)', () => {
    const rows: DarEntryProjection[] = [
      { draft_or_submitted: 'draft', signed_at: null },
      { draft_or_submitted: 'submitted', signed_at: '2026-05-27T14:23:00Z' },
    ];
    expect(deriveStatus(rows, true, true)).toBe('submitted');
  });
  it('returns "overshoot_blocked" when overshoot AND draft', () => {
    const rows: DarEntryProjection[] = [{ draft_or_submitted: 'draft', signed_at: null }];
    expect(deriveStatus(rows, true, false)).toBe('overshoot_blocked');
  });
  it('returns "past_deadline" when draft AND overdue AND no overshoot', () => {
    const rows: DarEntryProjection[] = [{ draft_or_submitted: 'draft', signed_at: null }];
    expect(deriveStatus(rows, false, true)).toBe('past_deadline');
  });
  it('prefers overshoot_blocked over past_deadline when both flagged', () => {
    const rows: DarEntryProjection[] = [{ draft_or_submitted: 'draft', signed_at: null }];
    expect(deriveStatus(rows, true, true)).toBe('overshoot_blocked');
  });
  it('treats amended same as submitted', () => {
    const rows: DarEntryProjection[] = [
      { draft_or_submitted: 'amended', signed_at: '2026-05-27T14:23:00Z' },
    ];
    expect(deriveStatus(rows, false, false)).toBe('submitted');
  });
});

describe('chunkedIn', () => {
  it('returns empty array for empty input', async () => {
    const result = await chunkedIn([], async () => []);
    expect(result).toEqual([]);
  });
  it('passes a single chunk through unchunked', async () => {
    const ids = ['a', 'b', 'c'];
    const calls: string[][] = [];
    const result = await chunkedIn(ids, async (chunk) => {
      calls.push(chunk);
      return chunk.map(id => ({ id }));
    }, 50);
    expect(calls).toHaveLength(1);
    expect(result).toHaveLength(3);
  });
  it('splits into chunks of size N when input exceeds chunk size', async () => {
    const ids = Array.from({ length: 125 }, (_, i) => `id-${i}`);
    const calls: number[] = [];
    const result = await chunkedIn(ids, async (chunk) => {
      calls.push(chunk.length);
      return chunk.map(id => ({ id }));
    }, 50);
    expect(calls).toEqual([50, 50, 25]);
    expect(result).toHaveLength(125);
  });
});

// ── loadDarOwnedTodayIds — "is today DAR-owned" comes from SQL, in ONE POST-body call ──
import { beforeEach, vi } from 'vitest';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }));
const { fakeTables } = vi.hoisted(() => ({ fakeTables: { current: {} as Record<string, Array<Record<string, unknown>>> } }));
vi.mock('@/lib/supabase/server', () => ({
  // Chainable fake: every filter is a no-op except .range() (paging) and the post_type / date filters the IDOF reads use.
  createClient: async () => ({
    rpc: async () => ({ data: [], error: null }),
    from: (table: string) => {
      const f: { postType?: string; dated?: boolean } = {};
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'in', 'or', 'not', 'is', 'order', 'limit', 'neq', 'gte']) q[m] = () => q;
      q.eq = (c: string, v: unknown) => { if (c === 'post_type') f.postType = v as string; return q; };
      // The date-filtered IDOF read is the only one that applies .lte('start_date', date); rows are pre-filtered per call.
      q.lte = (c: string) => { if (c === 'start_date') f.dated = true; return q; };
      const rows = () => {
        const all = fakeTables.current[table] ?? [];
        if (table !== 'idof_entries') return all;
        if (f.postType) return all.filter((r) => r.post_type === f.postType);
        return all.filter((r) => r.__liveOnDate === true);
      };
      q.range = async (a: number, b: number) => ({ data: rows().slice(a, b + 1), error: null, status: 200 });
      q.then = (res: (v: unknown) => unknown) => res({ data: rows(), error: null, status: 200 });
      return q;
    },
  }),
}));
import { loadDarOwnedTodayIds, listDarRows } from '@/lib/dar/list-dar-rows';

describe('loadDarOwnedTodayIds', () => {
  beforeEach(() => { rpc.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('asks dar_owned_dates once for ALL listed ids over [today, today] and returns the owned ones', async () => {
    const ids = Array.from({ length: 223 }, (_, i) => `d${i}`);
    rpc.mockResolvedValue({ data: [{ detachment_id: 'd3', work_date: '2026-10-08' }, { detachment_id: 'd9', work_date: '2026-10-08' }], error: null });
    const owned = await loadDarOwnedTodayIds(ids, '2026-10-08');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('dar_owned_dates', { p_detachment_ids: ids, p_from: '2026-10-08', p_to: '2026-10-08' });
    expect([...owned].sort()).toEqual(['d3', 'd9']);
  });

  it('a returned error logs and answers "none owned" instead of throwing', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    expect((await loadDarOwnedTodayIds(['a', 'b'], '2026-10-08')).size).toBe(0);
    expect(console.error).toHaveBeenCalled();
  });

  it('a thrown call (no service key) also answers "none owned"', async () => {
    rpc.mockRejectedValue(new Error('SUPABASE_SERVICE_ROLE_KEY is not set'));
    expect((await loadDarOwnedTodayIds(['a'], '2026-10-08')).size).toBe(0);
  });

  it('an empty list makes no call', async () => {
    expect((await loadDarOwnedTodayIds([], '2026-10-08')).size).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });
});

// ── listDarRows: the list's Mismatch figures are the DAR page's (darAuthorizedForDate) ──
const DOW7 = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const counts = (ds: number) => Object.fromEntries(DOW7.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, 0]]));
const detRow = (over: Record<string, unknown> = {}) => ({
  id: 'd1', name: 'Store One', status: 'operational', end_date: null, batch_id: null, is_dar_enabled: true, dar_owns_hours_from: null,
  client_id: null, ds_count: 0, ns_count: 0, duty_ds_start: null, duty_ns_start: null, store_group: null, parent_detachment_id: null, clients: null, ...over,
});
const post = (n: number) => ({ id: `p${n}`, detachment_id: 'd1', post_code: `P${n}`, post_name: `Post ${n}`, command_role: null, days_active: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'], shift_filter: 'DS', post_type: 'permanent' });
const run = async (tables: Record<string, Array<Record<string, unknown>>>) => {
  fakeTables.current = { detachments: [detRow(tables.__det?.[0] ?? {})], detachment_posts: [post(1)], ...tables };
  const rows = await listDarRows({ date: '2026-11-17', today: '2026-11-17', enrollmentFilter: 'enrolled-only' } as never);
  return rows[0];
};

describe('listDarRows Mismatch follows the DAR page rule', () => {
  // Catches (owner 11-17 case): a store with no permanent IDOF and saved ds=1, one DS permanent post, showing overshoot
  // because the list read the ledger only (authorized 0).
  it('a store with no permanent IDOF and saved ds=1 with one DS permanent post shows no overshoot', async () => {
    const row = await run({ __det: [{ ds_count: 1 }], idof_entries: [] });
    expect(row.mismatch_ds).not.toBe('overshoot');
  });

  // Catches (Fable P1-1): the date-filtered IDOF read hides an ENDED permanent row, so the list would fall back to the
  // saved count (3) while the DAR page reads the ledger (0): a different Mismatch for the same store and date.
  it('a store whose only permanent IDOF ENDED last month, with saved ds=3, reads 0 like the DAR page', async () => {
    const ended = { id: 'i1', detachment_id: 'd1', post_type: 'permanent', request_type: 'increase', start_date: '2025-01-01', end_date: '2026-10-01', ...counts(1) };
    const row = await run({ __det: [{ ds_count: 3 }], idof_entries: [ended] });
    // one DS permanent post against an authorized 0 => overshoot (a saved-count fallback of 3 would not be)
    expect(row.mismatch_ds).toBe('overshoot');
  });
});
