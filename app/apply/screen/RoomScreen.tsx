'use client'

// The TV in the HR room: who is being called and to which table, the next numbers, today's room code and the address
// to sign up at. Numbers only, no names. The screen key is typed once and sent in a request body, never in an address.

import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { chime, enableSound, isSoundOn } from '@/lib/applicants/chime'
import { COPY, formatLineNumber } from '@/lib/applicants/copy'
import type { ScreenCall, ScreenReply } from '@/lib/applicants/types'
import { keepScreenAwake } from '@/lib/applicants/wake-lock'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { applyFetch } from '../apply-fetch'

const copy = COPY.en
const SCREEN_URL = '/api/public/apply/screen'

type Screen = Extract<ScreenReply, { ok: true }>
type Refusal = 'screenKeyWrong' | 'screenKeyEnded' | 'rateLimited' | 'tryAgain'

export default function RoomScreen({ applyAddress }: { applyAddress: string }) {
  const [screen, setScreen] = useState<Screen | null>(null)
  // the poll runs until a key is refused; the key box shows while it does not
  const [polling, setPolling] = useState(true)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [stale, setStale] = useState(false)
  const [soundOn, setSoundOn] = useState(isSoundOn)

  useEffect(() => keepScreenAwake(), [])

  useEffect(() => {
    if (!polling) return
    let live = true
    // every call already shown, by number and time: a new or repeated call sounds, what was there on opening does not
    let heard: Set<string> | null = null
    const stop = startBackoffPoll({
      baseMs: 5_000,
      immediate: true,
      onStaleChange: setStale,
      run: async () => {
        const reply = await applyFetch<ScreenReply>(SCREEN_URL)
        if (!live) return
        if (reply && !reply.ok && reply.error === 'bad_key') {
          setRefusal(heard ? 'screenKeyEnded' : null)
          setScreen(null)
          setPolling(false)
          return
        }
        if (!reply?.ok) throw new Error('room screen unavailable')
        const calls = reply.calling.map((c) => `${c.number}:${c.calledAt}`)
        const before = heard
        if (before && calls.some((call) => !before.has(call))) chime()
        heard = new Set([...(before ?? []), ...calls])
        setScreen(reply)
      },
    })
    return () => {
      live = false
      stop()
      setStale(false)
    }
  }, [polling])

  return (
    <main className="flex min-h-dvh flex-col bg-background text-foreground md:h-dvh md:overflow-hidden">
      {stale && (
        <p role="status" className="bg-warning-bg p-3 text-center text-2xl font-semibold text-warning-fg">
          {copy.screenStale}
        </p>
      )}
      {!polling ? (
        <KeyBox
          refusal={refusal}
          onRefusal={setRefusal}
          onOpen={() => {
            setRefusal(null)
            setPolling(true)
          }}
        />
      ) : screen ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:flex-row">
          <section className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex items-center justify-between gap-4">
              <h1 className="text-3xl font-semibold">{copy.nowCalling}</h1>
              {!soundOn && (
                <Button type="button" variant="outline" onClick={() => setSoundOn(enableSound())} className={TAP_ALWAYS}>
                  {copy.soundOn}
                </Button>
              )}
            </div>
            <NowCalling calls={screen.calling} />
          </section>
          <aside className="flex flex-col gap-3 md:w-[30%]">
            <section className="rounded-lg border bg-card p-4">
              <h2 className="text-2xl font-semibold">{copy.next}</h2>
              {screen.next.length === 0 ? (
                <p className="text-xl text-muted-foreground">{copy.nobodyWaiting}</p>
              ) : (
                <ol aria-label={copy.next} className="grid grid-cols-2 gap-x-4 text-[length:clamp(1.75rem,6vh,4rem)] leading-tight font-semibold tabular-nums">
                  {screen.next.map((n) => (
                    <li key={n}>{formatLineNumber(n)}</li>
                  ))}
                </ol>
              )}
            </section>
            <section className="rounded-lg border bg-card p-4">
              <h2 className="text-2xl font-semibold">{copy.roomCode}</h2>
              <p className="text-[length:clamp(3rem,11vh,7rem)] leading-none font-bold tracking-widest tabular-nums">{screen.code}</p>
              <p className="mt-3 text-xl">{copy.signUpAt}</p>
              <p className="text-2xl font-semibold break-all">{applyAddress}</p>
            </section>
          </aside>
        </div>
      ) : null}
    </main>
  )
}

/** Newest call first. The type shrinks as more tables call, so that none scrolls off the screen. */
function NowCalling({ calls }: { calls: ScreenCall[] }) {
  const size = calls.length <= 3 ? 'few' : calls.length <= 9 ? 'some' : 'many'
  return (
    <ul
      aria-live="polite"
      className={cn(
        'grid min-h-0 flex-1 auto-rows-fr gap-3',
        size === 'some' && (calls.length <= 6 ? 'grid-cols-2' : 'grid-cols-3'),
        size === 'many' && 'grid-cols-4',
      )}
    >
      {calls.length === 0 && <li className="text-2xl text-muted-foreground">{copy.nobodyCalled}</li>}
      {calls.map((call) => (
        <li
          key={call.number}
          className={cn(
            'flex items-center justify-center rounded-lg bg-primary text-primary-foreground tabular-nums',
            size === 'few' ? 'gap-[4vw]' : 'flex-col',
          )}
        >
          <span
            className={cn(
              'leading-none font-bold',
              size === 'few' && 'text-[length:clamp(4rem,20vh,13rem)]',
              size === 'some' && 'text-[length:clamp(2.5rem,12vh,8rem)]',
              size === 'many' && 'text-[length:clamp(2rem,7vh,5rem)]',
            )}
          >
            {formatLineNumber(call.number)}
          </span>
          <span
            className={cn(
              'leading-tight font-semibold',
              size === 'few' && 'text-[length:clamp(2rem,9vh,6rem)]',
              size === 'some' && 'text-[length:clamp(1.5rem,6vh,4rem)]',
              size === 'many' && 'text-[length:clamp(1.25rem,4vh,2.5rem)]',
            )}
          >
            {copy.table} {call.table}
          </span>
        </li>
      ))}
    </ul>
  )
}

function KeyBox({
  refusal,
  onRefusal,
  onOpen,
}: {
  refusal: Refusal | null
  onRefusal: (refusal: Refusal | null) => void
  onOpen: () => void
}) {
  const [key, setKey] = useState('')
  const [sending, setSending] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (sending || !key.trim()) return
    setSending(true)
    onRefusal(null)
    const reply = await applyFetch<{ ok: true } | Extract<ScreenReply, { ok: false }>>(SCREEN_URL, { key: key.trim() })
    if (reply?.ok) return onOpen()
    setSending(false)
    onRefusal(reply?.error === 'bad_key' ? 'screenKeyWrong' : reply?.error === 'rate_limited' ? 'rateLimited' : 'tryAgain')
  }

  return (
    // no `name` on the field: even a submit before the script runs must not put the key in the address
    <form method="post" onSubmit={submit} className="m-auto w-full max-w-md space-y-4 p-4">
      <label htmlFor="screen-key" className="block text-lg font-semibold">
        {copy.screenKey}
      </label>
      <Input
        id="screen-key"
        // masked: the room watches the TV. `one-time-code` keeps the browser from offering to save it (`off` does not)
        type="password"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        className={`text-2xl tracking-widest md:text-2xl ${TAP_ALWAYS} h-12`}
      />
      {refusal && (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-danger-fg">
          {copy[refusal]}
        </p>
      )}
      <Button type="submit" disabled={sending} className={`w-full ${TAP_ALWAYS}`}>
        {copy.screenKeyOpen}
      </Button>
    </form>
  )
}
