// The seven_day_* functions and tables are not in the generated Database type yet, so the session client is narrowed to the two calls this feature
// makes against them (an rpc, and a one-column read of rows by id). This is the one place the cast lives.
import type { createClient } from '@/lib/supabase/server'

type Answer<T> = PromiseLike<{ data: T; error: { code?: string } | null }>

export type SevenDayDb = {
  rpc(fn: string, args?: Record<string, unknown>): Answer<unknown>
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): { maybeSingle(): Answer<unknown> }
      /** Callers keep `values` under 100. */
      in(column: string, values: string[]): Answer<unknown>
    }
  }
}

export function sevenDayDb(supabase: Awaited<ReturnType<typeof createClient>>): SevenDayDb {
  return supabase as unknown as SevenDayDb
}
