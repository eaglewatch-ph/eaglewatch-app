// The McDo sender's monthly AI budget (the cap is shared with everyday grammar checks): a headline, one meter for the total
// (80% marker) and a meter per API account. Status is always text AND colour. Server-safe: no hooks, no clock reads.
import Link from 'next/link'
import { Card, CardContent } from '@/components/ui/card'
import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { McdoAiSpend } from '@/lib/mcdo-form/progress'

export const AI_SETTINGS_HREF = '/dashboard/admin/settings?tab=ai-grammar'
const WARN_AT = 80

type Level = 'ok' | 'warn' | 'full'
const LEVEL_TEXT: Record<Level, string> = { ok: 'On track', warn: 'Nearing cap', full: 'Cap reached' }
const LEVEL_TEXT_CLASS: Record<Level, string> = { ok: 'text-emerald-700', warn: 'text-amber-700', full: 'text-rose-700' }
const LEVEL_BAR: Record<Level, string> = { ok: 'bg-blue-600', warn: 'bg-amber-500', full: 'bg-rose-600' }
const levelOfPct = (pct: number): Level => (pct >= 100 ? 'full' : pct >= WARN_AT ? 'warn' : 'ok')
/** An account that is not usable shows its status (exhausted covers sign-in and billing failures that never reach the cap), not its spend level. */
const ACCOUNT_STATUS: Record<string, { text: string; level: Level }> = {
  capped: { text: 'Cap reached', level: 'full' },
  exhausted: { text: 'Exhausted', level: 'full' },
  disabled: { text: 'Switched off', level: 'warn' },
}
const accountView = (a: { pct: number; status: string }): { text: string; level: Level } =>
  ACCOUNT_STATUS[a.status] ?? { text: LEVEL_TEXT[levelOfPct(a.pct)], level: levelOfPct(a.pct) }
const usd = (v: number) => `$${v.toFixed(2)}`

function Meter({ label, pct, level, text = LEVEL_TEXT[level], thin, marker }: { label: string; pct: number; level: Level; text?: string; thin?: boolean; marker?: boolean }) {
  const shown = Math.min(100, Math.max(0, pct))
  return (
    <div
      role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(shown)} aria-valuetext={`${Math.floor(pct)} percent, ${text}`}
      className={cn('relative w-full overflow-hidden rounded-full bg-gray-100', thin ? 'h-2' : 'h-3')}
    >
      <div className={cn('h-full', LEVEL_BAR[level])} style={{ width: `${shown}%` }} />
      {marker && <div aria-hidden="true" className="absolute inset-y-0 w-px bg-gray-500" style={{ left: `${WARN_AT}%` }} />}
    </div>
  )
}

/** `card` is its own Card (Overview); `section` sits inside another panel (the Progress "AI tidy-up" panel), under that panel's h2.
 *  `spend` null = this viewer gets no dollar figures (not an admin: `buildSpend`), so nothing renders; `unavailable` = the read failed. */
export default function McdoAiBudgetCard({ spend, id = 'mcdo-ai-budget', variant = 'card' }: { spend: McdoAiSpend | null; id?: string; variant?: 'card' | 'section' }) {
  if (spend === null) return null
  const readable = !spend.unavailable
  const level: Level = readable ? spend.level : 'ok'
  const body = (
    <>
      {variant === 'card'
        ? <h2 className="text-base font-semibold text-gray-900">AI budget</h2>
        : <h3 className="text-sm font-semibold text-gray-900">AI budget</h3>}
      {!readable ? (
        <p className="text-sm text-gray-600">This month&rsquo;s AI spend could not be read.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
            <p className="text-sm text-gray-800"><span className="font-semibold tabular-nums">{usd(spend.spendUsd)}</span> of <span className="tabular-nums">{usd(spend.capUsd)}</span> used this month</p>
            <p className="flex items-baseline gap-2">
              <span className={cn('text-2xl font-semibold tabular-nums', LEVEL_TEXT_CLASS[level])}>{Math.floor(spend.pct)}%</span>
              <span className={cn('text-sm font-medium', LEVEL_TEXT_CLASS[level])}>{LEVEL_TEXT[level]}</span>
            </p>
          </div>
          <Meter label={`AI budget used this month, all accounts: ${Math.floor(spend.pct)} percent`} pct={spend.pct} level={level} marker />
          {(spend.accounts.length > 1 || spend.accounts.some((a) => a.status !== 'active')) && (
            <ul className="grid gap-2" aria-label="AI budget by account">
              {spend.accounts.map((a) => {
                const { text, level: lv } = accountView(a)
                return (
                  <li key={a.label} className="grid gap-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-gray-700">
                      <span className="font-medium">{a.label}</span>
                      <span><span className="tabular-nums">{usd(a.spendUsd)} of {usd(a.capUsd)}</span> · <span className={cn('font-medium', LEVEL_TEXT_CLASS[lv])}>{text}</span></span>
                    </div>
                    <Meter label={`${a.label}: ${Math.floor(a.pct)} percent of its cap`} pct={a.pct} level={lv} text={text} thin />
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-gray-500">Shared with everyday grammar checks · resets on the 1st (Philippine time)</p>
        <Link href={AI_SETTINGS_HREF} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), TAP_MD, 'inline-flex items-center')}>AI grammar settings</Link>
      </div>
    </>
  )
  if (variant === 'section') return <div className="grid gap-3 border-t border-gray-200 pt-3" data-testid={id}>{body}</div>
  return (
    <Card className="min-w-0 gap-3 py-4" data-testid={id}>
      <CardContent className="grid gap-3 px-4">{body}</CardContent>
    </Card>
  )
}
